// Document assistant UI. Plain browser JavaScript, no build step, no dependencies.
// All text from answers and documents is inserted with textContent, never as HTML.
"use strict";

const KEY_STORE = "docassist.key";
const MAX_BATCH_BYTES = 15 * 1024 * 1024; // stays under the server's default 20 MB body limit after base64

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.append(c);
  return node;
};

/** replaceChildren without the "null" text node a skipped optional part would otherwise leave. */
const fill = (node, ...children) => node.replaceChildren(...children.filter((c) => c !== null && c !== undefined));

let key = sessionStorage.getItem(KEY_STORE) || localStorage.getItem(KEY_STORE);
let isAdmin = false;
let kinds = [];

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
  isAdmin = body.role === "admin";
  for (const n of document.querySelectorAll(".admin-only")) n.hidden = !isAdmin;
  await loadKinds(body.extractionKinds || ["policy"]);
  const today = new Date().toISOString().slice(0, 10);
  $("audit-since").value = today;
  $("audit-until").value = today;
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
      if (selected && t.id === "tab-audit") loadAudit();
      if (selected && t.id === "tab-evals") loadEvals();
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
  READ_ONLY: null,
  NOT_FOUND: null,
  CONFLICT: null,
};

function describeError(body) {
  return ERROR_TEXT[body.code] || body.message || "Unexpected error.";
}

// ------------------------------------------------------------ ask

$("ask-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const question = $("question").value.trim();
  if (question) ask(question);
});

/** Ask, showing what is known so far: place in the queue, then the passages found, then the checked answer. */
async function ask(question, fresh = false) {
  $("ask-btn").disabled = true;
  $("answer").replaceChildren();
  $("found").replaceChildren();
  let done = waiting($("ask-wait"), "Searching the documents");
  const stage = (label) => {
    done();
    done = waiting($("ask-wait"), label);
  };
  try {
    const res = await api("/ask", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson, application/json" },
      body: JSON.stringify({ question, fresh }),
    });
    let result;
    if ((res.headers.get("content-type") || "").includes("ndjson")) {
      for await (const e of events(res)) {
        if (e.event === "queued") stage(e.ahead === 1 ? "Waiting for 1 earlier request" : `Waiting for ${e.ahead} earlier requests`);
        if (e.event === "passages") {
          stage("Writing and checking the answer");
          $("found").replaceChildren(renderFound(e.passages));
        }
        if (e.event === "result") result = e.result;
      }
      if (!result) throw new Error("connection closed early");
    } else {
      result = await res.json();
    }
    $("answer").replaceChildren(renderAnswer(result), ...(result.reused ? [reusedNote(result.reused, question)] : []));
  } catch (err) {
    if (err.message !== "unauthorized") $("answer").replaceChildren(errorBox("The connection to the server was lost. Please ask again."));
  } finally {
    done();
    $("found").replaceChildren();
    $("ask-btn").disabled = false;
  }
}

/** One parsed JSON object per line of a streamed response. */
async function* events(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    rest += decoder.decode(value, { stream: !done });
    const lines = rest.split("\n");
    rest = lines.pop();
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
    if (done) return;
  }
}

/** The passages found, best first, while the model is still working. Not an answer yet, and labelled so. */
function renderFound(passages) {
  return el(
    "div",
    { class: "result found" },
    el("p", { class: "label" }, "Found in your documents"),
    el("p", { class: "small muted" }, "The closest passages, while the answer is being written and checked. They may or may not contain the answer."),
    ...passages.map((p, i) =>
      el(
        "details",
        i === 0 ? { open: "" } : {},
        el("summary", { class: "where" }, p.source + (p.section ? ` · ${p.section}` : "")),
        el("blockquote", { class: "passage" }, p.text),
      ),
    ),
  );
}

function reusedNote(reused, question) {
  const at = new Date(reused.answeredAt);
  const when = at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return el(
    "div",
    { class: "row reused" },
    el("span", { class: "small muted" }, `Same question, answered at ${when}. The documents haven’t changed since.`),
    el("button", { type: "button", class: "secondary", onclick: () => ask(question, true) }, "Ask again"),
  );
}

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
      r.unsupportedClaims && r.unsupportedClaims.length
        ? el(
            "div",
            { class: "unverified" },
            el("p", { class: "label" }, "Check before relying on this"),
            el("p", { class: "small" }, "These parts of the answer say something the quoted sentences don’t contain. They may still be right, but nothing shown here backs them."),
            el(
              "ul",
              {},
              ...r.unsupportedClaims.map((u) =>
                el("li", {}, u.reason === "number" ? `“${u.detail}” is not in the quotes: ` : "A “not” claim the quotes don’t make: ", el("span", { class: "muted" }, u.sentence)),
              ),
            ),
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

async function loadKinds(fallback) {
  try {
    const res = await api("/extract/kinds");
    kinds = res.ok ? (await res.json()).kinds : fallback.map((k) => ({ kind: k, description: "", fields: null }));
  } catch {
    kinds = fallback.map((k) => ({ kind: k, description: "", fields: null }));
  }
  $("kind").replaceChildren(...kinds.map((k) => el("option", { value: k.kind }, k.kind === "custom" ? "custom (your own fields)" : k.kind)));
  showKindHelp();
}

function showKindHelp() {
  const k = kinds.find((x) => x.kind === $("kind").value);
  $("custom-box").hidden = $("kind").value !== "custom";
  $("kind-help").textContent = k
    ? `${k.description}${k.fields ? ` Fields: ${k.fields.map((f) => f.name + (f.required ? "*" : "")).join(", ")} (* required).` : ""}`
    : "";
}
$("kind").addEventListener("change", showKindHelp);

const FIELD_LINE = /^\s*([a-z][a-z0-9_]*)\s*:\s*(string|number|date|email|boolean|list)\s*(,\s*required)?\s*(?:(?:—|-)\s*(.*))?$/i;

/** "name: type, required — description" lines → field definitions, or an error message. */
function parseCustomFields(text) {
  const fields = [];
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const [i, line] of lines.entries()) {
    const m = FIELD_LINE.exec(line);
    if (!m) return { error: `Line ${i + 1} isn’t in the form “name: type”: ${line}` };
    fields.push({ name: m[1].toLowerCase(), type: m[2].toLowerCase(), required: !!m[3], description: (m[4] || "").trim() });
  }
  if (!fields.length) return { error: "Add at least one field." };
  return { fields };
}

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
  let custom;
  if ($("kind").value === "custom") {
    custom = parseCustomFields($("custom-fields").value);
    if (custom.error) {
      $("records").replaceChildren(errorBox(custom.error));
      return;
    }
  }
  $("extract-btn").disabled = true;
  $("records").replaceChildren();
  const done = waiting($("extract-wait"), `Reading ${files.length} document${files.length > 1 ? "s" : ""}`);
  try {
    const payload = {
      kind: $("kind").value,
      ...(custom ? { fields: custom.fields } : {}),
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
  const { ok, incomplete = 0, invalid, error } = body.counts;
  const summary = [ok && `${ok} extracted`, incomplete && `${incomplete} incomplete`, invalid && `${invalid} need review`, error && `${error} failed`]
    .filter(Boolean)
    .join(", ");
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
    const claims = r.unsupportedClaims || [];
    steps.push(
      claims.length
        ? `${claims.length} part${claims.length === 1 ? "" : "s"} of the answer not backed by the quotes (shown above).`
        : "Every number and every “not” in the answer also appears in the quotes.",
    );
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
    const archived = body.archived || [];
    fill(
      $("doclist"),
      el("p", { class: "small muted" }, `${body.files.length} documents, ${body.chunks} passages · index built ${new Date(body.indexVersion).toLocaleString()}`),
      removed
        ? el("p", { class: "small" }, `${removed} passage${removed === 1 ? " was" : "s were"} removed because ${removed === 1 ? "it" : "they"} looked like instructions to the AI rather than content.`)
        : null,
      el(
        "table",
        { class: "docs" },
        el(
          "thead",
          {},
          el("tr", {}, el("th", {}, "Document"), el("th", {}, "Version"), el("th", {}, "Passages"), el("th", {}, "Notes"), isAdmin ? el("th", {}, "") : null),
        ),
        el(
          "tbody",
          {},
          ...body.files.map((f) =>
            el(
              "tr",
              {},
              el("td", {}, el("div", {}, f.title), el("div", { class: "small muted" }, f.source)),
              el("td", { class: "small" }, f.version ? `v${f.version}` : "—", el("div", { class: "muted" }, new Date(f.indexedAt).toLocaleDateString())),
              el("td", {}, String(f.chunks)),
              el("td", { class: "small" }, f.removedPassages.length ? `${f.removedPassages.length} hidden instruction${f.removedPassages.length === 1 ? "" : "s"} removed` : ""),
              isAdmin
                ? el(
                    "td",
                    { class: "actions" },
                    el("button", { type: "button", class: "secondary", onclick: () => docAction("archive", f.source) }, "Archive"),
                    el("button", { type: "button", class: "secondary danger", onclick: () => docAction("delete", f.source) }, "Delete"),
                  )
                : null,
            ),
          ),
        ),
      ),
      archived.length
        ? el(
            "div",
            {},
            el("p", { class: "label" }, "Archived (not used for answers)"),
            el(
              "table",
              { class: "docs" },
              el(
                "tbody",
                {},
                ...archived.map((a) =>
                  el(
                    "tr",
                    {},
                    el("td", {}, el("div", {}, a.title || a.source), el("div", { class: "small muted" }, a.source)),
                    el("td", { class: "small" }, a.version ? `v${a.version}` : "—"),
                    el("td", { class: "small muted" }, `archived ${new Date(a.archivedAt).toLocaleDateString()}`),
                    isAdmin
                      ? el(
                          "td",
                          { class: "actions" },
                          el("button", { type: "button", class: "secondary", onclick: () => docAction("restore", a.source) }, "Restore"),
                          el("button", { type: "button", class: "secondary danger", onclick: () => docAction("delete", a.source) }, "Delete"),
                        )
                      : null,
                  ),
                ),
              ),
            ),
          )
        : null,
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("doclist").replaceChildren(errorBox("Could not reach the server."));
  }
}

async function docAction(action, source) {
  if (action === "delete" && !confirm(`Delete ${source} for good? This removes the file and can’t be undone from here.`)) return;
  if (action === "archive" && !confirm(`Archive ${source}? Answers stop using it; the file is kept and can be restored.`)) return;
  $("upload-result").replaceChildren(el("p", { class: "muted small" }, "Updating the index…"));
  try {
    const res =
      action === "delete"
        ? await api(`/admin/documents?source=${encodeURIComponent(source)}`, { method: "DELETE" })
        : await api(`/admin/documents/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source }) });
    const body = await res.json();
    $("upload-result").replaceChildren(
      res.ok ? el("p", { class: "small" }, `${source}: ${action === "delete" ? "deleted" : action === "archive" ? "archived" : "restored"}.`) : errorBox(describeError(body)),
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("upload-result").replaceChildren(errorBox("Could not reach the server."));
  }
  loadDocuments();
}

$("upload-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const files = [...$("upload-files").files];
  if (!files.length) return;
  const folder = $("upload-folder").value.trim().replace(/^\/+|\/+$/g, "");
  $("upload-btn").disabled = true;
  const lines = [];
  const done = waiting($("upload-wait"), "Uploading and indexing");
  try {
    for (const f of files) {
      const name = folder ? `${folder}/${f.name}` : f.name;
      const res = await api(`/admin/documents?filename=${encodeURIComponent(name)}`, { method: "POST", body: f });
      const body = await res.json();
      if (!res.ok) lines.push(el("li", { class: "problem" }, `${name}: ${describeError(body)}`));
      else if (!body.indexed) lines.push(el("li", { class: "problem" }, `${body.source}: saved, but could not be read (${body.failure}). It is not used for answers.`));
      else lines.push(el("li", {}, `${body.source}: ${body.replaced ? "replaced (new version)" : "added"}`));
    }
  } catch (err) {
    if (err.message !== "unauthorized") lines.push(el("li", { class: "problem" }, "Could not reach the server."));
  } finally {
    done();
    $("upload-btn").disabled = false;
  }
  $("upload-result").replaceChildren(el("ul", { class: "small" }, ...lines));
  $("upload-files").value = "";
  loadDocuments();
});

// ------------------------------------------------------------ audit (admin)

const AUDIT_STATUS = {
  answered: "answered",
  insufficient_context: "not in the documents",
  needs_clarification: "asked which one",
  error: "error",
  ok: "ok",
  incomplete: "incomplete",
  invalid: "needs review",
};

$("audit-form").addEventListener("submit", (e) => {
  e.preventDefault();
  loadAudit();
});

async function loadAudit() {
  const q = new URLSearchParams({ since: $("audit-since").value, until: $("audit-until").value, limit: "200" });
  if ($("audit-type").value) q.set("type", $("audit-type").value);
  if ($("audit-status").value) q.set("status", $("audit-status").value);
  $("auditlist").replaceChildren(el("p", { class: "muted small" }, "Loading…"));
  try {
    const res = await api(`/admin/audit?${q}`);
    const body = await res.json();
    if (!res.ok) return $("auditlist").replaceChildren(errorBox(describeError(body)));
    if (body.mode === "off") return $("auditlist").replaceChildren(el("p", {}, "The audit log is turned off on this server (AUDIT_LOG_CONTENT=off)."));
    if (!body.records.length) return $("auditlist").replaceChildren(el("p", { class: "muted" }, "No entries for these filters."));
    $("auditlist").replaceChildren(
      el("p", { class: "small muted" }, `${body.count} entries, newest first${body.mode === "hashed" ? " · text is stored as hashes on this server" : ""}`),
      el("ol", { class: "audit" }, ...body.records.map(renderAuditRecord)),
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("auditlist").replaceChildren(errorBox("Could not reach the server."));
  }
}

function renderAuditRecord(r) {
  const when = new Date(r.at).toLocaleString();
  let what;
  let detail = [];
  if (r.type === "qa") {
    what = `Question · ${AUDIT_STATUS[r.status] || r.status}${r.decidedBy ? ` (${r.decidedBy})` : ""}`;
    detail = [
      el("p", {}, el("strong", {}, "Q: "), r.question),
      r.answer ? el("p", {}, el("strong", {}, "A: "), r.answer) : null,
      ...r.citations.map((c) => el("p", { class: "small" }, `↳ ${c.source}${c.section ? ` · ${c.section}` : ""}: “${c.quote}”`)),
      ...r.rejectedCitations.map((c) => el("p", { class: "small problem" }, `✗ not in the documents (${c.problem}): “${c.quote}”`)),
      ...(r.unsupportedClaims || []).map((u) => el("p", { class: "small problem" }, `⚑ not backed by the quotes (${u.reason} “${u.detail}”): ${u.sentence}`)),
      r.clarifyingQuestion ? el("p", { class: "small" }, `Asked back: ${r.clarifyingQuestion}`) : null,
      r.declineReason ? el("p", { class: "small" }, `Declined: ${r.declineReason}`) : null,
    ];
  } else if (r.type === "extract") {
    what = `Extraction (${r.kind}) · ${AUDIT_STATUS[r.status] || r.status}`;
    detail = [
      el("p", { class: "small" }, r.file ? `${r.file.name} · ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}` : `text input · ${r.attempts} attempts`),
      ...r.issues.map((i) => el("p", { class: "small problem" }, i)),
    ];
  } else {
    what = `Document ${r.action} · ${r.source}${r.status === "error" ? " · failed" : ""}`;
  }
  if (r.error) detail.push(el("p", { class: "small problem" }, `${r.error.code}: ${r.error.message}`));
  return el(
    "li",
    {},
    el("details", {}, el("summary", {}, el("span", { class: "muted small" }, `${when} · ${r.userId} · `), what), ...detail, el("p", { class: "small muted" }, `trace ${r.traceId} · ${r.latencyMs} ms${r.reusedFrom ? ` · repeats the answer of trace ${r.reusedFrom}` : ""}`)),
  );
}

// ------------------------------------------------------------ quality checks (admin)

let evalPoll = null;

async function loadEvals() {
  try {
    const res = await api("/admin/evals");
    const body = await res.json();
    if (!res.ok) return $("evallist").replaceChildren(errorBox(describeError(body)));
    if (!body.datasets.length) {
      return $("evallist").replaceChildren(el("p", {}, "No test set found. Put a dataset.jsonl in the evals folder (see evals/clients/README.md)."));
    }
    const running = body.runs.find((r) => r.status === "running");
    $("evallist").replaceChildren(
      ...body.datasets.map((d) =>
        el(
          "div",
          { class: "result" },
          el("p", { class: "label" }, `${d.id} · ${d.cases} cases`),
          el(
            "div",
            { class: "row" },
            el("button", { type: "button", disabled: running ? "" : null, onclick: () => startEval(d.id, "retrieval-only") }, "Check search (fast)"),
            el("button", { type: "button", class: "secondary", disabled: running ? "" : null, onclick: () => startEval(d.id, "full") }, "Full check (slow)"),
          ),
          renderHistory(body.history[d.id] || []),
        ),
      ),
    );
    if (running) watchEval(running.id);
  } catch (err) {
    if (err.message !== "unauthorized") $("evallist").replaceChildren(errorBox("Could not reach the server."));
  }
}

/** Results files are named by UTC start time (2026-12-11T18-08-05-123Z-…): show it in local time. */
function runTime(file) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(file);
  return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`).toLocaleString() : file;
}

const pct = (v) => (typeof v === "number" ? `${Math.round(v * 1000) / 10}%` : "—");

function renderHistory(list) {
  if (!list.length) return el("p", { class: "small muted" }, "No runs yet.");
  return el(
    "table",
    { class: "docs" },
    el("thead", {}, el("tr", {}, el("th", {}, "Run"), el("th", {}, "Mode"), el("th", {}, "Cases"), el("th", {}, "Passed"), el("th", {}, "Regressions"))),
    el(
      "tbody",
      {},
      ...list.map((h) =>
        el(
          "tr",
          {},
          el("td", { class: "small" }, runTime(h.file)),
          el("td", { class: "small" }, h.summary ? h.summary.mode : "—"),
          el("td", {}, h.summary ? String(h.summary.cases) : "—"),
          el("td", {}, h.summary ? pct(h.summary.passRate) : "—"),
          el("td", {}, h.regressions === null ? "no baseline" : String(h.regressions)),
        ),
      ),
    ),
  );
}

async function startEval(dataset, mode) {
  if (mode === "full" && !confirm("The full check asks the model every question. It can take a long time and slows answers for everyone. Start it?")) return;
  const res = await api("/admin/evals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset, mode }) });
  const body = await res.json();
  if (!res.ok) return $("evalrun").replaceChildren(errorBox(describeError(body)));
  loadEvals();
}

function watchEval(id) {
  clearTimeout(evalPoll);
  const tick = async () => {
    if ($("evals").hidden) return; // stop polling when the tab is closed; reopening it resumes
    try {
      const job = await (await api(`/admin/evals/${encodeURIComponent(id)}`)).json();
      $("evalrun").replaceChildren(renderJob(job));
      if (job.status === "running") evalPoll = setTimeout(tick, 3000);
      else loadEvals();
    } catch {
      // keep the last view
    }
  };
  tick();
}

function renderJob(job) {
  const s = job.summary;
  const broken = job.comparison && Array.isArray(job.comparison.broken) ? job.comparison.broken : null;
  const state =
    job.status === "running"
      ? `running since ${new Date(job.startedAt).toLocaleTimeString()}`
      : job.status === "passed"
        ? "finished"
        : `stopped (exit code ${job.exitCode})`;
  return el(
    "div",
    { class: `result ${job.status === "failed" ? "error-box" : "answered"}` },
    el("p", { class: "label" }, `${job.dataset} · ${job.mode} · ${state}`),
    s ? el("p", {}, `${s.cases} cases · passed ${pct(s.passRate)}`) : null,
    broken ? el("p", { class: broken.length ? "problem" : "small" }, broken.length ? `Passed in the baseline, fail now: ${broken.join(", ")}` : "No case that passed in the baseline fails now.") : null,
    el("pre", { class: "output" }, (job.output || []).slice(-40).join("\n")),
  );
}

function renderRecord({ file, result }) {
  const cls = result.status === "ok" ? "answered" : result.status === "error" ? "error-box" : "clarify";
  const after = result.attempts > 1 ? ` after ${result.attempts} attempts` : "";
  const state =
    result.status === "ok"
      ? `extracted · passed checks${after}`
      : result.status === "incomplete"
        ? `incomplete · required fields not in the document: ${result.missing.join(", ")}`
        : result.status === "invalid"
          ? `needs review · failed checks after ${result.attempts} attempts`
          : "failed";
  const title = el("p", { class: "label" }, `${file} · ${state}`);
  if (result.status === "error") return el("div", { class: `result ${cls}` }, title, el("p", {}, describeError(result)));
  return el(
    "div",
    { class: `result ${cls}` },
    title,
    result.status === "invalid" && !result.fields ? el("ul", { class: "issues" }, ...result.issues.map((i) => el("li", {}, i))) : null,
    result.fields ? renderFieldTable(result.data, result.fields) : renderFields(result.data),
  );
}

const FIELD_STATE = { ok: "checked", missing: "missing (required)", empty: "not in document", invalid: "invalid" };

/** Field-based records: each value with its quote and its own check result. */
function renderFieldTable(data, report) {
  return el(
    "table",
    { class: "docs fields-table" },
    el("thead", {}, el("tr", {}, el("th", {}, "Field"), el("th", {}, "Value"), el("th", {}, "Evidence"), el("th", {}, "Check"))),
    el(
      "tbody",
      {},
      ...report.map((f) => {
        const fv = data[f.name] || { value: null, evidence: null };
        const value = fv.value === null || fv.value === undefined ? "—" : Array.isArray(fv.value) ? fv.value.join("; ") : String(fv.value);
        const ev = fv.evidence === null || fv.evidence === undefined ? "" : Array.isArray(fv.evidence) ? fv.evidence.map((q) => `“${q}”`).join(" ") : `“${fv.evidence}”`;
        return el(
          "tr",
          { class: `field-${f.status}` },
          el("td", {}, label(f.name) + (f.required ? " *" : "")),
          el("td", {}, value),
          el("td", { class: "evidence small" }, ev),
          el("td", { class: "small" }, FIELD_STATE[f.status], ...f.problems.map((p) => el("div", { class: "problem" }, p))),
        );
      }),
    ),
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
