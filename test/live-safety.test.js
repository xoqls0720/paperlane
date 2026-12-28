import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp, loadConfig } from "../src/server.js";

async function startLive(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperlane-live-test-"));
  const config = {
    ...loadConfig({
      PAPERLANE_MODE: "live",
      SPRITES_TOKEN: "test-sprite-token",
      BOX_CONNECTION_ID: "conn_test",
      BOX_FOLDER_ID: "12345",
      ...env,
    }),
    dataDir,
  };
  const app = await createApp(config);
  const files = new Map();
  const jobs = [];
  let removed = 0;
  let ensured = 0;
  Object.assign(app.sprite, {
    async workDir() { return "/home/sprite/paperlane-work"; },
    async ensure() { ensured++; return { name: config.spriteName, status: "running", created: false }; },
    async list() { return [{ name: config.spriteName }, { name: "unrelated-sprite" }]; },
    async remove() { removed++; return { name: config.spriteName, deleted: true }; },
    async writeFile(p, content) { files.set(p, Buffer.from(content)); },
    async readFile(p) { return files.get(p); },
    async exec(cmd, opts = {}) {
      if (cmd[0] === "rm" || cmd[0] === "mkdir") return { exitCode: 0, stdout: "", stderr: "" };
      const { dir } = opts;
      const jobFile = [...files.keys()].find((p) => p.startsWith(dir + "/job-"));
      const job = JSON.parse(files.get(jobFile).toString());
      files.delete(jobFile);
      jobs.push(job);
      const tag = path.basename(jobFile, ".json").slice(4);
      const report = job.list_only
        ? { folder_id: String(job.folder_id), items: [] }
        : { source: { folder_id: job.folder_id }, summary: { documents: 0, high: 0 }, published: job.publish ? [{ name: "report" }] : [] };
      files.set(dir + "/report-" + tag + ".json", Buffer.from(JSON.stringify(report)));
      files.set(dir + "/report-" + tag + ".md", Buffer.from("# Report"));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  return {
    jobs,
    counts: () => ({ removed, ensured }),
    async call(p, method = "GET", body, token) {
      const headers = {};
      if (token) headers.authorization = "Bearer " + token;
      const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: res.status, data };
    },
    async close() {
      await new Promise((r) => app.server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("live mode locks the demo folder and disables deletion without an admin token", async () => {
  const s = await startLive();
  try {
    assert.equal((await s.call("/")).status, 200);
    const status = await s.call("/api/status");
    assert.equal(status.data.default_folder_id, "12345");
    assert.equal(status.data.folder_locked, true);
    assert.deepEqual((await s.call("/api/sprites")).data.sprites, [{ name: "paperlane-review" }]);

    for (const p of ["/api/documents?folder_id=0", "/api/documents?folder_id=12345&folder_id=999"]) {
      assert.equal((await s.call(p)).status, 403);
    }
    for (const body of [{ folder_id: "0" }, { folder_id: 0 }, { folder_id: ["999"] }, { report_folder_id: "999" }]) {
      assert.equal((await s.call("/api/reviews", "POST", body)).status, 403);
    }
    assert.equal(s.counts().ensured, 0);

    assert.equal((await s.call("/api/documents")).data.folder_id, "12345");
    assert.equal((await s.call("/api/documents?folder_id=12345")).data.folder_id, "12345");
    const review = await s.call("/api/reviews", "POST", {});
    assert.equal(review.status, 201);
    assert.equal(review.data.folder_id, "12345");
    assert.ok(s.jobs.every((j) => String(j.folder_id) === "12345"));

    assert.equal((await s.call("/api/sprites/current", "DELETE")).status, 403);
    assert.equal((await s.call("/api/sprites/current", "DELETE", undefined, "anything")).status, 403);
    assert.equal(s.counts().removed, 0);
  } finally {
    await s.close();
  }
});

test("live admin token protects writes while public demo reviews remain available", async () => {
  const admin = "test-admin-token";
  const s = await startLive({ PAPERLANE_ADMIN_TOKEN: admin });
  try {
    assert.equal((await s.call("/api/sprites/current", "DELETE", undefined, "wrong")).status, 403);
    assert.equal((await s.call("/api/sprites/ensure", "POST", {})).status, 403);
    assert.equal((await s.call("/api/documents")).status, 200);

    const review = await s.call("/api/reviews", "POST", { publish: true });
    assert.equal(review.status, 201);
    assert.equal(review.data.folder_id, "12345");
    assert.equal(s.jobs.at(-1).publish, false);

    const adminReview = await s.call("/api/reviews", "POST", { publish: true }, admin);
    assert.equal(adminReview.status, 201);
    assert.equal(s.jobs.at(-1).publish, true);
    assert.equal((await s.call("/api/reviews", "POST", { folder_id: "999" }, admin)).status, 403);

    assert.equal((await s.call("/api/sprites/ensure", "POST", {}, admin)).status, 200);
    assert.equal(s.counts().removed, 0);
    assert.equal((await s.call("/api/sprites/current", "DELETE", undefined, admin)).status, 200);
    assert.equal(s.counts().removed, 1);
  } finally {
    await s.close();
  }
});
