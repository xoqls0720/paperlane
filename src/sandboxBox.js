// Local stand-in for the Box API as reached through the Sprites connector gateway.
// It speaks the same paths the worker uses against the real gateway:
//   GET  /v1/gateway/list
//   GET  /v1/gateway/<provider>/<connection>/2.0/folders/<id>/items
//   GET  /v1/gateway/<provider>/<connection>/2.0/files/<id>/content
//   POST /v1/gateway/<provider>/<connection>/upload/files/content          (upload)
//   POST /v1/gateway/<provider>/<connection>/2.0/files/<id>/content     (new version)
// Nothing here contacts Box or Fly.io.
import fs from "node:fs";
import path from "node:path";

export class SandboxBox {
  constructor(samplesDir) {
    this.samplesDir = samplesDir;
    this.reset();
  }

  reset() {
    this.nextId = 1000;
    this.files = new Map();
    this.folders = new Map([["0", { id: "0", name: "All Files", children: [] }]]);
    const inbox = this.createFolder("0", "Paperlane Inbox");
    this.inboxId = inbox.id;
    for (const name of fs.readdirSync(this.samplesDir).sort()) {
      const full = path.join(this.samplesDir, name);
      if (fs.statSync(full).isFile()) this.addFile(inbox.id, name, fs.readFileSync(full));
    }
  }

  createFolder(parentId, name) {
    const id = String(this.nextId++);
    this.folders.set(id, { id, name, children: [] });
    this.folders.get(parentId).children.push({ type: "folder", id });
    return { id, name };
  }

  addFile(parentId, name, content) {
    const id = String(this.nextId++);
    this.files.set(id, { id, name, parentId, versions: [Buffer.from(content)], modified_at: new Date().toISOString() });
    this.folders.get(parentId).children.push({ type: "file", id });
    return this.describe(id);
  }

  describe(id) {
    const f = this.files.get(id);
    const content = f.versions[f.versions.length - 1];
    return { type: "file", id: f.id, name: f.name, size: content.length, modified_at: f.modified_at, version: f.versions.length };
  }

  folderItems(folderId) {
    const folder = this.folders.get(folderId);
    if (!folder) return null;
    return folder.children.map((c) =>
      c.type === "file" ? this.describe(c.id) : { type: "folder", id: c.id, name: this.folders.get(c.id).name },
    );
  }

  findFile(folderId, name) {
    const folder = this.folders.get(folderId);
    if (!folder) return null;
    for (const c of folder.children) {
      if (c.type === "file" && this.files.get(c.id).name === name) return c.id;
    }
    return null;
  }

  listFolders() {
    return [...this.folders.values()].map((f) => ({ id: f.id, name: f.name, items: f.children.length }));
  }
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": data.length });
  res.end(data);
}

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) throw new Error("missing multipart boundary");
  const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
  const parts = [];
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const next = body.indexOf(boundary, start + boundary.length);
    if (next === -1) break;
    let part = body.subarray(start + boundary.length, next);
    if (part.subarray(0, 2).toString() === "\r\n") part = part.subarray(2);
    if (part.subarray(part.length - 2).toString() === "\r\n") part = part.subarray(0, part.length - 2);
    const sep = part.indexOf("\r\n\r\n");
    if (sep !== -1) {
      const head = part.subarray(0, sep).toString("utf8");
      const content = part.subarray(sep + 4);
      const name = /name="([^"]*)"/.exec(head)?.[1];
      const filename = /filename="([^"]*)"/.exec(head)?.[1];
      parts.push({ name, filename, content });
    }
    start = next;
  }
  return parts;
}

// Returns true when the request was handled.
export async function handleSandboxGateway(store, req, res, url, connectionId) {
  if (!url.pathname.startsWith("/v1/gateway/")) return false;
  if (url.pathname === "/v1/gateway/list") {
    json(res, 200, {
      connected: [
        {
          provider: "box",
          connection_id: connectionId,
          gateway_base_url: "/v1/gateway/box/" + connectionId,
          usage_snippet: "sandbox",
        },
      ],
      available: [],
    });
    return true;
  }
  const m = /^\/v1\/gateway\/([^/]+)\/([^/]+)\/(?:2\.0\/)?(.*)$/.exec(url.pathname);
  if (!m) {
    json(res, 404, { error: "unknown gateway path" });
    return true;
  }
  const [, provider, conn, rest] = m;
  if (provider !== "box" || conn !== connectionId) {
    json(res, 403, { error: "forbidden", message: "connection denies all sprites by default" });
    return true;
  }
  let route = rest.split("?")[0];
  if (req.method === "POST" && /^upload\/files\/(?:[^/]+\/)?content$/.test(route)) {
    route = route.slice("upload/".length);
  }
  let mm;
  if (req.method === "GET" && (mm = /^folders\/([^/]+)\/items$/.exec(route))) {
    const items = store.folderItems(decodeURIComponent(mm[1]));
    if (!items) return json(res, 404, { code: "not_found" }), true;
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Number(url.searchParams.get("limit") || 100);
    json(res, 200, { total_count: items.length, entries: items.slice(offset, offset + limit), offset, limit });
    return true;
  }
  if (req.method === "GET" && (mm = /^folders\/([^/]+)$/.exec(route))) {
    const f = store.folders.get(decodeURIComponent(mm[1]));
    if (!f) return json(res, 404, { code: "not_found" }), true;
    json(res, 200, { type: "folder", id: f.id, name: f.name });
    return true;
  }
  if (req.method === "GET" && (mm = /^files\/([^/]+)\/content$/.exec(route))) {
    const f = store.files.get(decodeURIComponent(mm[1]));
    if (!f) return json(res, 404, { code: "not_found" }), true;
    const content = f.versions[f.versions.length - 1];
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": content.length });
    res.end(content);
    return true;
  }
  if (req.method === "GET" && (mm = /^files\/([^/]+)$/.exec(route))) {
    const f = store.files.get(decodeURIComponent(mm[1]));
    if (!f) return json(res, 404, { code: "not_found" }), true;
    json(res, 200, store.describe(f.id));
    return true;
  }
  if (req.method === "POST" && route === "files/content") {
    const parts = parseMultipart(await readBody(req), req.headers["content-type"]);
    const attrs = JSON.parse(parts.find((p) => p.name === "attributes")?.content.toString("utf8") || "{}");
    const file = parts.find((p) => p.name === "file");
    const parent = String(attrs.parent?.id ?? "0");
    if (!store.folders.has(parent)) return json(res, 404, { code: "not_found" }), true;
    if (!file || !attrs.name) return json(res, 400, { code: "bad_request" }), true;
    if (store.findFile(parent, attrs.name)) {
      return json(res, 409, { code: "item_name_in_use", message: "Item with the same name already exists" }), true;
    }
    json(res, 201, { total_count: 1, entries: [store.addFile(parent, attrs.name, file.content)] });
    return true;
  }
  if (req.method === "POST" && (mm = /^files\/([^/]+)\/content$/.exec(route))) {
    const f = store.files.get(decodeURIComponent(mm[1]));
    if (!f) return json(res, 404, { code: "not_found" }), true;
    const parts = parseMultipart(await readBody(req), req.headers["content-type"]);
    const file = parts.find((p) => p.name === "file");
    if (!file) return json(res, 400, { code: "bad_request" }), true;
    f.versions.push(Buffer.from(file.content));
    f.modified_at = new Date().toISOString();
    json(res, 201, { total_count: 1, entries: [store.describe(f.id)] });
    return true;
  }
  json(res, 404, { error: "unsupported sandbox route", route });
  return true;
}
