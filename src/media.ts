import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Api, ApiError, MediaResult, segment, type Tool } from "./core.js";

const fileLimit = 50 * 1024 * 1024;
const sizeLimit = fileLimit;
const id = z.string().min(1);
const imageTypes: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp",
};
const fileTypes: Record<string, string> = {
  ".txt": "text/plain", ".csv": "text/csv", ".md": "text/markdown", ".json": "application/json",
  ".xml": "application/xml", ".pdf": "application/pdf", ".zip": "application/zip", ".drawio": "application/vnd.jgraph.mxfile",
};
const mime = (name: string) => imageTypes[extname(name).toLowerCase()] ?? "application/octet-stream";

function isWithin(root: string, path: string): boolean {
  const name = relative(root, path);
  return Boolean(name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name));
}

export async function readConfinedFile(path: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  const root = await fileRoot(env);
  const target = await realpath(resolve(root, path));
  if (!isWithin(root, target)) throw new Error("File must be inside MCP_ATLASSIAN_FILES_DIR.");
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > fileLimit) throw new Error("Expected a regular file no larger than 50 MiB.");
    const output = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(output, 0, stat.size, 0);
    return output.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function fileRoot(env: NodeJS.ProcessEnv): Promise<string> {
  const configured = env.MCP_ATLASSIAN_FILES_DIR?.trim();
  const remote = ["streamable-http", "sse"].includes(env.TRANSPORT?.toLowerCase() ?? "");
  const home = homedir();
  const base = configured ? configured.replace(/^~(?=$|[/\\])/, home) : remote ? resolve(home, ".mcp-atlassian", "files") : process.cwd();
  if (remote && !configured) await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await realpath(base).catch(error => {
    if (configured && (error as NodeJS.ErrnoException).code === "ENOENT") return resolve(base);
    throw error;
  });
  if (remote && (root === resolve(root, "..") || root === await realpath(home).catch(() => home))) {
    throw new Error("MCP_ATLASSIAN_FILES_DIR must be a dedicated directory for HTTP transports.");
  }
  return root;
}

export function decodeFile(value: string): Buffer {
  if (value.length > Math.ceil(fileLimit / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Expected valid base64 for a file no larger than 50 MiB.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > fileLimit) throw new Error("Attachment exceeds 50 MiB.");
  return bytes;
}

export function attachmentForm(name: string, bytes: Buffer, comment?: string, minorEdit?: boolean, mediaType = fileTypes[extname(name).toLowerCase()] ?? mime(name)): FormData {
  if (!name || /[/\\\x00-\x1f]/.test(name) || name === "." || name === "..") throw new Error("Invalid attachment filename.");
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)], { type: mediaType }), name);
  if (comment) form.append("comment", comment);
  if (minorEdit !== undefined) form.append("minorEdit", String(minorEdit));
  return form;
}

interface Attachment {
  id: string;
  name: string;
  media: string;
  size?: number;
  path: string;
}

const text = (data: unknown): ContentBlock => ({ type: "text", text: JSON.stringify(data, null, 2) });

async function download(api: Api, item: Attachment, cloud: boolean, maximum = fileLimit): Promise<Buffer> {
  if (item.size !== undefined && item.size > maximum) throw new Error("Attachment exceeds the inline size limit.");
  return api.request(item.path, { bytes: true, cloudMedia: cloud, maxBytes: maximum });
}

function blob(item: Attachment, bytes: Buffer, namespace: string): ContentBlock {
  return { type: "resource", resource: {
    uri: `attachment:///${segment(namespace)}/${segment(item.name)}`,
    mimeType: item.media, blob: bytes.toString("base64"),
  } };
}

function decodeText(item: Attachment, bytes: Buffer): string | undefined {
  const [type, ...params] = item.media.toLowerCase().split(";").map(part => part.trim());
  const known = /^(text\/|application\/(?:.+\+)?(?:json|xml|yaml|x-yaml)$)/.test(type);
  const generic = /^(?:application\/(?:octet-stream|binary)|binary\/octet-stream)?$/.test(type);
  if (!known && !(generic && /\.(csv|html?|java|json|log|markdown|md|tsv|txt|xml|ya?ml)$/i.test(item.name))) return;
  const charset = params.find(p => /^charset\s*=/.test(p))?.split("=")[1].trim().replaceAll('"', "") ?? "utf-8";
  if (bytes.includes(0) || !/^(utf-?8|(?:us-)?ascii)$/.test(charset) || (charset.endsWith("ascii") && bytes.some(b => b > 127))) return;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return; }
}

async function downloadList(api: Api, source: Attachment[], cloud: boolean,
  reference: Record<string, string>, images: boolean, textForFiles: boolean, decode = false): Promise<MediaResult> {
  const items = images ? source.filter(item => item.media.startsWith("image/")) : source;
  const content: ContentBlock[] = [];
  const failed = [];
  let remaining = sizeLimit;
  for (const item of items) {
    try {
      if (!remaining) throw new Error("Inline response budget exhausted.");
      const data = await download(api, item, cloud, Math.min(fileLimit, remaining));
      remaining -= data.length;
      if (textForFiles && /<(?:html|!doctype html)\b/i.test(data.toString("utf8", 0, 512)) &&
          /(?:name=["']os_username|id=["']login-form|<title>[^<]*log in)/i.test(data.toString("utf8", 0, 32768))) {
        throw new Error("Jira returned a login page. Check attachment authentication.");
      }
      const decoded = decode && !images ? decodeText(item, data) : undefined;
      if (decoded !== undefined) content.push({ type: "text", text: "Attachment: " + item.name.replace(/[\r\n]/g, "_") + "\n\n" + decoded });
      else if (images) content.push({ type: "image", mimeType: item.media, data: data.toString("base64") });
      else if (textForFiles && !item.media.startsWith("image/")) content.push(text({
        success: true, ...reference, filename: item.name, mime_type: item.media, encoding: "base64", content: data.toString("base64"),
      }));
      else content.push(blob(item, data, Object.values(reference)[0]));
    } catch (error) {
      failed.push({ filename: item.name, error: error instanceof Error ? error.message : "Download failed" });
    }
  }
  return new MediaResult([text({
    success: true, ...reference, [images ? "total_images" : "total"]: items.length, downloaded: content.length, failed,
    ...(!items.length ? { message: images ? "No image attachments found" : reference.issue_key ?
      `No attachments found for issue ${reference.issue_key}` : "No attachments found" } : {}),
  }), ...content]);
}

export function jiraMediaTools(api: Api, cloud: boolean): Tool[] {
  const prefix = `rest/api/${cloud ? "3" : "2"}`;
  return [false, true].map(images => ({
    name: images ? "jira_get_issue_images" : "jira_download_attachments",
    description: images ? "Read image attachments." : "Download Jira attachments.",
    input: { issue_key: id, ...(!images ? { decode_text: z.boolean().default(false) } : {}) },
    async run({ issue_key, decode_text }) {
      const issue = await api.request(`${prefix}/issue/${segment(issue_key)}`, { query: { fields: "attachment" } });
      const records = (issue.fields?.attachment ?? []) as Array<Record<string, any>>;
      const items = records.map(a => ({
        id: String(a.id), name: a.filename, size: a.size,
        media: a.mimeType && a.mimeType !== "application/octet-stream" ? a.mimeType : mime(a.filename),
        path: cloud ? `${prefix}/attachment/content/${segment(a.id)}` : api.relativeLink(a.content),
      }));
      return downloadList(api, items, cloud, { issue_key: issue.key || issue_key }, images, true, decode_text);
    },
  }));
}

export function confluenceMediaTools(api: Api, cloud: boolean, ensurePage: (id: string) => Promise<void>,
  env: NodeJS.ProcessEnv): Tool[] {
  function normalize(data: Record<string, any>, page: string): Attachment {
    const name = data.title;
    const reported = data.mediaType ?? data.metadata?.mediaType ?? data.extensions?.mediaType;
    return {
      id: String(data.id), name, size: data.fileSize ?? data.extensions?.fileSize,
      media: reported && reported !== "application/octet-stream" ? reported : mime(name),
      path: cloud && env.CONFLUENCE_ATTACHMENT_DOWNLOAD_USE_V1 !== "false"
        ? `rest/api/content/${segment(page)}/child/attachment/${segment(data.id)}/download`
        : api.relativeLink(data.downloadLink ?? data._links?.download),
    };
  }
  async function all(page: string): Promise<Attachment[]> {
    await ensurePage(page);
    const result: Attachment[] = [];
    let path: string | undefined = `rest/api/content/${segment(page)}/child/attachment?limit=50`;
    const seen = new Set<string>();
    while (path && !seen.has(path) && seen.size < 20) {
      seen.add(path);
      const list = await api.request(path);
      for (const item of list.results) result.push(normalize(item, page));
      path = list._links?.next ? api.relativeLink(list._links.next) : undefined;
    }
    return result;
  }
  async function upload(page: string, name: string, data: Buffer, comment?: string, minor?: boolean) {
    await ensurePage(page);
    const list = `rest/api/content/${segment(page)}/child/attachment`;
    const found = (await api.request(list, { query: { filename: name, limit: 10 } })).results
      .find((a: { title: string }) => a.title === name);
    const path = found ? `${list}/${segment(found.id)}/data` : list;
    const deferred = cloud && !found && comment?.includes(",");
    const type = /^\s*(?:<\?xml[^>]*>\s*)?<mxfile\b/i.test(data.toString("utf8", 0, 1024)) ? "application/vnd.jgraph.mxfile" : undefined;
    const send = (media?: string) => api.request(path, { method: "POST", form: attachmentForm(name, data, deferred ? undefined : comment, minor, media) });
    const result = await send(type).catch(error => {
      if (!found || !(error instanceof ApiError && error.status === 415)) throw error;
      return send("application/octet-stream");
    });
    const uploaded = result.results?.[0] ?? result;
    if (deferred && uploaded.id && uploaded.version?.number) {
      try {
        return await api.request(`${list}/${segment(uploaded.id)}`, { method: "PUT", body: {
          id: uploaded.id, type: "attachment", title: name,
          version: { number: uploaded.version.number + 1, message: comment, minorEdit: minor },
        } });
      } catch {
        return { ...uploaded, warning: "Attachment uploaded, but its version comment could not be updated." };
      }
    }
    return uploaded;
  }
  return [
    {
      name: "confluence_upload_attachment", description: "Upload one attachment.", write: true,
      input: { content_id: id, file_path: id.optional(), content_base64: id.optional(), filename: id.optional(),
        comment: z.string().optional(), minor_edit: z.boolean().default(false) },
      async run(a) {
        if (Boolean(a.file_path) === Boolean(a.content_base64)) throw new Error("Provide one file_path or content_base64.");
        const name = a.filename ?? (a.file_path ? basename(a.file_path) : undefined);
        if (!name) throw new Error("Base64 uploads require filename.");
        try {
          const data = a.file_path ? await readConfinedFile(a.file_path, env) : decodeFile(a.content_base64);
          const result = await upload(a.content_id, name, data, a.comment, a.minor_edit);
          return { message: "Attachment uploaded successfully", attachment: {
            success: true, content_id: a.content_id, filename: name, size: data.length, id: result.id ?? null, warning: result.warning,
          } };
        } catch (error) {
          return { message: "Attachment upload failed", attachment: { success: false, error: error instanceof Error ? error.message : String(error) } };
        }
      },
    },
    {
      name: "confluence_upload_attachments", description: "Upload several files.", write: true,
      input: { content_id: id, file_paths: id, comment: z.string().optional(), minor_edit: z.boolean().default(false) },
      async run(a) {
        const uploaded = [];
        const failed = [];
        const paths: string[] = a.file_paths.split(",").map((name: string) => name.trim()).filter(Boolean);
        for (const path of paths) {
          const filename = basename(path);
          try {
            const data = await readConfinedFile(path, env);
            const result = await upload(a.content_id, filename, data, a.comment, a.minor_edit);
            uploaded.push({ filename, size: data.length, id: result.id ?? null, warning: result.warning });
          } catch (error) {
            failed.push({ filename, error: error instanceof Error ? error.message : String(error) });
          }
        }
        const message = failed.length ? `Uploaded ${uploaded.length} of ${paths.length} attachment(s); ${failed.length} failed` :
          uploaded.length ? `Uploaded ${uploaded.length} attachment(s) successfully` : "Attachment upload failed";
        return { message, attachments: { success: Boolean(uploaded.length), content_id: a.content_id, total: paths.length, uploaded, failed } };
      },
    },
    {
      name: "confluence_download_attachment", description: "Download a single attachment.",
      input: { attachment_id: id },
      async run({ attachment_id }) {
        const path = cloud ? "api/v2/attachments/" : "rest/api/content/";
        try {
          const item = await api.request(path + segment(attachment_id), { query: cloud ? undefined : { expand: "container" } });
          const page = item.pageId ?? item.blogPostId ?? item.container?.id;
          if (!page || (!cloud && item.type !== "attachment")) throw new Error("Cannot resolve the attachment's content.");
          await ensurePage(String(page));
          const attachment = normalize(item, page);
          return new MediaResult([blob(attachment, await download(api, attachment, cloud), attachment_id)]);
        } catch (error) {
          return new MediaResult([text({ success: false, attachment_id, error: error instanceof Error ? error.message : String(error) })]);
        }
      },
    },
    ...[false, true].map<Tool>(images => ({
      name: images ? "confluence_get_page_images" : "confluence_download_content_attachments",
      description: images ? "Read images on a page." : "Download all attachments on a page.",
      input: { content_id: id },
      async run({ content_id }) {
        return downloadList(api, await all(content_id), cloud, { content_id }, images, false);
      },
    })),
  ];
}
