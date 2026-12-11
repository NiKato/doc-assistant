// Document assistant UI. Plain browser JavaScript, no build step, no dependencies.
// All text from answers and documents is inserted with textContent, never as HTML.
"use strict";

const KEY_STORE = "docassist.key";
const MAX_BATCH_BYTES = 15 * 1024 * 1024; // stays under the server's default 20 MB body limit after base64

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.append(c);
  return node;
};

let key = sessionStorage.getItem(KEY_STORE) || localStorage.getItem(KEY_STORE);

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { authorization: `Bearer ${key}`, ...(init.headers || {}) },
  });
  if (res.status === 401) {
    signOut("Your access key was not accepted. Please sign in again.");
    throw new Error("unauthorized");
  }
  return res;
}

// ------------------------------------------------------------ sign-in

async function connect() {
  const res = await api("/health");
  const body = await res.json();
  const ok = body.status === "ok";
  $("status").textContent = ok ? "Ready" : "Some parts are unavailable; answers may fail";
  $("status").className = `status ${ok ? "ok" : "warn"}`;
  const loc = body.dataLocation;
  if (loc) {
    $("where").textContent =
      loc.mode === "cloud"
        ? `Cloud models: questions and passages are sent to ${loc.processors.join(" and ")}`
        : `Self-hosted: documents and questions stay on your servers (${loc.processors.join(", ")})`;
    $("where").className = `where-badge ${loc.mode}`;
    $("where").hidden = false;
  }
  const kinds = body.extractionKinds || ["policy"];
  $("kind").replaceChildren(...kinds.map((k) => el("option", { value: k }, k)));
  $("signin").hidden = true;
  $("app").hidden = false;
  $("signout").hidden = false;
  $("question").focus();
}

function signOut(message = "") {
  key = null;
  sessionStorage.removeItem(KEY_STORE);
  localStorage.removeItem(KEY_STORE);
  $("app").hidden = true;
  $("signout").hidden = true;
  $("signin").hidden = false;
  $("status").textContent = "Not connected";
  $("status").className = "status";
  $("signin-error").textContent = message;
  $("key").value = "";
  $("key").focus();
}

$("signin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  key = $("key").value.trim();
  $("signin-error").textContent = "";
  try {
    await connect();
    ($("remember").checked ? localStorage : sessionStorage).setItem(KEY_STORE, key);
  } catch (err) {
    if (err.message !== "unauthorized") $("signin-error").textContent = "Could not reach the server.";
  }
});
$("signout").addEventListener("click", () => signOut());

// ------------------------------------------------------------ tabs

for (const tab of document.querySelectorAll("[role=tab]")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll("[role=tab]")) {
      const selected = t === tab;
      t.setAttribute("aria-selected", String(selected));
      $(t.getAttribute("aria-controls")).hidden = !selected;
      if (selected && t.id === "tab-docs") loadDocuments();
    }
  });
}

/** Shows elapsed seconds while waiting: local models can take a minute. */
function waiting(target, label) {
  const start = Date.now();
  const tick = () => (target.textContent = `${label}… ${Math.round((Date.now() - start) / 1000)} s`);
  tick();
  const timer = setInterval(tick, 1000);
  return () => {
    clearInterval(timer);
    target.textContent = "";
  };
}

function errorBox(message) {
  return el("div", { class: "result error-box" }, el("strong", {}, "Something went wrong. "), message);
}

const ERROR_TEXT = {
  BUSY: "The assistant is busy with other requests. Please try again in a moment.",
  LLM_UNAVAILABLE: "The AI model is not running. Please tell your administrator.",
  INDEX_MISSING: "No documents have been loaded yet. Please tell your administrator.",
  INPUT: null, // use the server's message
};

function describeError(body) {
  return ERROR_TEXT[body.code] || body.message || "Unexpected error.";
}

// ------------------------------------------------------------ ask

$("ask-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = $("question").value.trim();
  if (!question) return;
  $("ask-btn").disabled = true;
  $("answer").replaceChildren();
  const done = waiting($("ask-wait"), "Searching the documents");
  try {
    const res = await api("/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
    });
    const body = await res.json();
    $("answer").replaceChildren(renderAnswer(body));
  } catch (err) {
    if (err.message !== "unauthorized") $("answer").replaceChildren(errorBox("Could not reach the server."));
  } finally {
    done();
    $("ask-btn").disabled = false;
  }
});

$("question").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("ask-form").requestSubmit();
});

function renderAnswer(r) {
  if (r.status === "answered") {
    return el(
      "div",
      { class: "result answered" },
      el("p", { class: "label" }, "Answer"),
      el("p", { class: "answer-text" }, r.answer),
      el("p", { class: "label" }, r.citations.length === 1 ? "Source" : "Sources"),
      el(
        "ul",
        { class: "sources" },
        ...r.citations.map((c) =>
          el(
            "li",
            {},
            el("span", { class: "where" }, c.source + (c.section ? ` · ${c.section}` : "")),
            el("blockquote", {}, `“${c.quote}”`),
          ),
        ),
      ),
      r.citationIssues && r.citationIssues.length
        ? el(
            "div",
            { class: "unverified" },
            el("p", { class: "label" }, "Not found in the documents"),
            el("p", { class: "small" }, "The assistant cited these words, but they don’t appear in the documents. Treat the part of the answer they support as unverified."),
            el("ul", {}, ...r.citationIssues.map((i) => el("li", {}, `“${i.quote}”`))),
          )
        : null,
      howChecked(r),
    );
  }
  if (r.status === "insufficient_context") {
    return el(
      "div",
      { class: "result declined" },
      el("p", { class: "label" }, "Not in the documents"),
      el("p", {}, "The documents don’t answer this, so the assistant won’t guess."),
      r.decidedBy === "retrieval" ? null : el("p", { class: "muted small" }, r.reason),
      el("p", { class: "muted small" }, "If you think this should be covered, ask the team that owns the policy."),
      howChecked(r),
    );
  }
  if (r.status === "needs_clarification") {
    return el(
      "div",
      { class: "result clarify" },
      el("p", { class: "label" }, "Which one do you mean?"),
      el("p", {}, r.clarifyingQuestion),
      el(
        "button",
        {
          type: "button",
          class: "secondary",
          onclick: () => {
            const q = $("question");
            q.value = `${q.value.trim()} `;
            q.focus();
            q.setSelectionRange(q.value.length, q.value.length);
          },
        },
        "Add detail to my question",
      ),
    );
  }
  return errorBox(describeError(r));
}

// ------------------------------------------------------------ extract

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] || "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

$("extract-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = [...$("files").files];
  if (!files.length) return;
  const total = files.reduce((s, f) => s + f.size, 0);
  if (total > MAX_BATCH_BYTES) {
    $("records").replaceChildren(errorBox(`These files add up to ${(total / 1048576).toFixed(1)} MB; send at most 15 MB at a time.`));
    return;
  }
  $("extract-btn").disabled = true;
  $("records").replaceChildren();
  const done = waiting($("extract-wait"), `Reading ${files.length} document${files.length > 1 ? "s" : ""}`);
  try {
    const payload = {
      kind: $("kind").value,
      files: await Promise.all(files.map(async (f) => ({ filename: f.name, base64: await toBase64(f) }))),
    };
    // csv=1: the server also returns the CSV export, so downloading it doesn't run the extraction again.
    const res = await api("/extract/batch?format=json&csv=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    if (!res.ok) {
      $("records").replaceChildren(errorBox(describeError(body)));
      return;
    }
    $("records").replaceChildren(renderBatch(body));
  } catch (err) {
    if (err.message !== "unauthorized") $("records").replaceChildren(errorBox("Could not reach the server."));
  } finally {
    done();
    $("extract-btn").disabled = false;
  }
});

function renderBatch(body) {
  const { ok, invalid, error } = body.counts;
  const summary = [ok && `${ok} extracted`, invalid && `${invalid} need review`, error && `${error} failed`].filter(Boolean).join(", ");
  return el(
    "div",
    {},
    el(
      "div",
      { class: "row" },
      el("p", { class: "label" }, summary),
      el("button", { type: "button", class: "secondary", onclick: () => download(body, "json") }, "Download JSON"),
      el("button", { type: "button", class: "secondary", onclick: () => download(body, "csv") }, "Download CSV"),
    ),
    ...body.items.map(renderRecord),
  );
}

const DECIDED = {
  retrieval: "No passage was relevant enough, so the question never went to the AI.",
  model: "Relevant passages were found, but the AI reported that they don’t answer the question.",
  verification: "The AI drafted an answer, but none of its quotes matched the documents, so it was withheld.",
};

/** The checks behind a result, collapsed by default: which passages were searched and how each gate decided. */
function howChecked(r) {
  if (!r.retrieved || !r.retrieved.length) return null;
  const steps = [];
  if (r.status === "answered") {
    steps.push(`${r.citations.length} quote${r.citations.length === 1 ? "" : "s"} matched word for word in the cited passage${r.citations.length === 1 ? "" : "s"}.`);
    if (r.citationIssues.length) steps.push(`${r.citationIssues.length} quote${r.citationIssues.length === 1 ? "" : "s"} rejected (shown above).`);
  } else if (r.decidedBy) {
    steps.push(DECIDED[r.decidedBy]);
  }
  const cut = typeof r.cutoff === "number" ? r.cutoff : null;
  return el(
    "details",
    { class: "checked" },
    el("summary", {}, "How this was checked"),
    ...steps.map((s) => el("p", { class: "small" }, s)),
    el("p", { class: "small muted" }, `Passages searched, most relevant first${cut !== null ? ` (relevance needed: ${cut.toFixed(2)})` : ""}:`),
    el(
      "ol",
      { class: "searched" },
      ...r.retrieved.map((h) =>
        el(
          "li",
          { class: cut !== null && h.score < cut ? "below" : "" },
          el("span", { class: "score" }, h.score.toFixed(2)),
          ` ${h.source || h.chunkId}${h.section ? ` · ${h.section}` : ""}`,
        ),
      ),
    ),
  );
}

async function loadDocuments() {
  $("doclist").replaceChildren(el("p", { class: "muted small" }, "Loading…"));
  try {
    const res = await api("/documents");
    const body = await res.json();
    if (!res.ok) return $("doclist").replaceChildren(errorBox(describeError(body)));
    if (!body.files) {
      return $("doclist").replaceChildren(el("p", {}, `${body.chunks} passages indexed. Ask your administrator to run a sync to list documents.`));
    }
    const removed = body.files.reduce((n, f) => n + f.removedPassages.length, 0);
    $("doclist").replaceChildren(
      el("p", { class: "small muted" }, `${body.files.length} documents, ${body.chunks} passages · index built ${new Date(body.indexVersion).toLocaleString()}`),
      removed
        ? el("p", { class: "small" }, `${removed} passage${removed === 1 ? " was" : "s were"} removed because ${removed === 1 ? "it" : "they"} looked like instructions to the AI rather than content.`)
        : null,
      el(
        "table",
        { class: "docs" },
        el("thead", {}, el("tr", {}, el("th", {}, "Document"), el("th", {}, "Passages"), el("th", {}, "Notes"))),
        el(
          "tbody",
          {},
          ...body.files.map((f) =>
            el(
              "tr",
              {},
              el("td", {}, el("div", {}, f.title), el("div", { class: "small muted" }, f.source)),
              el("td", {}, String(f.chunks)),
              el("td", { class: "small" }, f.removedPassages.length ? `${f.removedPassages.length} hidden instruction${f.removedPassages.length === 1 ? "" : "s"} removed` : ""),
            ),
          ),
        ),
      ),
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("doclist").replaceChildren(errorBox("Could not reach the server."));
  }
}

function renderRecord({ file, result }) {
  const cls = result.status === "ok" ? "answered" : result.status === "invalid" ? "clarify" : "error-box";
  const state =
    result.status === "ok"
      ? result.attempts > 1
        ? `extracted · passed checks after ${result.attempts} attempts`
        : "extracted · passed checks"
      : result.status === "invalid"
        ? `needs review · failed checks after ${result.attempts} attempts`
        : "failed";
  const title = el("p", { class: "label" }, `${file} · ${state}`);
  if (result.status === "error") return el("div", { class: `result ${cls}` }, title, el("p", {}, describeError(result)));
  return el(
    "div",
    { class: `result ${cls}` },
    title,
    result.status === "invalid"
      ? el("ul", { class: "issues" }, ...result.issues.map((i) => el("li", {}, i)))
      : null,
    renderFields(result.data),
  );
}

function renderFields(data) {
  const rows = [];
  for (const [k, v] of Object.entries(data)) {
    let value;
    if (Array.isArray(v) && v.length && typeof v[0] === "object") {
      value = el(
        "ol",
        {},
        ...v.map((item) =>
          el(
            "li",
            {},
            ...Object.entries(item).map(([ik, iv]) =>
              el("div", { class: ik === "evidence" ? "evidence" : "" }, ik === "evidence" ? `“${iv}”` : `${label(ik)}: ${iv ?? "—"}`),
            ),
          ),
        ),
      );
    } else if (Array.isArray(v)) value = v.join(", ") || "—";
    else value = v === null || v === "" ? "—" : String(v);
    rows.push(el("dt", {}, label(k)), el("dd", {}, value));
  }
  return el("dl", { class: "fields" }, ...rows);
}

const label = (k) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Downloads the results already shown; no second extraction. */
function download(body, format) {
  const blob =
    format === "json"
      ? new Blob([JSON.stringify(body.items, null, 2)], { type: "application/json" })
      : new Blob([body.csv], { type: "text/csv" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `records.${format}` });
  document.body.append(a);
  a.click();
  a.remove();
}

// ------------------------------------------------------------ start

if (key) connect().catch(() => signOut());
else signOut();
