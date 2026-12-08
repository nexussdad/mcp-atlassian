import { z } from "zod";
import { Api } from "./core.js";
import { register } from "./jira-tool.js";

type DateValue = string | undefined;
type Dates = {
  created?: string; updated?: string; due_date?: string; resolution_date?: string;
  current_status?: string;
  status_changes?: {status: string; entered_at: string; exited_at?: string}[];
};

function formatted(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  return [days && `${days}d`, hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(" ") || "0m";
}

function workingClock(env: NodeJS.ProcessEnv) {
  const zone = env.JIRA_SLA_TIMEZONE || "UTC";
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23",
    });
  } catch {
    throw new Error("JIRA_SLA_TIMEZONE must be a valid IANA timezone.");
  }
  const days = new Set((env.JIRA_SLA_WORKING_DAYS || "1,2,3,4,5").split(",").map(Number));
  function parse(value: string): number {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error("Jira SLA working time must use HH:MM.");
    const [hour, minute] = value.split(":").map(Number);
    return hour * 60 + minute;
  }
  const begin = parse(env.JIRA_SLA_WORKING_HOURS_START || "09:00");
  const end = parse(env.JIRA_SLA_WORKING_HOURS_END || "17:00");
  if (end <= begin || [...days].some(d => !Number.isInteger(d) || d < 1 || d > 7)) {
    throw new Error("Invalid Jira SLA working schedule.");
  }
  function wall(epoch: number): number {
    const p = Object.fromEntries(fmt.formatToParts(epoch).map(part => [part.type, Number(part.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  function at(day: number, minute: number): number {
    const localTime = day + minute * 60_000;
    const first = localTime - (wall(localTime) - localTime);
    return first + localTime - wall(first);
  }
  return (start: number, finish: number) => {
    if (finish < start) return 0;
    const dayMs = 86_400_000;
    const from = Math.floor(wall(start) / dayMs) * dayMs;
    const to = Math.floor(wall(finish) / dayMs) * dayMs;
    let elapsed = 0;
    for (let day = from; day <= to; day += dayMs) {
      if (!days.has(new Date(day).getUTCDay() || 7)) continue;
      elapsed += Math.max(0, Math.min(finish, at(day, end)) - Math.max(start, at(day, begin)));
    }
    return Math.floor(elapsed / 60_000);
  };
}

export function jiraSlaTool(api: Api, rest: string, env: NodeJS.ProcessEnv,
  readDates: (issue: string) => Promise<Dates>) {
  return register("get_issue_sla", "Calculate Jira issue SLA metrics.", {
    issue_key: z.string().min(1), metrics: z.string().optional(),
    working_hours_only: z.boolean().optional(), include_raw_dates: z.boolean().default(false),
  }, async a => {
    const values = await readDates(a.issue_key);
    const changes = values.status_changes ?? [];
    const metrics = new Set((a.metrics || env.JIRA_SLA_METRICS || "cycle_time,time_in_status").split(",").map(x => x.trim()));
    const working = a.working_hours_only ?? /^(true|yes|1|on)$/i.test(env.JIRA_SLA_WORKING_HOURS_ONLY ?? "");
    const office = working ? workingClock(env) : undefined;
    const minutes = (from: DateValue, to: DateValue) => {
      const start = Date.parse(from ?? ""), stop = Date.parse(to ?? "");
      if (!Number.isFinite(start) || !Number.isFinite(stop)) return 0;
      return office ? office(start, stop) : Math.max(0, Math.floor((stop - start) / 60_000));
    };
    function duration(from: DateValue, to: DateValue, reason?: string) {
      if (!from || !to) return { calculated: false, ...(reason ? { reason } : {}) };
      const value = minutes(from, to);
      return { value_minutes: value, formatted: formatted(value), calculated: true };
    }
    const now = new Date().toISOString();
    const resolved = values.resolution_date;
    const out: Record<string, unknown> = {};
    if (metrics.has("cycle_time")) out.cycle_time = duration(values.created, resolved, values.created ? "Issue not resolved" : "No created date");
    if (metrics.has("lead_time")) {
      const value = minutes(values.created, resolved ?? now);
      out.lead_time = { value_minutes: value, formatted: formatted(value), is_resolved: Boolean(resolved) };
    }
    if (metrics.has("first_response_time")) {
      const value = duration(values.created, changes[1]?.entered_at);
      out.first_response_time = { ...value, ...(value.calculated ? { response_type: "transition" } : {}) };
    }
    if (metrics.has("resolution_time")) {
      const statuses = resolved ? await api.request(rest + "/status").catch(() => []) : [];
      const category = new Map<string, string>(statuses.map((s: {name: string; statusCategory?: {key?: string}}) =>
        [s.name.toLowerCase(), s.statusCategory?.key ?? ""]));
      const first = changes.find(c => (category.get(c.status.toLowerCase()) ??
        (["in progress","in development","working"].includes(c.status.toLowerCase()) ? "indeterminate" : "")) === "indeterminate");
      out.resolution_time = duration(first?.entered_at, resolved, resolved ? "No 'In Progress' status found" : "Issue not resolved");
    }
    if (metrics.has("time_in_status")) {
      const grouped = new Map<string, number>();
      for (const c of changes) grouped.set(c.status, (grouped.get(c.status) ?? 0) + minutes(c.entered_at, c.exited_at || now));
      out.time_in_status = Object.fromEntries([...grouped].map(([key, value]) => [key, { value_minutes: value, formatted: formatted(value) }]));
    }
    if (metrics.has("due_date_compliance")) {
      if (!values.due_date || !resolved) out.due_date_compliance = { status: values.due_date ? "not_resolved" : "no_due_date" };
      else {
        const offset = resolved.match(/(?:Z|[+-]\d{2}:?\d{2})$/)?.[0] || "Z";
        const due = Date.parse(values.due_date.slice(0, 10) + "T23:59:59" + offset);
        const margin = Math.trunc((due - Date.parse(resolved)) / 60000);
        out.due_date_compliance = { status: margin >= 0 ? "met" : "missed", margin_minutes: margin,
          formatted_margin: `${formatted(Math.abs(margin))} ${margin >= 0 ? "early" : "late"}` };
      }
    }
    return { issue_key: a.issue_key, metrics: out, ...(a.include_raw_dates ? { raw_dates: values } : {}) };
  });
}
