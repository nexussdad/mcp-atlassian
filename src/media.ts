import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Api, ApiError, MediaResult, segment, type Tool } from "./core.js";

const fileLimit = 50 * 1024 * 1024;
const sizeLimit = 64 * 1024 * 1024;
const id = z.string().min(1);
const imageTypes: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp",
};
const mime = (name: string) => imageTypes[extname(name).toLowerCase()] ?? "application/octet-stream";

function isWithin(root: string, path: string): boolean {
  const name = relative(root, path);
  return Boolean(name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name));
}

export async function readConfinedFile(path: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  const base = env.MCP_ATLASSIAN_FILES_DIR;
  if (!base) throw new Error("Set MCP_ATLASSIAN_FILES_DIR to a dedicated file directory.");
  const root = await realpath(base);
  if (!isWithin(resolve(root, ".."), root) || root === await realpath(homedir()).catch(() => homedir())) {
    throw new Error("MCP_ATLASSIAN_FILES_DIR must be a dedicated directory.");
  }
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

export function decodeFile(value: string): Buffer {
  if (value.length > Math.ceil(fileLimit / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Expected valid base64 for a file no larger than 50 MiB.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > fileLimit) throw new Error("Attachment exceeds 50 MiB.");
  return bytes;
}

export function attachmentForm(name: string, bytes: Buffer, comment?: string, minorEdit?: boolean, mediaType = mime(name)): FormData {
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

async function downloadList(api: Api, source: Attachment[], cloud: boolean,
  reference: Record<string, string>, images: boolean, textForFiles: boolean): Promise<MediaResult> {
  const items = images ? source.filter(item => item.media.startsWith("image/")) : source;
  const content: ContentBlock[] = [];
  const failed = [];
  let remaining = sizeLimit;
  for (const item of items) {
    try {
      if (!remaining) throw new Error("Inline response budget exhausted.");
      const data = await download(api, item, cloud, Math.min(fileLimit, remaining));
      remaining -= data.length;
      if (images) content.push({ type: "image", mimeType: item.media, data: data.toString("base64") });
      else if (textForFiles && !item.media.startsWith("image/")) content.push(text({
        success: true, ...reference, filename: item.name, mime_type: item.media, encoding: "base64", content: data.toString("base64"),
      }));
      else content.push(blob(item, data, Object.values(reference)[0]));
    } catch (error) {
      failed.push({ filename: item.name, error: error instanceof Error ? error.message : "Download failed" });
    }
  }
  return new MediaResult([text({
    success: true, ...reference, total: items.length, downloaded: content.length, failed,
  }), ...content]);
}

export function jiraMediaTools(api: Api, cloud: boolean): Tool[] {
  const prefix = `rest/api/${cloud ? "3" : "2"}`;
  return [false, true].map(images => ({
    name: images ? "jira_get_issue_images" : "jira_download_attachments",
    description: images ? "Read image attachments." : "Download Jira attachments.",
    input: { issue_key: id },
    async run({ issue_key }) {
      const issue = await api.request(`${prefix}/issue/${segment(issue_key)}`, { query: { fields: "attachment" } });
      const records = (issue.fields?.attachment ?? []) as Array<Record<string, any>>;
      const items = records.map(a => ({
        id: String(a.id), name: a.filename, size: a.size,
        media: a.mimeType && a.mimeType !== "application/octet-stream" ? a.mimeType : mime(a.filename),
        path: cloud ? `${prefix}/attachment/content/${segment(a.id)}` : api.relativeLink(a.content),
      }));
      return downloadList(api, items, cloud, { issue_key: issue.key || issue_key }, images, true);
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
    const result = await api.request(path, { method: "POST", form: attachmentForm(name, data, deferred ? undefined : comment, minor) });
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
        const data = a.file_path ? await readConfinedFile(a.file_path, env) : decodeFile(a.content_base64);
        return upload(a.content_id, name, data, a.comment, a.minor_edit);
      },
    },
    {
      name: "confluence_upload_attachments", description: "Upload several files.", write: true,
      input: { content_id: id, file_paths: id, comment: z.string().optional(), minor_edit: z.boolean().default(false) },
      async run(a) {
        const outcomes = [];
        for (const path of a.file_paths.split(",").map((name: string) => name.trim()).filter(Boolean)) {
          try {
            outcomes.push({ success: true, attachment: await upload(a.content_id, basename(path),
              await readConfinedFile(path, env), a.comment, a.minor_edit) });
          } catch (error) {
            outcomes.push({ success: false, filename: basename(path), error: error instanceof ApiError ? error.message : "Upload failed" });
          }
        }
        return outcomes;
      },
    },
    {
      name: "confluence_download_attachment", description: "Download a single attachment.",
      input: { attachment_id: id },
      async run({ attachment_id }) {
        const path = cloud ? "api/v2/attachments/" : "rest/api/content/";
        const item = await api.request(path + segment(attachment_id), { query: cloud ? undefined : { expand: "container" } });
        const page = item.pageId ?? item.blogPostId ?? item.container?.id;
        if (!page || (!cloud && item.type !== "attachment")) throw new Error("Cannot resolve the attachment's content.");
        await ensurePage(String(page));
        const attachment = normalize(item, page);
        return new MediaResult([blob(attachment, await download(api, attachment, cloud), String(page))]);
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
