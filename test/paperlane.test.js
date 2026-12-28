import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, loadConfig } from "../src/server.js";
import { SandboxSprite, LiveSprite, shellQuote } from "../src/sprites.js";
import { parseMultipart } from "../src/sandboxBox.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function startApp(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperlane-test-"));
  const config = { ...loadConfig({ PAPERLANE_MODE: "sandbox" }), dataDir, port: 0, host: "127.0.0.1", ...extra };
  const app = await createApp(config);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  return {
    app,
    base,
    async close() {
      await new Promise((r) => app.server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function json(base, pathname, options) {
  const res = await fetch(base + pathname, options);
  const body = await res.json();
  return { status: res.status, body };
}

test("worker extracts invoice fields and flags arithmetic, date and duplicate problems", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperlane-worker-"));
  const script = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "import review_worker as w",
    "text = open(sys.argv[2]).read()",
    "inv = w.extract_invoice(text)",
    "import datetime as dt",
    "f = w.check_invoice('x', inv, dt.date(2026, 12, 28))",
    "print(json.dumps({'inv': inv, 'codes': sorted(x['code'] for x in f)}))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", script, path.join(ROOT, "src/worker"), path.join(ROOT, "samples/invoice-2210-bluebird.txt")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.inv.invoice_number, "INV-2210");
  assert.equal(out.inv.vendor, "Bluebird Printworks");
  assert.equal(out.inv.line_items.length, 2);
  assert.deepEqual(out.codes, ["due_before_issue", "line_amount_mismatch", "overdue", "subtotal_mismatch", "total_mismatch"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("worker flags contract problems", () => {
  const script = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "import review_worker as w",
    "text = open(sys.argv[2]).read()",
    "c = w.extract_contract(text)",
    "f = w.check_contract('c', c)",
    "print(json.dumps({'c': c, 'codes': sorted(x['code'] for x in f)}))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", script, path.join(ROOT, "src/worker"), path.join(ROOT, "samples/contract-harbor-bluebird.txt")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.c.party_b, "Bluebird Printworks");
  assert.deepEqual(out.codes, ["end_before_effective", "missing_liability_cap", "missing_signature", "renewal_without_notice"]);
});

test("clean samples produce no high findings of their own", () => {
  const script = [
    "import sys, json, datetime as dt",
    "sys.path.insert(0, sys.argv[1])",
    "import review_worker as w",
    "inv = w.extract_invoice(open(sys.argv[2]).read())",
    "c = w.extract_contract(open(sys.argv[3]).read())",
    "f = w.check_invoice('i', inv, dt.date(2026, 12, 28)) + w.check_contract('c', c)",
    "print(json.dumps(f))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", script, path.join(ROOT, "src/worker"), path.join(ROOT, "samples/invoice-1042-northwind.txt"), path.join(ROOT, "samples/contract-harbor-northwind.txt")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test("multipart parser reads attributes and file parts", () => {
  const boundary = "abc123";
  const body = Buffer.from(
    "--" + boundary + "\r\nContent-Disposition: form-data; name=\"attributes\"\r\n\r\n{\"name\":\"a.md\"}\r\n" +
    "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.md\"\r\nContent-Type: text/markdown\r\n\r\nhello\r\nworld\r\n" +
    "--" + boundary + "--\r\n",
  );
  const parts = parseMultipart(body, "multipart/form-data; boundary=" + boundary);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].content.toString(), '{"name":"a.md"}');
  assert.equal(parts[1].filename, "a.md");
  assert.equal(parts[1].content.toString(), "hello\r\nworld");
});

test("sandbox sprite lifecycle writes, runs and removes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperlane-sprite-"));
  const sprite = new SandboxSprite({ root, name: "paperlane-test" });
  const created = await sprite.ensure();
  assert.equal(created.created, true);
  assert.equal((await sprite.ensure()).created, false);
  await sprite.writeFile("work/hello.txt", "hello sprite");
  assert.equal((await sprite.readFile("work/hello.txt")).toString(), "hello sprite");
  const run = await sprite.exec(["python3", "-c", "print('ran')"], { dir: "work" });
  assert.equal(run.exitCode, 0);
  assert.equal(run.stdout.trim(), "ran");
  const fail = await sprite.exec(["python3", "-c", "import sys; sys.exit(3)"]);
  assert.equal(fail.exitCode, 3);
  assert.equal((await sprite.list()).length, 1);
  await sprite.remove();
  assert.equal((await sprite.list()).length, 0);
  assert.throws(() => new SandboxSprite({ root, name: "../bad" }));
  fs.rmSync(root, { recursive: true, force: true });
});

test("shell quoting keeps arguments intact", () => {
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("live sprite client uses the documented Sprites 2 API endpoints", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperlane-live-client-"));
  try {
    const calls = [];
    let exists = false;
    const fakeFetch = async (url, init) => {
      const u = new URL(url);
      calls.push({ method: init.method, path: u.pathname, auth: init.headers.Authorization, version: init.headers["Sprites-Api-Version"] });
      if (init.method === "GET" && u.pathname === "/v1/sprites/paperlane-review") {
        return exists ? Response.json({ name: "paperlane-review", backend: "sprites_2" }) : new Response("missing", { status: 404 });
      }
      if (init.method === "POST" && u.pathname === "/v1/sprites") {
        exists = true;
        return Response.json({ name: "paperlane-review", status: "running", backend: "sprites_2" }, { status: 201 });
      }
      if (init.method === "PUT" && u.pathname.endsWith("/fs/write")) {
        assert.equal(u.searchParams.get("mkdirParents"), "true");
        const file = u.searchParams.get("path");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, init.body);
        return Response.json({ path: file, size: init.body.length, mode: "0644" });
      }
      if (init.method === "POST" && u.pathname.endsWith("/exec")) {
        const body = JSON.parse(init.body);
        assert.equal(body.output_encoding, "base64");
        const r = spawnSync(body.argv[0], body.argv.slice(1), { cwd: body.dir, env: { ...process.env, HOME: dir, ...body.env } });
        const events = [
          { type: "exec_status", status: "running" },
          { type: "stdout", data: r.stdout.toString("base64"), encoding: "base64" },
          { type: "stderr", data: r.stderr.toString("base64"), encoding: "base64" },
          { type: "exec", exit_status: r.status, stdout: r.stdout.toString("base64"), stderr: r.stderr.toString("base64"), encoding: "base64" },
        ];
        return new Response(events.map((x) => JSON.stringify(x)).join("\n") + "\n");
      }
      if (init.method === "GET" && u.pathname === "/v1/sprites") return Response.json({ sprites: [{ name: "paperlane-review", status: "running" }] });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return new Response("unexpected", { status: 500 });
    };
    const sprite = new LiveSprite({ token: "test-token-value", name: "paperlane-review", fetchImpl: fakeFetch });
    const ensured = await sprite.ensure();
    assert.equal(ensured.created, true);
    const work = await sprite.workDir();
    assert.equal(work, path.join(dir, "paperlane-work"));
    const file = path.join(work, "nested", "a.bin");
    const content = Buffer.concat([Buffer.alloc(60000, 7), Buffer.from([0, 255, 254])]);
    await sprite.writeFile(file, content);
    assert.deepEqual(await sprite.readFile(file), content);
    await sprite.writeFile(file, "abc");
    assert.equal((await sprite.readFile(file)).toString(), "abc");
    const run = await sprite.exec(["python3", "-c", "import os,sys; print(os.getcwd()); print('problem',file=sys.stderr); sys.exit(3)"], { dir: work });
    assert.equal(run.exitCode, 3);
    assert.equal(run.stdout.trim(), work);
    assert.equal(run.stderr.trim(), "problem");
    await assert.rejects(sprite.readFile(path.join(work, "missing")), /could not read Sprite file/);
    assert.equal((await sprite.list()).length, 1);
    await sprite.remove();
    assert.ok(calls.every((c) => c.auth === "Bearer test-token-value"));
    assert.ok(calls.filter((c) => c.path.endsWith("/exec")).every((c) => c.version === "2026-12-01"));
    assert.ok(calls.some((c) => c.method === "PUT" && c.path.endsWith("/fs/write")));
    assert.ok(!calls.some((c) => c.path.endsWith("/fs/read")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard and static assets respond", async () => {
  const s = await startApp();
  try {
    const home = await fetch(s.base + "/");
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Paperlane/);
    for (const asset of ["/styles.css", "/app.js", "/favicon.svg"]) {
      assert.equal((await fetch(s.base + asset)).status, 200, asset);
    }
    assert.equal((await fetch(s.base + "/..%2fpackage.json")).status, 403);
    const health = await json(s.base, "/api/health");
    assert.deepEqual(health.body, { ok: true, mode: "sandbox" });
    const status = await json(s.base, "/api/status");
    assert.equal(status.body.mode, "sandbox");
    assert.equal(status.body.connector.credential_on_sprite, false);
  } finally {
    await s.close();
  }
});

test("sandbox gateway lists the sample folder and rejects unknown connections", async () => {
  const s = await startApp();
  try {
    const docs = await json(s.base, "/api/documents");
    assert.equal(docs.status, 200);
    assert.equal(docs.body.items.length, 7);
    const denied = await fetch(s.base + "/v1/gateway/box/conn_other/2.0/folders/0/items");
    assert.equal(denied.status, 403);
    const list = await (await fetch(s.base + "/v1/gateway/list")).json();
    assert.equal(list.connected[0].provider, "box");
  } finally {
    await s.close();
  }
});

test("review runs on the sprite, finds the planted problems and writes the report back", async () => {
  const s = await startApp();
  try {
    const run = await json(s.base, "/api/reviews", { method: "POST", body: JSON.stringify({ publish: true }) });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    const { summary, report } = run.body;
    assert.equal(summary.documents, 7);
    assert.equal(summary.invoices, 4);
    assert.equal(summary.contracts, 2);
    const codes = report.findings.map((f) => f.code);
    for (const code of ["duplicate_invoice_number", "total_mismatch", "due_before_issue", "overdue", "missing_signature", "end_before_effective", "unclassified"]) {
      assert.ok(codes.includes(code), "expected " + code + " in " + codes.join(","));
    }
    assert.equal(report.findings.filter((f) => f.code === "duplicate_invoice_number").length, 2);
    assert.equal(report.published.length, 2);
    assert.ok(report.published.every((p) => !p.error), JSON.stringify(report.published));
    assert.ok(report.box_calls.some((c) => c.path.startsWith("/upload/files/content")));

    const docs = await json(s.base, "/api/documents");
    const names = docs.body.items.map((i) => i.name);
    assert.ok(names.includes("paperlane-review-report.md"));
    assert.ok(names.includes("paperlane-review-report.json"));

    // second run updates the existing report instead of failing on a name conflict
    const again = await json(s.base, "/api/reviews", { method: "POST", body: JSON.stringify({ publish: true }) });
    assert.equal(again.status, 201);
    assert.ok(again.body.report.published.every((p) => !p.error));
    const docs2 = await json(s.base, "/api/documents");
    assert.equal(docs2.body.items.filter((i) => i.name === "paperlane-review-report.md").length, 1);
    const reportId = docs2.body.items.find((i) => i.name === "paperlane-review-report.md").id;
    const stored = await (await fetch(s.base + "/api/sandbox/files?id=" + reportId)).text();
    assert.match(stored, /# Paperlane review report/);

    const md = await fetch(s.base + "/api/reviews/" + run.body.id + ".md");
    assert.equal(md.status, 200);
    assert.match(await md.text(), /duplicate_invoice_number/);
    const list = await json(s.base, "/api/reviews");
    assert.equal(list.body.reviews.length, 2);
  } finally {
    await s.close();
  }
});

test("uploaded sandbox document is included in the next review", async () => {
  const s = await startApp();
  try {
    const added = await json(s.base, "/api/sandbox/upload", {
      method: "POST",
      body: JSON.stringify({
        name: "invoice-9001-maple.txt",
        content: "INVOICE\n\nVendor: Maple Supply\nInvoice Number: INV-9001\nIssue Date: 2026-12-01\nCurrency: USD\n\nSubtotal: 10.00\nTax: 1.00\nTotal: 11.00\n",
      }),
    });
    assert.equal(added.status, 201);
    const dup = await json(s.base, "/api/sandbox/upload", { method: "POST", body: JSON.stringify({ name: "invoice-9001-maple.txt", content: "x" }) });
    assert.equal(dup.status, 409);
    const run = await json(s.base, "/api/reviews", { method: "POST", body: JSON.stringify({ publish: false }) });
    assert.equal(run.body.summary.documents, 8);
    assert.ok(run.body.report.findings.some((f) => f.document === "invoice-9001-maple.txt" && f.code === "missing_field"));
    assert.equal(run.body.report.published.length, 0);
    const reset = await json(s.base, "/api/sandbox/reset", { method: "POST", body: "{}" });
    assert.equal(reset.status, 200);
    const docs = await json(s.base, "/api/documents");
    assert.equal(docs.body.items.length, 7);
  } finally {
    await s.close();
  }
});

test("sprite endpoints prepare and delete the sandbox sprite", async () => {
  const s = await startApp();
  try {
    const ensured = await json(s.base, "/api/sprites/ensure", { method: "POST", body: "{}" });
    assert.equal(ensured.status, 200);
    assert.equal(ensured.body.name, "paperlane-review");
    const list = await json(s.base, "/api/sprites");
    assert.equal(list.body.sprites.length, 1);
    const del = await json(s.base, "/api/sprites/current", { method: "DELETE" });
    assert.equal(del.body.deleted, true);
  } finally {
    await s.close();
  }
});

test("config picks live mode only when asked or when a token exists", () => {
  assert.equal(loadConfig({}).mode, "sandbox");
  assert.equal(loadConfig({ PAPERLANE_MODE: "sandbox", SPRITES_TOKEN: "x" }).mode, "sandbox");
  assert.equal(loadConfig({ SPRITES_TOKEN: "x" }).mode, "live");
  assert.equal(loadConfig({ PAPERLANE_MODE: "live" }).mode, "live");
});
