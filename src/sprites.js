// Sprite lifecycle adapters.
//
// Both adapters expose the same small surface:
//   ensure()                  -> create the sprite if it does not exist
//   list()                    -> sprites known to this backend
//   writeFile(path, content)  -> put a file on the sprite
//   readFile(path)            -> read a file from the sprite
//   exec(argv, opts)          -> run a command, resolving { exitCode, stdout, stderr }
//   remove()                  -> destroy the sprite
//
// SandboxSprite keeps a directory on local disk and runs commands as local
// processes, so every feature works with no Fly.io account.
// LiveSprite talks to the Sprites REST API (https://api.sprites.dev) with an
// organization token read from SPRITES_TOKEN.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function assertSpriteName(name) {
  if (!NAME_RE.test(name)) throw new Error("sprite name must be lowercase letters, digits and dashes");
  return name;
}

function runProcess(argv, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...(env || {}) } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: stderr + String(err.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}

export class SandboxSprite {
  constructor({ root, name }) {
    this.mode = "sandbox";
    this.root = root;
    this.name = assertSpriteName(name);
    this.dir = path.join(root, this.name);
    this.createdAt = null;
  }

  async ensure() {
    const existed = fs.existsSync(this.dir);
    await fsp.mkdir(path.join(this.dir, "work"), { recursive: true });
    if (!existed || !this.createdAt) this.createdAt = new Date().toISOString();
    return { name: this.name, status: "running", created: !existed, created_at: this.createdAt, backend: "sandbox" };
  }

  async list() {
    if (!fs.existsSync(this.root)) return [];
    const names = (await fsp.readdir(this.root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    return names.map((n) => ({ name: n, status: "running", backend: "sandbox" }));
  }

  resolve(p) {
    const clean = path.normalize(p).replace(/^(\.\.[/\\])+/, "");
    const full = path.resolve(this.dir, clean.replace(/^\/+/, ""));
    if (!full.startsWith(path.resolve(this.dir))) throw new Error("path escapes sprite");
    return full;
  }

  async writeFile(p, content) {
    const full = this.resolve(p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content);
    return { path: p, size: Buffer.byteLength(content) };
  }

  async readFile(p) {
    return fsp.readFile(this.resolve(p));
  }

  async exec(argv, opts = {}) {
    const cwd = opts.dir ? this.resolve(opts.dir) : this.dir;
    return runProcess(argv, { cwd, env: opts.env, timeoutMs: opts.timeoutMs });
  }

  async remove() {
    await fsp.rm(this.dir, { recursive: true, force: true });
    this.createdAt = null;
    return { name: this.name, deleted: true };
  }
}

export class SpritesApiError extends Error {
  constructor(status, message) {
    super("Sprites API HTTP " + status + ": " + message);
    this.status = status;
  }
}

export class LiveSprite {
  constructor({ token, name, baseUrl = "https://api.sprites.dev", fetchImpl = fetch }) {
    if (!token) throw new Error("SPRITES_TOKEN is required in live mode");
    this.mode = "live";
    this.token = token;
    this.name = assertSpriteName(name);
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetch = fetchImpl;
    this.backend = null;
    this.homeWorkDir = null;
  }

  headers(extra = {}) {
    return { Authorization: "Bearer " + this.token, ...extra };
  }

  async call(method, pathname, { body, headers, query } = {}) {
    const url = new URL(this.baseUrl + pathname);
    for (const [k, v] of Object.entries(query || {})) {
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }
    const res = await this.fetch(url, { method, headers: this.headers(headers), body });
    return res;
  }

  async errorText(res) {
    const text = await res.text().catch(() => "");
    return text.replaceAll(this.token, "[redacted]").slice(0, 300);
  }

  spritePath(suffix = "") {
    return "/v1/sprites/" + encodeURIComponent(this.name) + suffix;
  }

  async get() {
    const res = await this.call("GET", this.spritePath());
    if (res.status === 404) return null;
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    return res.json();
  }

  async ensure(labels = ["paperlane"]) {
    const existing = await this.get();
    if (existing) {
      this.backend = normalizeSprite(existing).backend;
      return { ...normalizeSprite(existing), created: false };
    }
    const res = await this.call("POST", "/v1/sprites", {
      body: JSON.stringify({ name: this.name, labels }),
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok && res.status !== 409) throw new SpritesApiError(res.status, await this.errorText(res));
    const created = res.ok ? await res.json() : await this.get();
    const info = normalizeSprite(created || { name: this.name });
    this.backend = info.backend;
    return { ...info, created: res.status !== 409 };
  }

  async list() {
    const res = await this.call("GET", "/v1/sprites");
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    const data = await res.json();
    const items = data.sprites || data.data || [];
    return items.map(normalizeSprite);
  }

  async isLegacy() {
    if (!this.backend) {
      const info = await this.get();
      this.backend = info ? normalizeSprite(info).backend : null;
    }
    return this.backend === "sprites_1" || this.backend === "sprites";
  }

  async workDir() {
    if (this.homeWorkDir) return this.homeWorkDir;
    const r = await this.exec(["python3", "-c", "import os; print(os.path.join(os.path.expanduser('~'), 'paperlane-work'))"]);
    const dir = r.stdout.trim();
    if (r.exitCode !== 0 || !dir.startsWith("/")) {
      throw new Error("could not determine a writable Sprite working directory: " + r.stderr.slice(0, 300));
    }
    this.homeWorkDir = dir;
    return dir;
  }

  async writeFile(p, content) {
    const res = await this.call("PUT", this.spritePath("/fs/write"), {
      query: { path: p, mkdirParents: "true" },
      body: Buffer.from(content),
      headers: { "Content-Type": "application/octet-stream" },
    });
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    return res.json();
  }

  async readFile(p) {
    if (await this.isLegacy()) return this.readFileLegacy(p);
    const r = await this.exec(["cat", "--", p]);
    if (r.exitCode !== 0) throw new Error("could not read Sprite file: " + r.stderr.slice(0, 300));
    return r.stdoutBytes;
  }

  async exec(argv, opts = {}) {
    if (await this.isLegacy()) return this.execLegacy(argv, opts);
    const body = {
      argv: argv.map(String),
      timeout_ms: 120000,
      output_encoding: "base64",
      ...(opts.dir ? { dir: opts.dir } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    };
    const res = await this.call("POST", this.spritePath("/exec"), {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "Sprites-Api-Version": "2026-12-01" },
    });
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    const stdout = [];
    const stderr = [];
    let final = null;
    const decode = (value, encoding) => Buffer.from(value || "", encoding === "base64" ? "base64" : "utf8");
    for (const line of (await res.text()).split("\n")) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        throw new Error("Sprites API returned an invalid execution event");
      }
      if (event.type === "stdout") stdout.push(decode(event.data, event.encoding));
      else if (event.type === "stderr") stderr.push(decode(event.data, event.encoding));
      else if (event.type === "exec") final = event;
      else if (event.type === "error" || event.error) {
        const err = event.error;
        const message = typeof err === "string" ? err : err?.message || err?.code || "unknown error";
        throw new Error("Sprite execution failed: " + String(message).replaceAll(this.token, "[redacted]").slice(0, 300));
      }
    }
    if (!final || !Number.isInteger(final.exit_status)) {
      throw new Error("Sprites API execution ended without an exit status");
    }
    const out = stdout.length ? Buffer.concat(stdout) : decode(final.stdout, final.encoding);
    const err = stderr.length ? Buffer.concat(stderr) : decode(final.stderr, final.encoding);
    return { exitCode: final.exit_status, stdout: out.toString("utf8"), stderr: err.toString("utf8"), stdoutBytes: out };
  }

  async readFileLegacy(p) {
    const res = await this.call("GET", this.spritePath("/fs/read"), { query: { path: p } });
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    return Buffer.from(await res.arrayBuffer());
  }

  // The HTTP exec response multiplexes stdout/stderr and is framed by transport
  // chunk boundaries, so the command writes its streams and exit code to files
  // and we read those back through the filesystem API instead.
  async execLegacy(argv, opts = {}) {
    const stamp = Date.now() + "-" + Math.random().toString(16).slice(2, 8);
    const outPath = "/tmp/paperlane-" + stamp + ".out";
    const errPath = "/tmp/paperlane-" + stamp + ".err";
    const codePath = "/tmp/paperlane-" + stamp + ".code";
    const quoted = argv.map(shellQuote).join(" ");
    const dir = opts.dir ? "cd " + shellQuote(opts.dir) + " && " : "";
    const script = dir + quoted + " > " + outPath + " 2> " + errPath + "; echo $? > " + codePath;
    const env = Object.entries(opts.env || {}).map(([k, v]) => k + "=" + v);
    const res = await this.call("POST", this.spritePath("/exec"), {
      query: { cmd: ["bash", "-lc", script], ...(env.length ? { env } : {}) },
    });
    if (!res.ok) throw new SpritesApiError(res.status, await this.errorText(res));
    await res.arrayBuffer();
    const [stdout, stderr, code] = await Promise.all([
      this.readFileLegacy(outPath).catch(() => Buffer.from("")),
      this.readFileLegacy(errPath).catch(() => Buffer.from("")),
      this.readFileLegacy(codePath).catch(() => Buffer.from("-1")),
    ]);
    return { exitCode: Number.parseInt(code.toString().trim(), 10), stdout: stdout.toString(), stderr: stderr.toString() };
  }

  async remove() {
    const res = await this.call("DELETE", this.spritePath());
    if (!res.ok && res.status !== 404) throw new SpritesApiError(res.status, await this.errorText(res));
    return { name: this.name, deleted: true };
  }
}

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function normalizeSprite(s) {
  const inner = s && s.data && typeof s.data === "object" && !Array.isArray(s.data) ? { ...s, ...s.data } : s || {};
  return {
    name: inner.name,
    status: inner.status || "unknown",
    created_at: inner.created_at,
    backend: inner.backend || null,
    url: inner.url,
  };
}
