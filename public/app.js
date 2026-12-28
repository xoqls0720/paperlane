const $ = (id) => document.getElementById(id);
const state = { status: null, review: null, filter: "all", selected: null };

async function api(pathname, options = {}) {
  const res = await fetch(pathname, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const type = res.headers.get("content-type") || "";
  const body = type.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error((body && body.error) || "Request failed (" + res.status + ")");
  return body;
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const btn = $("theme-toggle");
  btn.textContent = theme === "dark" ? "Light" : "Dark";
  btn.setAttribute("aria-pressed", String(theme === "dark"));
}

function initTheme() {
  let theme = "light";
  try {
    theme = localStorage.getItem("paperlane-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  } catch {}
  applyTheme(theme);
  $("theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
    try { localStorage.setItem("paperlane-theme", next); } catch {}
  });
}

async function loadStatus() {
  const s = await api("/api/status");
  state.status = s;
  $("mode-pill").textContent = s.mode === "sandbox" ? "Sandbox mode · no keys needed" : "Live mode · Fly.io Sprites";
  $("sprite-name").textContent = s.sprite.name;
  $("sprite-state").textContent = s.sprite.error
    ? s.sprite.error
    : s.sprite.ready
      ? "Ready · " + (s.sprite.info?.status || "running")
      : s.sprite.known.length
        ? "Exists · not used in this session yet"
        : "Not prepared yet";
  $("conn-id").textContent = s.connector.connection_id || "Not configured";
  $("conn-state").textContent = s.connector.configured
    ? "Provider " + s.connector.provider + " via " + s.connector.gateway + ". The Box token stays in the connector, off the sprite."
    : "Set BOX_CONNECTION_ID to the Box connector in your Sprites organization.";
  $("upload-box").hidden = s.mode !== "sandbox";
  const activity = $("activity");
  activity.replaceChildren();
  if (!s.events.length) activity.append(el("li", { class: "muted", text: "No activity yet." }));
  for (const e of s.events) {
    const li = el("li");
    li.append(el("time", { text: new Date(e.at).toLocaleTimeString() }), document.createTextNode(e.message));
    activity.append(li);
  }
}

function kindOf(name) {
  if (name.startsWith("paperlane-review-report")) return "report";
  if (/invoice/i.test(name)) return "invoice";
  if (/contract|agreement/i.test(name)) return "contract";
  return "file";
}

async function loadDocuments() {
  const list = $("doc-list");
  try {
    const data = await api("/api/documents");
    $("folder-label").textContent = "Folder " + data.folder_id + " · " + data.items.length + " items";
    list.replaceChildren();
    if (!data.items.length) list.append(el("li", { class: "muted", text: "This folder is empty." }));
    for (const item of data.items) {
      const kind = item.type === "folder" ? "folder" : kindOf(item.name);
      const li = el("li", { class: kind === "report" ? "report" : "" });
      const label = state.status?.mode === "sandbox" && item.type === "file"
        ? el("button", { type: "button", text: item.name, title: "Show file contents" })
        : el("span", { text: item.name });
      if (label.tagName === "BUTTON") {
        label.addEventListener("click", () => previewFile(item));
      }
      li.append(label, el("span", { class: "tag", text: kind }));
      list.append(li);
    }
  } catch (err) {
    list.replaceChildren(el("li", { class: "muted", text: err.message }));
  }
}

async function previewFile(item) {
  try {
    const text = await api("/api/sandbox/files?id=" + encodeURIComponent(item.id));
    const box = $("extracted");
    const card = el("div", { class: "doc-card" });
    card.append(el("h4", { text: item.name }), el("pre", { text }));
    box.replaceChildren(card);
  } catch (err) {
    setRunStatus(err.message);
  }
}

function setRunStatus(text) {
  $("run-status").textContent = text;
}

function renderFindings() {
  const tbody = $("findings").querySelector("tbody");
  tbody.replaceChildren();
  const review = state.review;
  if (!review) {
    tbody.append(el("tr", {}, [el("td", { colspan: "4", class: "muted", text: "Findings appear here after a review." })]));
    return;
  }
  const rows = review.report.findings.filter((f) => state.filter === "all" || f.severity === state.filter);
  if (!rows.length) {
    tbody.append(el("tr", {}, [el("td", { colspan: "4", class: "muted", text: "No findings in this view." })]));
    return;
  }
  for (const f of rows) {
    const sev = el("td");
    sev.append(el("span", { class: "badge " + f.severity, text: f.severity }));
    const doc = el("td");
    const btn = el("button", { type: "button", class: "ghost small", text: f.document });
    btn.addEventListener("click", () => showDocument(f.document));
    doc.append(btn);
    tbody.append(el("tr", {}, [sev, doc, el("td", { text: f.code.replaceAll("_", " ") }), el("td", { text: f.message })]));
  }
}

function showDocument(name) {
  const review = state.review;
  if (!review) return;
  const docs = name ? review.report.documents.filter((d) => d.name === name) : review.report.documents;
  const box = $("extracted");
  box.replaceChildren();
  for (const d of docs) {
    const card = el("div", { class: "doc-card" });
    card.append(el("h4", { text: d.name + " · " + d.kind + " · " + d.findings.length + " finding" + (d.findings.length === 1 ? "" : "s") }));
    const dl = el("dl", { class: "kv" });
    for (const [k, v] of Object.entries(d.fields)) {
      if (k === "line_items") continue;
      dl.append(el("dt", { text: k.replaceAll("_", " ") }), el("dd", { text: v == null || v === "" ? "—" : String(v) }));
    }
    card.append(dl);
    if (d.fields.line_items && d.fields.line_items.length) {
      const table = el("table");
      const thead = el("thead", {}, [el("tr", {}, ["Description", "Qty", "Unit price", "Amount"].map((h) => el("th", { scope: "col", text: h })))]);
      const tbody = el("tbody");
      for (const it of d.fields.line_items) {
        tbody.append(el("tr", {}, [it.description, it.quantity, it.unit_price, it.amount].map((v) => el("td", { text: v == null ? "—" : String(v) }))));
      }
      table.append(thead, tbody);
      card.append(table);
    }
    box.append(card);
  }
  if (name) {
    const all = el("button", { type: "button", class: "ghost small", text: "Show all documents" });
    all.addEventListener("click", () => showDocument(null));
    box.append(all);
  }
}

function renderReview(review) {
  state.review = review;
  const s = review.summary;
  $("summary-cards").hidden = false;
  $("sum-docs").textContent = s.documents;
  $("sum-high").textContent = s.high;
  $("sum-medium").textContent = s.medium;
  $("sum-low").textContent = s.low;
  $("downloads").hidden = false;
  $("dl-md").href = "/api/reviews/" + review.id + ".md";
  $("dl-json").href = "/api/reviews/" + review.id + ".json";
  const published = review.published || [];
  const ok = published.filter((p) => !p.error);
  $("published").textContent = published.length
    ? ok.length === published.length
      ? "Report written to Box (" + ok.map((p) => p.name).join(", ") + ")."
      : "Report could not be written to Box: " + published.filter((p) => p.error).map((p) => p.error).join("; ")
    : "Report kept locally.";
  $("last-summary").textContent = s.high + " high · " + s.medium + " medium · " + s.low + " low";
  $("last-meta").textContent = review.id + " · " + s.documents + " documents · " + review.duration_ms + " ms · sprite " + review.sprite.name;
  renderFindings();
  showDocument(null);
}

async function runReview() {
  const btn = $("btn-run");
  btn.disabled = true;
  setRunStatus("Running the review on the sprite…");
  try {
    const review = await api("/api/reviews", { method: "POST", body: JSON.stringify({ publish: $("publish").checked }) });
    renderReview(review);
    setRunStatus("Review " + review.id + " finished in " + review.duration_ms + " ms.");
    await Promise.all([loadStatus(), loadDocuments()]);
  } catch (err) {
    setRunStatus("Review failed: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

function bind() {
  $("btn-run").addEventListener("click", runReview);
  $("btn-refresh").addEventListener("click", loadDocuments);
  $("btn-sprite").addEventListener("click", async () => {
    try {
      const info = await api("/api/sprites/ensure", { method: "POST", body: "{}" });
      setRunStatus("Sprite " + info.name + (info.created ? " created." : " is ready."));
    } catch (err) {
      setRunStatus(err.message);
    }
    await loadStatus();
  });
  $("btn-sprite-delete").addEventListener("click", async () => {
    try {
      const info = await api("/api/sprites/current", { method: "DELETE" });
      setRunStatus("Sprite " + info.name + " deleted.");
    } catch (err) {
      setRunStatus(err.message);
    }
    await loadStatus();
  });
  $("btn-reset").addEventListener("click", async () => {
    await api("/api/sandbox/reset", { method: "POST", body: "{}" });
    state.review = null;
    renderFindings();
    $("extracted").replaceChildren(el("p", { class: "muted", text: "Select a document after a review to inspect its fields." }));
    $("summary-cards").hidden = true;
    $("downloads").hidden = true;
    setRunStatus("Sandbox folder reset.");
    await Promise.all([loadStatus(), loadDocuments()]);
  });
  $("upload-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      await api("/api/sandbox/upload", {
        method: "POST",
        body: JSON.stringify({ name: $("upload-name").value, content: $("upload-content").value }),
      });
      $("upload-form").reset();
      setRunStatus("Document added. Run a review to include it.");
      await loadDocuments();
    } catch (err) {
      setRunStatus(err.message);
    }
  });
  for (const chip of document.querySelectorAll(".chip")) {
    chip.addEventListener("click", () => {
      state.filter = chip.dataset.sev;
      for (const c of document.querySelectorAll(".chip")) c.classList.toggle("active", c === chip);
      renderFindings();
    });
  }
}

initTheme();
bind();
loadStatus().then(loadDocuments).catch((err) => setRunStatus(err.message));
