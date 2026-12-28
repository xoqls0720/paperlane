// Paperlane: document review workspace backed by a Sprite and the Box connector.
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SandboxBox, handleSandboxGateway } from "./sandboxBox.js";
import { SandboxSprite, LiveSprite } from "./sprites.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const WORKER = path.join(ROOT, "src", "worker", "review_worker.py");

export function loadConfig(env = process.env) {
  const token = env.SPRITES_TOKEN || "";
  const requested = (env.PAPERLANE_MODE || "auto").toLowerCase();
  const mode = requested === "live" || (requested === "auto" && token) ? "live" : "sandbox";
  return {
    mode,
    port: Number(env.PORT || 8080),
    host: env.HOST || "127.0.0.1",
    dataDir: path.resolve(ROOT, env.PAPERLANE_DATA_DIR || "data"),
    samplesDir: path.join(ROOT, "samples"),
    spriteName: env.SPRITE_NAME || "paperlane-review",
    spritesToken: token,
    spritesApiBase: env.SPRITES_API_BASE || "https://api.sprites.dev",
    // Sprites 2 gateway. Sprites 1 uses https://api.sprites.dev/v1/gateway.
    gatewayBase: env.SPRITE_GATEWAY_BASE || "http://sprite.internal/v1/gateway",
    boxProvider: env.BOX_PROVIDER || "box",
    boxConnectionId: env.BOX_CONNECTION_ID || "",
    boxApiPrefix: env.BOX_API_PREFIX ?? "2.0",
    boxFolderId: env.BOX_FOLDER_ID || "",
    adminToken: env.PAPERLANE_ADMIN_TOKEN || "",
    asOf: env.REVIEW_DATE || "2026-12-28",
    python: env.PYTHON || "python3",
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".ico": "image/x-icon",
};

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": data.length,
    "cache-control": "no-store",
  });
  res.end(data);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("request too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export async function createApp(config = loadConfig()) {
  await fsp.mkdir(config.dataDir, { recursive: true });
  const sandboxBox = new SandboxBox(config.samplesDir);
  const sandboxConnection = "conn_sandbox_box";
  const reviews = new Map();
  const events = [];
  let counter = 0;
  let spriteReady = null;

  const sprite =
    config.mode === "live"
      ? new LiveSprite({ token: config.spritesToken, name: config.spriteName, baseUrl: config.spritesApiBase })
      : new SandboxSprite({ root: path.join(config.dataDir, "sprites"), name: config.spriteName });

  function logEvent(message) {
    events.unshift({ at: new Date().toISOString(), message });
    if (events.length > 60) events.pop();
  }

  function connectionId() {
    return config.mode === "sandbox" ? sandboxConnection : config.boxConnectionId;
  }

  async function ensureSprite() {
    const info = await sprite.ensure();
    spriteReady = info;
    return info;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    try {
      if (config.mode === "sandbox" && url.pathname.startsWith("/v1/gateway/")) {
        // Only loopback callers may use the sandbox gateway.
        const remote = req.socket.remoteAddress || "";
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return sendJson(res, 403, { error: "loopback only" });
        await handleSandboxGateway(sandboxBox, req, res, url, sandboxConnection);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
        return;
      }
      await serveStatic(req, res, url);
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { error: String(err.message || err).slice(0, 400) });
    }
  });

  async function serveStatic(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    const full = path.normalize(path.join(PUBLIC, rel));
    if (!full.startsWith(PUBLIC)) return sendJson(res, 403, { error: "forbidden" });
    let stat;
    try {
      stat = await fsp.stat(full);
    } catch {
      return sendJson(res, 404, { error: "not found" });
    }
    if (!stat.isFile()) return sendJson(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": MIME[path.extname(full)] || "application/octet-stream", "content-length": stat.size });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(full).pipe(res);
  }

  function localPort() {
    const addr = server.address();
    return typeof addr === "object" && addr ? addr.port : config.port;
  }

  async function status() {
    let sprites = [];
    let spriteError = null;
    try {
      sprites = await sprite.list();
    } catch (err) {
      spriteError = String(err.message).slice(0, 300);
    }
    const missing = [];
    if (config.mode === "live" && !config.boxConnectionId) missing.push("BOX_CONNECTION_ID");
    return {
      mode: config.mode,
      sprite: {
        name: config.spriteName,
        ready: Boolean(spriteReady),
        info: spriteReady,
        known: sprites.filter((s) => config.mode === "sandbox" || String(s.name || "").startsWith("paperlane")),
        error: spriteError,
      },
      connector: {
        provider: config.boxProvider,
        connection_id: connectionId() || null,
        configured: Boolean(connectionId()),
        gateway: config.mode === "sandbox" ? "local sandbox gateway" : config.gatewayBase,
        credential_on_sprite: false,
      },
      default_folder_id: config.mode === "sandbox" ? sandboxBox.inboxId : config.boxFolderId || "0",
      folder_locked: config.mode === "live" && Boolean(config.boxFolderId),
      as_of: config.asOf,
      missing_settings: missing,
      reviews: reviews.size,
      events: events.slice(0, 12),
    };
  }

  function isAdmin(req) {
    if (!config.adminToken) return false;
    const match = /^Bearer (.+)$/i.exec(req.headers.authorization || "");
    if (!match) return false;
    const supplied = createHash("sha256").update(match[1]).digest();
    const expected = createHash("sha256").update(config.adminToken).digest();
    return timingSafeEqual(supplied, expected);
  }

  function requireAdmin(req) {
    if (config.mode === "live" && !isAdmin(req)) {
      throw Object.assign(new Error("administrator authorization required"), { status: 403 });
    }
  }

  function liveFolder(requested) {
    const locked = config.boxFolderId ? String(config.boxFolderId) : "";
    if (!locked) return String(requested || "0");
    if (requested === undefined || requested === null || requested === "") return locked;
    if ((typeof requested !== "string" && typeof requested !== "number") || String(requested) !== locked) {
      throw Object.assign(new Error("this dashboard is restricted to the configured Box folder"), { status: 403 });
    }
    return locked;
  }

  async function listDocuments(folderId) {
    if (config.mode === "sandbox") {
      const items = sandboxBox.folderItems(String(folderId || sandboxBox.inboxId)) || [];
      return { folder_id: String(folderId || sandboxBox.inboxId), items };
    }
    // Live listing runs on the sprite so the Box call goes through the gateway.
    const resolved = liveFolder(folderId);
    await ensureSprite();
    const job = liveJob({ folder_id: resolved, list_only: true });
    const result = await runOnSprite(job, "list");
    return result;
  }

  function liveJob(extra) {
    return {
      mode: "sprite",
      gateway_base: config.gatewayBase,
      provider: config.boxProvider,
      connection_id: config.boxConnectionId,
      api_prefix: config.boxApiPrefix,
      as_of: config.asOf,
      ...extra,
    };
  }

  async function runOnSprite(job, tag) {
    const workDir = config.mode === "sandbox" ? "work" : (await sprite.workDir()) + "/" + randomUUID();
    try {
      return await runInWorkDir(job, tag, workDir);
    } finally {
      if (config.mode === "live") {
        await sprite.exec(["rm", "-rf", "--", workDir]).catch(() => {});
      }
    }
  }

  async function runInWorkDir(job, tag, workDir) {
    if (config.mode === "live") {
      // Create the directory as the Sprite user; uploaded files are owned by root.
      const made = await sprite.exec(["mkdir", "-p", "--", workDir]);
      if (made.exitCode !== 0) throw new Error("could not create Sprite working directory: " + made.stderr.slice(0, 300));
    }
    const jobPath = workDir + "/job-" + tag + ".json";
    const outPath = workDir + "/report-" + tag + ".json";
    const mdPath = workDir + "/report-" + tag + ".md";
    await sprite.writeFile(workDir + "/review_worker.py", await fsp.readFile(WORKER));
    if (job.list_only) {
      const listScript = [
        "import json, sys",
        "sys.path.insert(0, '.')",
        "from review_worker import BoxGateway",
        "job = json.load(open(sys.argv[1]))",
        "box = BoxGateway(job['gateway_base'], job.get('provider', 'box'), job['connection_id'], job.get('api_prefix', '2.0'))",
        "items = box.folder_items(job['folder_id'])",
        "json.dump({'folder_id': str(job['folder_id']), 'items': items}, open(sys.argv[2], 'w'))",
      ].join("\n");
      await sprite.writeFile(workDir + "/list_folder.py", listScript);
      await sprite.writeFile(jobPath, JSON.stringify(job));
      const r = await sprite.exec([config.python, "list_folder.py", "job-" + tag + ".json", "report-" + tag + ".json"], { dir: workDir });
      if (r.exitCode !== 0) throw Object.assign(new Error("listing failed: " + ((r.stderr || r.stdout).slice(-600) || "exit code " + r.exitCode)), { status: 502 });
      return JSON.parse((await sprite.readFile(outPath)).toString());
    }
    await sprite.writeFile(jobPath, JSON.stringify(job));
    const r = await sprite.exec(
      [config.python, "review_worker.py", "--job", "job-" + tag + ".json", "--out", "report-" + tag + ".json", "--markdown", "report-" + tag + ".md"],
      { dir: workDir },
    );
    if (r.exitCode !== 0) throw Object.assign(new Error("review failed: " + (r.stderr || r.stdout).slice(0, 400)), { status: 502 });
    const report = JSON.parse((await sprite.readFile(outPath)).toString());
    const markdown = (await sprite.readFile(mdPath)).toString();
    return { report, markdown, exec: { exitCode: r.exitCode } };
  }

  async function runReview(body, admin = false) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw Object.assign(new Error("request body must be a JSON object"), { status: 400 });
    }
    const folderId = config.mode === "live"
      ? liveFolder(body.folder_id)
      : String(body.folder_id || sandboxBox.inboxId);
    if (config.mode === "live" && config.boxFolderId && body.report_folder_id !== undefined) {
      liveFolder(body.report_folder_id);
    }
    if (config.mode === "live" && !config.boxConnectionId) {
      throw Object.assign(new Error("BOX_CONNECTION_ID is not set"), { status: 409 });
    }
    const id = "r" + String(++counter).padStart(3, "0");
    const started = Date.now();
    const info = await ensureSprite();
    const publicReadOnly = config.mode === "live" && Boolean(config.adminToken) && !admin;
    const publish = body.publish !== false && !publicReadOnly;
    let job;
    if (config.mode === "sandbox") {
      job = {
        mode: "sandbox",
        gateway_base: "http://127.0.0.1:" + localPort() + "/v1/gateway",
        provider: "box",
        connection_id: sandboxConnection,
        api_prefix: "2.0",
        folder_id: folderId,
        as_of: body.as_of || config.asOf,
        publish,
      };
    } else {
      job = liveJob({ folder_id: folderId, as_of: body.as_of || config.asOf, publish });
    }
    logEvent("Review " + id + " started on sprite " + config.spriteName + " (" + config.mode + ").");
    const { report, markdown } = await runOnSprite(job, id);
    const record = {
      id,
      mode: config.mode,
      sprite: { name: info.name, created: info.created },
      folder_id: folderId,
      duration_ms: Date.now() - started,
      created_at: new Date().toISOString(),
      report,
      markdown,
    };
    reviews.set(id, record);
    await fsp.writeFile(path.join(config.dataDir, id + ".json"), JSON.stringify(record, null, 2));
    logEvent("Review " + id + " finished: " + report.summary.documents + " documents, " + report.summary.high + " high findings.");
    return record;
  }

  function publicReview(record, full = true) {
    const base = {
      id: record.id,
      mode: record.mode,
      sprite: record.sprite,
      folder_id: record.folder_id,
      duration_ms: record.duration_ms,
      created_at: record.created_at,
      summary: record.report.summary,
      published: record.report.published,
    };
    if (!full) return base;
    return { ...base, report: record.report, markdown: record.markdown };
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    if (req.method === "GET" && p === "/api/health") return sendJson(res, 200, { ok: true, mode: config.mode });
    if (req.method === "GET" && p === "/api/status") return sendJson(res, 200, await status());

    if (p === "/api/sprites" && req.method === "GET") {
      const sprites = await sprite.list();
      return sendJson(res, 200, {
        sprites: config.mode === "live" && !isAdmin(req) ? sprites.filter((item) => item.name === config.spriteName) : sprites,
      });
    }
    if (p === "/api/sprites/ensure" && req.method === "POST") {
      if (config.mode === "live" && config.adminToken) requireAdmin(req);
      const info = await ensureSprite();
      logEvent("Sprite " + info.name + (info.created ? " created." : " already present."));
      return sendJson(res, 200, info);
    }
    if (p === "/api/sprites/current" && req.method === "DELETE") {
      requireAdmin(req);
      const out = await sprite.remove();
      spriteReady = null;
      logEvent("Sprite " + out.name + " deleted.");
      return sendJson(res, 200, out);
    }

    if (p === "/api/documents" && req.method === "GET") {
      if (config.mode === "live") {
        for (const value of url.searchParams.getAll("folder_id")) liveFolder(value);
      }
      return sendJson(res, 200, await listDocuments(url.searchParams.get("folder_id")));
    }

    if (p === "/api/sandbox/upload" && req.method === "POST") {
      if (config.mode !== "sandbox") return sendJson(res, 409, { error: "uploads through the dashboard are only available in sandbox mode; add files in Box instead" });
      const body = await readJson(req, 8 * 1024 * 1024);
      const name = String(body.name || "").replace(/[\\/]/g, "_").trim();
      if (!name || typeof body.content !== "string") return sendJson(res, 400, { error: "name and content are required" });
      const folder = String(body.folder_id || sandboxBox.inboxId);
      if (!sandboxBox.folders.has(folder)) return sendJson(res, 404, { error: "folder not found" });
      if (sandboxBox.findFile(folder, name)) return sendJson(res, 409, { error: "a file with that name already exists" });
      const content = body.encoding === "base64" ? Buffer.from(body.content, "base64") : Buffer.from(body.content, "utf8");
      const file = sandboxBox.addFile(folder, name, content);
      logEvent("Added " + name + " to the sandbox folder.");
      return sendJson(res, 201, file);
    }
    if (p === "/api/sandbox/reset" && req.method === "POST") {
      if (config.mode !== "sandbox") return sendJson(res, 409, { error: "only available in sandbox mode" });
      sandboxBox.reset();
      reviews.clear();
      logEvent("Sandbox folder reset to the sample documents.");
      return sendJson(res, 200, { ok: true });
    }
    if (p === "/api/sandbox/files" && req.method === "GET") {
      if (config.mode !== "sandbox") return sendJson(res, 409, { error: "only available in sandbox mode" });
      const id = url.searchParams.get("id");
      const f = sandboxBox.files.get(String(id));
      if (!f) return sendJson(res, 404, { error: "file not found" });
      const content = f.versions[f.versions.length - 1];
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": content.length });
      return res.end(content);
    }

    if (p === "/api/reviews" && req.method === "POST") {
      const body = await readJson(req);
      const record = await runReview(body, isAdmin(req));
      return sendJson(res, 201, publicReview(record));
    }
    if (p === "/api/reviews" && req.method === "GET") {
      return sendJson(res, 200, { reviews: [...reviews.values()].reverse().map((r) => publicReview(r, false)) });
    }
    let m;
    if ((m = /^\/api\/reviews\/([a-z0-9]+)(\.md|\.json)?$/.exec(p)) && req.method === "GET") {
      const record = reviews.get(m[1]);
      if (!record) return sendJson(res, 404, { error: "review not found" });
      if (m[2] === ".md") {
        const data = Buffer.from(record.markdown);
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": 'attachment; filename="paperlane-' + record.id + '.md"',
        });
        return res.end(data);
      }
      if (m[2] === ".json") {
        const data = Buffer.from(JSON.stringify(record.report, null, 2));
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="paperlane-' + record.id + '.json"',
        });
        return res.end(data);
      }
      return sendJson(res, 200, publicReview(record));
    }
    return sendJson(res, 404, { error: "not found" });
  }

  return { server, config, sprite, sandboxBox, reviews };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const app = await createApp(config);
  app.server.listen(config.port, config.host, () => {
    const addr = app.server.address();
    console.log("Paperlane listening on http://" + config.host + ":" + addr.port + " (" + config.mode + " mode)");
  });
  const stop = () => app.server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
