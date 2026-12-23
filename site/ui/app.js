// Document assistant UI. Plain browser JavaScript, no build step, no dependencies.
// All text from answers and documents is inserted with textContent, never as HTML.
"use strict";

const KEY_STORE = "docassist.key";
const MAX_FILE_BYTES = 15 * 1024 * 1024; // stays under the server's default 20 MB body limit after base64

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

// ------------------------------------------------------------ theme

const THEME_STORE = "docassist.theme";
const setTheme = (t) => (document.documentElement.dataset.theme = t);
if (localStorage.getItem(THEME_STORE) === "dark") setTheme("dark");
$("theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(next);
  localStorage.setItem(THEME_STORE, next);
});

// ------------------------------------------------------------ shared pieces

/** A failed request. Nothing indexed yet is a starting point, not a fault. */
const problem = (body) =>
  body.code === "INDEX_MISSING" ? noDocuments() : errorBox(describeError(body));

function noDocuments() {
  return sheet("no", el("div", {}, tag("no", "No documents yet"), el("p", {}, describeError({ code: "INDEX_MISSING" })), ...samplesOffer()));
}

/** For someone with nothing to upload yet: the fictional documents that come with the app. */
function samplesOffer() {
  if (!isAdmin || !library.samples || library.samples.state !== "available") return [];
  const wait = el("span", { class: "wait", "aria-live": "polite" });
  const button = el("button", { type: "button", class: "link", onclick: () => changeSamples("POST", button, wait) }, "Load the sample documents");
  return [
    el("p", {}, `Nothing to add yet? Load ${library.samples.count} sample documents of a made-up company and try everything with them. They are easy to remove again.`),
    button,
    wait,
  ];
}

async function changeSamples(method, button, wait) {
  if (method === "DELETE" && !confirm("Remove the sample documents, and the obligations and saved records read from them? Your own documents stay.")) return;
  button.disabled = true;
  const done = waiting(wait, method === "POST" ? "Loading and reading them" : "Removing");
  try {
    const res = await api("/admin/samples", { method });
    if (!res.ok) return button.parentElement.append(errorBox(describeError(await res.json())));
    $("answer").replaceChildren();
    $("upload-result").replaceChildren();
    $("ask-empty").hidden = false;
    await refreshState();
    if (!$("docs").hidden) await loadDocuments();
    if (!$("duties").hidden) await loadDuties();
    if (method === "POST" && !$("ask").hidden) document.querySelector(".sample").focus();
  } catch (err) {
    if (err.message !== "unauthorized") button.parentElement.append(errorBox("Could not reach the server."));
  } finally {
    done();
    button.disabled = false;
  }
}

/** In the Documents tab: which of the documents aren't real. */
function samplesNote() {
  const s = library.samples;
  if (!s || s.state === "available") return null;
  if (s.state === "builtin") return el("p", { class: "small note" }, "These are the fictional sample documents. To use a folder of your own, stop the app and run npm run setup:own.");
  const wait = el("span", { class: "wait", "aria-live": "polite" });
  const remove = el("button", { type: "button", class: "link", onclick: () => changeSamples("DELETE", remove, wait) }, "Remove the samples");
  return el(
    "div",
    { class: "note" },
    el("p", { class: "small" }, `The ${s.count} documents in samples/ belong to a made-up company, so answers from them are fictional.`),
    el("button", { type: "button", class: "link", onclick: () => $("tab-ask").click() }, "Try a question"),
    isAdmin ? remove : null,
    wait,
  );
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Outcome of a check: "ok" passed, "no" declined, "ask" still open, "bad" failed. The words carry it, not only the look. */
const tag = (state, text) => el("span", { class: `tag ${state}` }, text);
const locator = (source, section) => el("p", { class: "loc" }, source + (section ? `, ${section}` : ""));
/** Document text. Marked only if it was matched against the document. */
const quote = (text, checked) => el("blockquote", { class: "quote" }, checked ? el("mark", {}, `“${text}”`) : `“${text}”`);
/** One result. `now` plays its arrival once. */
const sheet = (state, ...children) => el("div", { class: "sheet now", "data-state": state }, ...children);

// ------------------------------------------------------------ sign-in

function showStatus(body) {
  const ok = body.status === "ok";
  const empty = body.llm.ok && (body.index.missing || body.index.documents === 0);
  $("status").textContent = empty ? "No documents yet" : ok ? "Ready" : "Some parts are unavailable; answers may fail";
  $("status").className = ok || empty ? "status" : "status warn";
}

/** What there is to answer from. Asked for again after every change, so the page always offers the right next step. */
let library = { empty: false, samples: null };

function showState(body) {
  showStatus(body);
  $("outdated").hidden = !body.outdated;
  library = { empty: Boolean(body.index.missing || body.index.documents === 0), samples: body.samples };
  fill($("ask-start"), library.empty ? noDocuments() : null);
  const samples = !library.empty && library.samples && library.samples.state !== "available";
  for (const b of document.querySelectorAll(".sample")) b.hidden = !samples;
}
const refreshState = () =>
  api("/health")
    .then((r) => r.json())
    .then(showState)
    .catch(() => {});

async function connect() {
  $("status").textContent = "Connecting…";
  const res = await api("/health", { signal: AbortSignal.timeout(20_000) });
  const body = await res.json();
  const loc = body.dataLocation;
  if (loc) {
    $("where").textContent =
      loc.mode === "cloud"
        ? `Cloud models: questions and passages are sent to ${loc.processors.join(" and ")}`
        : `Self-hosted: documents and questions stay on your servers (${loc.processors.join(", ")})`;
    $("where").hidden = false;
  }
  isAdmin = body.role === "admin";
  for (const n of document.querySelectorAll(".admin-only")) n.hidden = !isAdmin;
  showState(body);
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
  // The next person at this computer may have another key, and these records aren't theirs.
  closeRecords();
  $("saved").replaceChildren();
  $("extract-btn").disabled = false;
  $("extract-stop").hidden = true;
  $("app").hidden = true;
  $("signout").hidden = true;
  $("signin").hidden = false;
  $("status").textContent = "Not connected";
  $("status").className = "status";
  $("signin-error").textContent = message;
  $("key").value = "";
  $("key").focus();
}

/** The key may be fine: keep it in the field, so that one press tries again. */
function unreachable() {
  const typed = key;
  $("signin").hidden = false;
  $("status").textContent = "Not connected";
  $("key").value = typed;
  $("signin-error").textContent = "The app doesn’t answer. Check that it is running, then press Sign in to try again.";
}

$("signin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  key = $("key").value.trim();
  $("signin-error").textContent = "";
  try {
    await connect();
    ($("remember").checked ? localStorage : sessionStorage).setItem(KEY_STORE, key);
  } catch (err) {
    if (err.message !== "unauthorized") unreachable();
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
      if (selected && t.id === "tab-extract") {
        loadSources();
        if (!records.running) loadSaved();
      }
      if (selected && t.id === "tab-docs") loadDocuments();
      if (selected && t.id === "tab-duties") loadDuties();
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
  return sheet("bad", el("div", {}, tag("bad", "Something went wrong"), el("p", {}, message)));
}

const ERROR_TEXT = {
  BUSY: "The assistant is busy with other requests. Please try again in a moment.",
  LLM_UNAVAILABLE: "The AI model is not running. Please tell your administrator.",
  INDEX_MISSING: "Your administrator needs to add documents before questions can be answered.",
  INPUT: null, // use the server's message
  READ_ONLY: null,
  NOT_FOUND: null,
  CONFLICT: null,
};

function describeError(body) {
  if (body.code === "INDEX_MISSING" && isAdmin) return "Add the first one in the Documents tab, or run npm run sync if they are already in the documents folder.";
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
  $("ask-empty").hidden = true;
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
    $("answer").replaceChildren(renderAnswer(result), ...(result.reused ? [reusedNote(result.reused, question)] : []), ...otherSamples(question));
  } catch (err) {
    if (err.message !== "unauthorized") $("answer").replaceChildren(errorBox("The connection to the server was lost. Please ask again."));
  } finally {
    done();
    $("found").replaceChildren();
    $("ask-btn").disabled = false;
  }
}

/** After an example question: the other examples, so all three outcomes can be seen. */
function otherSamples(question) {
  const all = [...document.querySelectorAll(".sample")];
  if (!all.some((b) => b.dataset.question === question)) return [];
  return [
    el(
      "div",
      { class: "after" },
      el("p", { class: "small quiet" }, "Other examples:"),
      ...all.filter((b) => b.dataset.question !== question).map((b) => el("button", { type: "button", class: "link", onclick: () => b.click() }, b.dataset.question)),
    ),
  ];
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
    { class: "sheet found" },
    el(
      "div",
      {},
      tag("", "Found, not checked yet"),
      el("p", { class: "small quiet" }, "The closest passages, while the answer is being written and checked. They may or may not contain the answer."),
    ),
    ...passages.map((p, i) =>
      el(
        "details",
        i === 0 ? { open: "" } : {},
        el("summary", { class: "loc" }, p.source + (p.section ? `, ${p.section}` : "")),
        el("blockquote", { class: "quote" }, p.text),
      ),
    ),
  );
}

function reusedNote(reused, question) {
  const at = new Date(reused.answeredAt);
  const when = at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return el(
    "div",
    { class: "row after" },
    el("span", { class: "small quiet" }, reused.prepared ? `Prepared for this demo by the same model, from the same document text (${when}). “Ask again” runs it live.` : `Same question, answered at ${when}. The documents haven’t changed since.`),
    el("button", { type: "button", class: "link", onclick: () => ask(question, true) }, "Ask again"),
  );
}

// A question is coming: let a local model load and read its instructions meanwhile. The server decides if it's needed.
// Typing counts too: after a break the cursor may still be in the box, and that is no new focus.
let warmedAt = -Infinity;
for (const sign of ["focus", "input"]) {
  $("question").addEventListener(sign, () => {
    if (!key || performance.now() - warmedAt < 60_000) return;
    warmedAt = performance.now();
    api("/warm", { method: "POST" }).catch(() => {});
  });
}
for (const b of document.querySelectorAll(".sample")) {
  b.addEventListener("click", () => {
    $("question").value = b.dataset.question;
    ask(b.dataset.question);
  });
}
$("question").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("ask-form").requestSubmit();
});

/** The quoted words inside their paragraph, so that a condition in the next sentence isn't missed. Shared paragraphs show once. */
function sourcesOf(citations) {
  const groups = [];
  for (const c of citations) {
    const same = c.context && groups.find((g) => g[0].chunkId === c.chunkId && g[0].context && g[0].context.text === c.context.text);
    if (same) same.push(c);
    else groups.push([c]);
  }
  return groups.map((g) => el("div", { class: "source" }, locator(g[0].source, g[0].section), g[0].context ? paragraph(g[0].context, g.map((c) => c.context)) : quote(g[0].quote, true)));
}
function paragraph({ text, cutBefore, cutAfter }, marks) {
  const parts = [cutBefore ? "… " : ""];
  let at = 0;
  for (const m of [...marks].sort((a, b) => a.start - b.start)) {
    if (m.end <= at) continue;
    const from = Math.max(at, m.start);
    parts.push(text.slice(at, from), el("mark", {}, text.slice(from, m.end)));
    at = m.end;
  }
  return el("blockquote", { class: "quote around" }, ...parts, text.slice(at), cutAfter ? " …" : "");
}

function renderAnswer(r) {
  const asked = el("p", { class: "asked" }, `“${r.question}”`);
  if (r.status === "answered") {
    const rejected = r.citationIssues || [];
    const claims = r.unsupportedClaims || [];
    return sheet(
      rejected.length || claims.length ? "bad" : "ok",
      asked,
      el("p", { class: "said" }, r.answer),
      el(
        "div",
        { class: "verdict" },
        ...sourcesOf(r.citations),
        tag("ok", r.citations.length === 1 ? "Quote verified" : `${r.citations.length} quotes verified`),
      ),
      rejected.length
        ? el(
            "div",
            { class: "flagged" },
            tag("bad", rejected.length === 1 ? "Quote rejected" : "Quotes rejected"),
            el("p", { class: "small" }, "The assistant cited these words, but they don’t appear in the documents. Treat the part of the answer they support as unverified."),
            el("ul", {}, ...rejected.map((i) => el("li", {}, quote(i.quote, false)))),
          )
        : null,
      claims.length
        ? el(
            "div",
            { class: "flagged" },
            tag("bad", "Not in the quotes"),
            el("p", { class: "small" }, "These parts of the answer say something the quoted sentences don’t contain. They may still be right, but nothing shown here backs them."),
            el(
              "ul",
              { class: "small" },
              ...claims.map((u) => el("li", {}, u.reason === "number" ? `“${u.detail}” is not in the quotes: ` : "A “not” claim the quotes don’t make: ", el("span", { class: "quiet" }, u.sentence))),
            ),
          )
        : null,
      howChecked(r),
    );
  }
  if (r.status === "insufficient_context") {
    const withheld = r.decidedBy === "verification";
    return sheet(
      "no",
      asked,
      el(
        "div",
        { class: "verdict" },
        tag("no", withheld ? "Answer withheld" : "Not in the documents"),
        el("p", {}, withheld ? "An answer was drafted, but none of its quotes matched the documents, so it isn’t shown." : "The documents don’t answer this, so the assistant won’t guess."),
        r.decidedBy !== "model" ? null : el("p", { class: "quiet small" }, r.reason),
        el("p", { class: "quiet small" }, "If you think this should be covered, ask the team that owns the policy."),
      ),
      howChecked(r),
    );
  }
  if (r.status === "needs_clarification") {
    return sheet(
      "ask",
      asked,
      el(
        "div",
        { class: "verdict" },
        tag("ask", "Which one do you mean?"),
        el("p", { class: "said" }, r.clarifyingQuestion),
        el(
          "button",
          {
            type: "button",
            class: "link",
            onclick: () => {
              const q = $("question");
              q.value = `${q.value.trim()} `;
              q.focus();
              q.setSelectionRange(q.value.length, q.value.length);
            },
          },
          "Add detail to my question",
        ),
      ),
    );
  }
  return problem(r);
}

// ------------------------------------------------------------ extract

async function loadKinds(fallback) {
  try {
    const res = await api("/extract/kinds");
    const body = await res.json();
    showExamples(body.examples || []);
    kinds = res.ok ? body.kinds : fallback.map((k) => ({ kind: k, description: "", fields: null }));
  } catch {
    kinds = fallback.map((k) => ({ kind: k, description: "", fields: null }));
  }
  $("kind").replaceChildren(...kinds.map((k) => el("option", { value: k.kind }, k.kind === "custom" ? "custom (your own fields)" : k.kind)));
  showKindHelp();
}

let examples = [];

/** The fictional examples: a click chooses the document and its record type, and starts. */
function showExamples(list) {
  examples = list;
  $("extract-examples").hidden = !list.length;
  for (const b of $("extract-examples").querySelectorAll("button")) b.remove();
  for (const x of list) {
    const go = () => {
      $("extract-from").value = `example:${x.id}`;
      showSource();
      $("extract-form").requestSubmit();
    };
    $("extract-examples").append(el("button", { type: "button", class: "link sample-doc", onclick: go }, x.title));
  }
  fillSources([]);
}

/** Where the text comes from: files, pasted text, a document that is already in the app, or an example. */
function fillSources(documents) {
  const now = $("extract-from").value;
  const group = (label, options) => (options.length ? el("optgroup", { label }, ...options) : null);
  fill(
    $("extract-from"),
    el("option", { value: "files" }, "Files from this computer"),
    el("option", { value: "text" }, "Pasted text"),
    group("Already in the app", documents.map((d) => el("option", { value: `source:${d.source}` }, `${d.title} (${d.source})`))),
    group("Fictional examples", examples.map((x) => el("option", { value: `example:${x.id}` }, `${x.title} (${x.kind})`))),
  );
  if ([...$("extract-from").options].some((o) => o.value === now)) $("extract-from").value = now;
  showSource();
}

async function loadSources() {
  const res = await api("/documents").catch(() => null);
  fillSources(res && res.ok ? (await res.json()).files || [] : []);
}

function showSource() {
  const from = $("extract-from").value;
  $("from-files").hidden = from !== "files";
  $("files").required = from === "files";
  $("from-text").hidden = from !== "text";
  $("extract-text").required = from === "text";
  const example = examples.find((x) => from === `example:${x.id}`);
  if (example) {
    $("kind").value = example.kind;
    showKindHelp();
  }
}
$("extract-from").addEventListener("change", showSource);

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
  const from = $("extract-from").value;
  const [type, id] = [from.split(":", 1)[0], from.slice(from.indexOf(":") + 1)];
  const files = from === "files" ? [...$("files").files] : [];
  if (from === "files" && !files.length) return;
  const large = files.filter((f) => f.size > MAX_FILE_BYTES);
  if (large.length) {
    $("records").replaceChildren(errorBox(`Larger than 15 MB: ${large.map((f) => f.name).join(", ")}. Leave ${large.length === 1 ? "it" : "them"} out, or split ${large.length === 1 ? "it" : "them"}.`));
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
  if (!mayLeave()) return;
  const documents = type === "files" ? files : [type === "text" ? { text: $("extract-text").value } : { [type]: id }];
  readDocuments(documents, { kind: $("kind").value, ...(custom ? { fields: custom.fields } : {}) });
});

/** One request per document, so each record is on the page as soon as it's read, and a failure costs only its own document. */
async function readDocuments(documents, request) {
  const many = documents.length > 1;
  const run = (records = { ...noRecords(), running: true });
  $("saved").hidden = true;
  $("extract-btn").disabled = true;
  $("extract-stop").hidden = !many;
  $("extract-stop").disabled = false;
  $("records").replaceChildren();
  $("extract-empty").hidden = true;
  let failure = null;
  let read = 0;
  for (const d of documents) {
    if (records.stop) break;
    const done = waiting($("extract-wait"), many ? `Reading ${read + 1} of ${documents.length}: ${d.name}` : "Reading the document");
    try {
      const file = d instanceof File ? { filename: d.name, base64: await toBase64(d) } : d;
      const res = await api("/extract/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...request, files: [file], save: true }),
      });
      const body = await res.json();
      if (records !== run) return void done(); // signed out meanwhile: nothing of this belongs on the page
      // Busy is this document's bad luck. Anything else would go wrong for the next one too.
      if (!res.ok && !(many && body.code === "BUSY")) failure = describeError(body);
      else {
        const item = res.ok ? body.items[0] : { file: d.name, result: { status: "error", code: body.code, message: body.message } };
        addRecord(item);
        read += 1;
        if (item.result.code === "LLM_UNAVAILABLE" && read < documents.length) failure = describeError(item.result);
      }
    } catch (err) {
      failure = err.message === "unauthorized" ? "You were signed out." : "Could not reach the server.";
    }
    done();
    if (failure) break;
  }
  if (records !== run) return;
  records.running = false;
  $("extract-btn").disabled = false;
  $("extract-stop").hidden = true;
  const left = documents.slice(read).map((d) => d.name);
  if (many && left.length) records.note = `${failure ? `${failure} ` : ""}Not read: ${left.join(", ")}.`;
  else records.note = failure;
  if (records.note) $("records").append(recordsNote());
  loadSaved();
}
$("extract-stop").addEventListener("click", () => {
  records.stop = true;
  $("extract-stop").disabled = true;
});

const recordsNote = () => (records.stop ? el("p", { class: "records-note" }, records.note) : errorBox(records.note));

/** Adds a record below the others without drawing them again: someone may be correcting one of them. */
function addRecord(item) {
  records.shown.push(item);
  if (records.shown.length === 1) return showRecords();
  $("records").querySelector(".head").replaceWith(recordsHead());
  $("records").append(renderRecord(item, records.shown.length - 1));
}

/**
 * The records on the page. Each is saved on the server as soon as it's read, under its `id`, and every change to it at
 * once. One that couldn't be saved says `notSaved`: it is only here.
 */
const noRecords = () => ({ shown: [], editing: null, running: false, stop: false, note: null });
let records = noRecords();
const unsaved = () => records.shown.some((r) => r.notSaved);
const mayLeave = () => !unsaved() || confirm("A record on this page could not be saved. Go on and lose it?");
window.addEventListener("beforeunload", (e) => (records.running || unsaved()) && e.preventDefault());

const showRecords = () => fill($("records"), recordsHead(), ...records.shown.map(renderRecord), records.note ? recordsNote() : null);
const fieldNode = (item, name) => document.querySelector(`#records [data-field="${item}/${name}"]`);

/** Saves one change, in place of any earlier one for that field; `change` null takes it back. */
async function changeField(item, name, change) {
  const record = records.shown[item];
  const problem = fieldNode(item, name).querySelector(".form-problem");
  try {
    const res = change
      ? await api(`/records/${record.id}/changes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ field: name, ...change }) })
      : await api(`/records/${record.id}/changes?${new URLSearchParams({ field: name })}`, { method: "DELETE" });
    const body = await res.json();
    if (!res.ok) return problem.replaceChildren(el("p", { class: "small problem" }, describeError(body)));
    if (records.shown[item] !== record) return; // another record was opened meanwhile
    records.shown[item] = body;
    records.editing = null;
    showRecords();
    focusField(item, name);
    if (!records.running) loadSaved();
  } catch (err) {
    if (err.message !== "unauthorized") problem.replaceChildren(el("p", { class: "small problem" }, "Could not reach the server."));
  }
}

function editField(item, name) {
  const back = records.editing;
  records.editing = name ? `${item}/${name}` : null;
  showRecords();
  if (name) fieldNode(item, name).querySelector("form input, form select, form textarea").focus();
  else if (back) document.querySelector(`#records [data-field="${back}"] .line-actions button`)?.focus();
}

function focusField(item, name) {
  const row = fieldNode(item, name);
  row.setAttribute("tabindex", "-1");
  row.focus({ preventScroll: true });
}

function fieldForm(item, f, value) {
  const id = "edit-field";
  const attrs = { id, "aria-describedby": "edit-field-help" };
  let input;
  let help = "Leave it empty if the document doesn’t state it.";
  let read = () => input.value.trim() || null;
  if (f.type === "boolean") {
    input = el("select", attrs, el("option", { value: "" }, "Not stated"), el("option", { value: "true" }, "true"), el("option", { value: "false" }, "false"));
    input.value = isEmpty(value) ? "" : String(value);
    help = "";
    read = () => (input.value ? input.value === "true" : null);
  } else if (f.type === "list") {
    input = el("textarea", { ...attrs, rows: "4" });
    input.value = [].concat(value || []).join("\n");
    help = "One per line. Leave it empty if the document doesn’t state any.";
    read = () => input.value.split("\n").map((x) => x.trim()).filter(Boolean);
  } else {
    input = el("input", { ...attrs, type: { number: "number", date: "date" }[f.type] || "text", ...(f.type === "number" ? { step: "any" } : {}), maxlength: "2000" });
    input.value = isEmpty(value) ? "" : String(value);
    if (f.type === "number") read = () => (input.value === "" ? null : Number(input.value));
  }
  return el(
    "form",
    {
      class: "line-form",
      onsubmit: (e) => {
        e.preventDefault();
        changeField(item, f.name, { value: read() });
      },
      onkeydown: (e) => e.key === "Escape" && editField(item, null),
    },
    el("label", { for: id }, `Right value for ${f.name}`),
    input,
    el("p", { class: "small quiet", id: "edit-field-help" }, help),
    el("div", { class: "row" }, el("button", { type: "submit", class: "button" }, "Save"), el("button", { type: "button", class: "link", onclick: () => editField(item, null) }, "Cancel")),
  );
}

/** What a person can do with a field: settle a flagged value, or put in the right one. */
function fieldActions(item, f, value) {
  const settle = !f.person && !isEmpty(value) && (f.compare || f.status === "invalid");
  return el(
    "div",
    { class: "line-actions" },
    settle ? action("Confirm", f.name, () => changeField(item, f.name, { confirm: true })) : null,
    action(isEmpty(value) ? "Add" : "Correct", f.name, () => editField(item, f.name)),
    f.person ? action("Undo", f.name, () => changeField(item, f.name, null)) : null,
  );
}

/** How the records on the page turned out, and the downloads. */
function recordsHead() {
  const countOf = (test) => records.shown.filter(({ result }) => test(result)).length;
  const compare = countOf((r) => r.status === "ok" && toCompare(r));
  const mine = countOf((r) => r.status === "ok" && !toCompare(r) && byPerson(r));
  const ok = countOf((r) => r.status === "ok") - compare - mine;
  const [incomplete, invalid, error] = ["incomplete", "invalid", "error"].map((s) => countOf((r) => r.status === s));
  const summary = [ok && `${ok} passed checks`, mine && `${mine} checked by you`, compare && `${compare} to compare`, incomplete && `${incomplete} incomplete`, invalid && `${invalid} need${invalid === 1 ? "s" : ""} review`, error && `${error} failed`]
    .filter(Boolean)
    .join(", ");
  return el(
    "div",
    { class: "head top-line" },
    el("h3", {}, `${plural(records.shown.length, "document")}: ${summary}`),
    el(
      "div",
      {},
      el("button", { type: "button", class: "link", onclick: () => download("csv") }, "Download CSV"),
      el("button", { type: "button", class: "link", onclick: () => download("json") }, "Download JSON"),
      records.running ? null : el("button", { type: "button", class: "link", onclick: () => mayLeave() && (closeRecords(), loadSaved()) }, "Close"),
    ),
  );
}

function closeRecords() {
  records = noRecords();
  $("records").replaceChildren();
  $("extract-empty").hidden = false;
}

// ---- saved records

const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

/** The outcome of a record in one tag, from its status and the values still to compare or settled by a person. */
const recordState = (status, compare, person) => (status === "ok" && compare ? ["ask", `${compare} to compare`] : status === "ok" && person ? ["ok", "Checked by you"] : RECORD_STATE[status]);

/** The records saved with this key. Not shown while files are being read: opening one would take the place of those. */
async function loadSaved() {
  let list;
  try {
    const res = await api("/records");
    const body = await res.json();
    if (!res.ok) throw new Error(describeError(body));
    list = body.records;
  } catch (err) {
    if (err.message === "unauthorized") return;
    $("saved").hidden = records.running;
    return $("saved").replaceChildren(errorBox(err instanceof TypeError ? "The saved records could not be loaded: the server doesn’t answer." : err.message));
  }
  $("saved").hidden = records.running || !list.length;
  $("extract-empty").hidden = records.shown.length > 0 || list.length > 0;
  const types = [...new Set(list.map((r) => r.kind))].sort();
  const csv = (words, kind) => el("button", { type: "button", class: "link", onclick: () => downloadSaved(kind) }, words);
  fill(
    $("saved"),
    el(
      "div",
      { class: "head" },
      el("h3", {}, plural(list.length, "saved record")),
      // Different types have different columns, so each gets its own file.
      el("div", {}, ...types.map((t) => csv(types.length > 1 ? `CSV: ${t} (${list.filter((r) => r.kind === t).length})` : "Download all as CSV", t))),
    ),
    el("p", { class: "small quiet note" }, "Saved as they are read, with your corrections. They open only with your access key."),
    el(
      "table",
      { class: "plain saved" },
      el("thead", {}, el("tr", {}, ...["File", "Result", "Actions"].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...list.map(savedRow)),
    ),
  );
}

function savedRow(r) {
  return el(
    "tr",
    { "data-saved": r.id },
    el("td", {}, el("p", { class: "loc" }, r.file), el("p", { class: "small" }, `${r.kind}, read `, el("time", { datetime: r.savedAt }, when(r.savedAt)))),
    el("td", {}, tag(...recordState(r.status, r.compare, r.person))),
    el("td", { class: "actions" }, action("Open", r.file, () => openRecord(r.id)), action("Delete", r.file, () => deleteRecord(r))),
  );
}

async function openRecord(id) {
  if (!records.shown.some((r) => r.id === id)) {
    if (!mayLeave()) return;
    try {
      const res = await api(`/records/${id}`);
      const body = await res.json();
      if (!res.ok) throw new Error(describeError(body));
      if (records.running) return; // files are being read since the click
      records = { ...noRecords(), shown: [body] };
    } catch (err) {
      if (err.message !== "unauthorized") alert(err instanceof TypeError ? "Could not reach the server." : err.message);
      return;
    }
  }
  $("extract-empty").hidden = true;
  const find = () => $("records").querySelector(`[data-record="${id}"]`);
  if (!find()) showRecords();
  const node = find();
  node.setAttribute("tabindex", "-1");
  node.focus({ preventScroll: true });
  (records.shown.length === 1 ? $("records") : node).scrollIntoView({ block: "start" });
}

async function deleteRecord(r) {
  if (!confirm(`Delete the saved record of ${r.file} for good, with your corrections? The document itself isn’t touched.`)) return;
  try {
    const res = await api(`/records/${r.id}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(describeError(await res.json()));
    const left = records.shown.filter((x) => x.id !== r.id);
    if (left.length !== records.shown.length) {
      records.shown = left;
      records.editing = null;
      if (left.length) showRecords();
      else closeRecords();
    }
    await loadSaved();
  } catch (err) {
    if (err.message !== "unauthorized") alert(err instanceof TypeError ? "Could not reach the server." : err.message);
  }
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
    el("p", { class: "small quiet" }, `Passages searched, most relevant first${cut !== null ? ` (relevance needed: ${cut.toFixed(2)})` : ""}:`),
    el(
      "ol",
      {},
      ...r.retrieved.map((h) =>
        el(
          "li",
          { class: cut !== null && h.score < cut ? "below" : "" },
          el("span", {}, h.score.toFixed(2)),
          el("span", {}, `${h.source || h.chunkId}${h.section ? `, ${h.section}` : ""}`),
        ),
      ),
    ),
  );
}

async function loadDocuments() {
  $("doclist").replaceChildren(el("p", { class: "quiet small" }, "Loading…"));
  try {
    const res = await api("/documents");
    const body = await res.json();
    if (!res.ok) return $("doclist").replaceChildren(problem(body));
    if (!body.files) {
      return $("doclist").replaceChildren(el("p", {}, `${body.chunks} passages indexed. Ask your administrator to run a sync to list documents.`));
    }
    if (!body.files.length && !(body.archived || []).length) return $("doclist").replaceChildren(noDocuments());
    const removed = body.files.reduce((n, f) => n + f.removedPassages.length, 0);
    const archived = body.archived || [];
    const action = (name, source) => el("button", { type: "button", class: "link", "aria-label": `${name} ${source}`, onclick: () => docAction(name.toLowerCase(), source) }, name);
    const nameCell = (title, source) => el("td", {}, el("strong", {}, title), el("p", { class: "loc" }, source));
    const version = (v) => (v ? `v${v}` : "–");
    fill(
      $("doclist"),
      el("p", { class: "note" }, el("strong", {}, `${plural(body.files.length, "document")}, ${plural(body.chunks, "passage")}`), el("span", { class: "small quiet" }, ` Index built ${new Date(body.indexVersion).toLocaleString()}`)),
      samplesNote(),
      removed
        ? el("p", { class: "small note" }, `${removed} passage${removed === 1 ? " was" : "s were"} removed because ${removed === 1 ? "it" : "they"} looked like instructions to the AI rather than content.`)
        : null,
      el(
        "table",
        { class: "plain" },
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
              nameCell(f.title, f.source),
              el("td", { class: "num", "data-label": "Version" }, `${version(f.version)}, ${new Date(f.indexedAt).toLocaleDateString()}`),
              el("td", { class: "num", "data-label": "Passages" }, String(f.chunks)),
              el("td", { class: "small" }, f.removedPassages.length ? `${plural(f.removedPassages.length, "hidden instruction")} removed` : ""),
              isAdmin ? el("td", { class: "actions" }, replaceAction(f.source), action("Archive", f.source), action("Delete", f.source)) : null,
            ),
          ),
        ),
      ),
      archived.length ? el("h3", {}, "Archived, not used for answers") : null,
      archived.length
        ? el(
            "table",
            { class: "plain" },
            el("thead", {}, el("tr", {}, el("th", {}, "Document"), el("th", {}, "Version"), el("th", {}, "Archived"), isAdmin ? el("th", {}, "") : null)),
            el(
              "tbody",
              {},
              ...archived.map((a) =>
                el(
                  "tr",
                  {},
                  nameCell(a.title || a.source, a.source),
                  el("td", { class: "num", "data-label": "Version" }, version(a.version)),
                  el("td", { class: "num", "data-label": "Archived" }, new Date(a.archivedAt).toLocaleDateString()),
                  isAdmin ? el("td", { class: "actions" }, action("Restore", a.source), action("Delete", a.source)) : null,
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
  if (action === "delete" && !confirm(`Delete ${source} for good? This removes the file and everything read from it, including records people saved, and can’t be undone from here.`)) return;
  if (action === "archive" && !confirm(`Archive ${source}? Answers stop using it; the file is kept and can be restored.`)) return;
  $("upload-result").replaceChildren(el("p", { class: "quiet small" }, "Updating the index…"));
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
  await refreshState();
  await loadDocuments();
  showResult();
}

/** On a narrow page the message is above the list the button was in. */
const showResult = () => $("upload-result").scrollIntoView({ block: "nearest" });

/** Replacing from the document's own row keeps its name and folder, whatever the new file is called. */
let replacing = null;
const replaceAction = (source) =>
  el(
    "button",
    {
      type: "button",
      class: "link",
      "aria-label": `Replace ${source}`,
      onclick: () => {
        replacing = source;
        $("replace-file").value = "";
        $("replace-file").accept = extension(source);
        $("replace-file").click();
      },
    },
    "Replace",
  );
/** Only a document whose obligations were read has an earlier text to compare with. */
const hasChanges = (source) =>
  api("/obligations")
    .then((r) => r.json())
    .then((b) => b.documents.some((d) => d.source === source && d.state === "changed"))
    .catch(() => false);

/** Straight to the sentences that changed: a filter left on would hide them. */
async function showChanges(source) {
  $("duties-text").value = "";
  $("duties-doc").value = "";
  for (const id of ["duties-deadline", "duties-binding", "duties-flagged", "duties-open"]) $(id).checked = false;
  $("tab-duties").click();
  await loadDuties();
  renderDuties();
  const changes = [...document.querySelectorAll("#duties-list details")].find((x) => x.dataset.keep === `${source} changes`);
  if (!changes) return;
  changes.open = true;
  changes.closest(".sheet").scrollIntoView({ block: "start" });
  changes.querySelector("summary").focus({ preventScroll: true });
}

const extension = (name) => name.slice(name.lastIndexOf(".")).toLowerCase();

$("replace-file").addEventListener("change", async () => {
  const file = $("replace-file").files[0];
  const source = replacing;
  if (!file || !source) return;
  if (extension(file.name) !== extension(source)) {
    return $("upload-result").replaceChildren(errorBox(`${file.name} is another file type. ${source} can only be replaced by a ${extension(source)} file.`));
  }
  $("upload-result").replaceChildren(el("p", { class: "quiet small" }, `Replacing ${source} with ${file.name}…`));
  showResult();
  try {
    const res = await api(`/admin/documents?filename=${encodeURIComponent(source)}`, { method: "POST", body: file });
    const body = await res.json();
    const compared = res.ok && body.indexed && (await hasChanges(source));
    $("upload-result").replaceChildren(
      !res.ok
        ? errorBox(describeError(body))
        : !body.indexed
          ? errorBox(`${source}: saved, but could not be read (${body.failure}). It is not used for answers.`)
          : el(
              "div",
              {},
              el("p", { class: "small" }, `${source}: replaced (new version). Answers use it from now on.`),
              compared ? el("button", { type: "button", class: "link", onclick: () => showChanges(source) }, "See what changed") : null,
            ),
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("upload-result").replaceChildren(errorBox("Could not reach the server."));
  }
  await refreshState();
  await loadDocuments();
  showResult();
});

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
  await refreshState(); // the first upload makes the app ready
  $("upload-files").value = "";
  loadDocuments();
});

// ------------------------------------------------------------ obligations

let duties = { documents: [], run: null };
/** Id of the line or sentence whose form is open. */
let editing = null;
let dutiesPoll = null;
const isReading = (run) => !!run && (run.status === "running" || run.status === "stopping");
const toRead = (d) => d.byDefault && (d.state !== "current" || d.error);

async function loadDuties() {
  clearTimeout(dutiesPoll);
  try {
    const res = await api("/obligations");
    const body = await res.json();
    if (!res.ok) return $("duties-list").replaceChildren(problem(body));
    const before = duties;
    duties = body;
    renderDutiesSide();
    renderRun(body.run);
    // While documents are being read, redraw the list only when one finished: an open row stays open.
    if (!$("duties-list").childElementCount || isReading(before.run) !== isReading(body.run) || JSON.stringify(before.documents) !== JSON.stringify(body.documents)) renderDuties();
    if (isReading(body.run)) dutiesPoll = setTimeout(() => $("duties").hidden || loadDuties(), 3000);
  } catch (err) {
    if (err.message !== "unauthorized") $("duties-list").replaceChildren(errorBox("Could not reach the server."));
  }
}

function renderDutiesSide() {
  const { documents, run } = duties;
  const read = documents.filter((d) => d.state !== "unread");
  $("duties-filters").hidden = !read.some((d) => d.lines.length);
  const chosen = $("duties-doc").value;
  $("duties-doc").replaceChildren(el("option", { value: "" }, "All"), ...read.map((d) => el("option", { value: d.source }, d.title)));
  $("duties-doc").value = read.some((d) => d.source === chosen) ? chosen : "";
  const due = documents.filter(toRead).length;
  const reading = isReading(run);
  $("duties-admin").replaceChildren(
    due || reading
      ? el("button", { type: "button", class: "button", disabled: reading ? "" : null, onclick: () => readDuties() }, reading ? "Reading" : `Read ${plural(due, "document")}`)
      : el("p", { class: "small" }, "Every document has been read, and none has changed since."),
    due && !reading ? el("p", { class: "quiet small" }, "New and changed documents, one at a time. It can take a minute or more each on a computer without a graphics card, and answers are slower meanwhile.") : "",
  );
}

function renderRun(run) {
  if (!run) return $("duties-run").replaceChildren();
  const failures = run.failures.map((f) => el("p", { class: "small problem" }, `${f.source}: ${f.message}`));
  if (!isReading(run) && !failures.length) return $("duties-run").replaceChildren();
  $("duties-run").replaceChildren(
    el(
      "div",
      { class: "sheet found" },
      el(
        "div",
        { class: "head" },
        el(
          "div",
          {},
          el("strong", {}, isReading(run) ? `Reading document ${Math.min(run.done + 1, run.total)} of ${run.total}` : `${plural(run.failures.length, "document")} could not be read`),
          run.current ? el("p", { class: "loc" }, run.current) : null,
        ),
        run.status === "stopping" ? el("span", { class: "small quiet" }, "Stops after this one") : run.status === "running" && isAdmin ? el("button", { type: "button", class: "link", onclick: stopDuties }, "Stop") : null,
      ),
      failures.length ? el("div", {}, ...failures) : null,
    ),
  );
}

async function readDuties(sources) {
  await dutiesAction({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sources ? { sources } : {}) });
}
const stopDuties = () => dutiesAction({ method: "DELETE" });

async function dutiesAction(init) {
  try {
    const res = await api("/admin/obligations", init);
    if (!res.ok) return $("duties-run").replaceChildren(errorBox(describeError(await res.json())));
    loadDuties();
  } catch (err) {
    if (err.message !== "unauthorized") $("duties-run").replaceChildren(errorBox("Could not reach the server."));
  }
}

function renderDuties() {
  const text = $("duties-text").value.trim().toLowerCase();
  const only = $("duties-doc").value;
  const deadline = $("duties-deadline").checked;
  const binding = $("duties-binding").checked;
  const flagged = $("duties-flagged").checked;
  const open = $("duties-open").checked;
  const filtering = !!(text || only || deadline || binding || flagged || open);
  const matches = (l) => (!deadline || l.deadline) && (!binding || l.kind === "duty") && (!flagged || l.flags.length || !l.found) && (!open || !l.checked) && (!text || `${l.who || ""} ${l.requirement} ${l.deadline || ""} ${l.quote}`.toLowerCase().includes(text));

  const read = duties.documents.filter((d) => d.state !== "unread" && (!only || d.source === only));
  const shown = read.map((d) => ({ d, lines: d.lines.filter(matches) })).filter((x) => x.lines.length || !filtering || (only && !text && !deadline && !binding && !flagged && !open));
  const all = duties.documents.flatMap((d) => d.lines || []);
  const total = all.length;
  const checked = all.filter((l) => l.checked).length;
  const permissions = all.filter((l) => l.kind === "permission").length;
  const uncovered = duties.documents.reduce((n, d) => n + (d.uncovered || []).length, 0);
  const count = shown.reduce((n, x) => n + x.lines.length, 0);
  const unread = duties.documents.filter((d) => d.state === "unread");
  // Redrawing must not close what the reader opened.
  const opened = new Set([...document.querySelectorAll("#duties-list details[open]")].map((x) => x.dataset.keep));
  fill(
    $("duties-list"),
    total ? el("p", { class: "note" }, el("strong", {}, filtering ? `${count} of ${plural(total, "line")}` : `${plural(total - permissions, "obligation")}${permissions ? ` and ${plural(permissions, "permission or benefit", "permissions or benefits")}` : ""} from ${plural(read.filter((d) => d.lines.length).length, "document")}.`), !filtering ? el("span", { class: "small" }, ` ${checked} of ${plural(total, "line")} checked by a person.`) : null, uncovered && !filtering ? el("span", { class: "small" }, ` ${plural(uncovered, "more sentence")} to check, listed under ${uncovered === 1 ? "its document" : "their documents"}.`) : null) : null,
    ...shown.map((x) => renderDutyDocument(x.d, x.lines, filtering)),
    filtering && !count ? el("p", { class: "quiet" }, "Nothing matches these filters.") : null,
    !read.length && !filtering && !isReading(duties.run)
      ? el("p", {}, isAdmin ? "No document has been read for obligations yet. Start with the button on the left, or pick one below." : "No document has been read for obligations yet. Ask your administrator to start.")
      : null,
    unread.length && !filtering ? el("h3", {}, "Not read yet") : null,
    unread.length && !filtering
      ? el(
          "table",
          { class: "plain" },
          el(
            "tbody",
            {},
            ...unread.map((d) =>
              el(
                "tr",
                {},
                el("td", {}, el("strong", {}, d.title), el("p", { class: "loc" }, d.source)),
                el("td", { class: "small quiet" }, d.byDefault ? "" : "Data table: read only if you ask"),
                canRead() ? el("td", { class: "actions" }, readButton(d, "Read")) : null,
              ),
            ),
          ),
        )
      : null,
  );
  for (const x of document.querySelectorAll("#duties-list details")) x.open = opened.has(x.dataset.keep);
}

/** One run at a time, so no "Read" while one is going. */
const canRead = () => isAdmin && !isReading(duties.run);
const readButton = (d, words) => el("button", { type: "button", class: "link", "aria-label": `${words} ${d.title}`, onclick: () => readDuties([d.source]) }, words);
const FLAG = {
  deadline: (f) => `The deadline “${f.detail}” is not in the quote.`,
  number: (f) => `“${f.detail}” is not in the quote.`,
  negation: () => "A “not” claim the quote doesn’t make.",
};

function renderDutyDocument(d, lines, filtering) {
  const current = d.state === "current";
  const changed = d.state === "changed";
  return el(
    "div",
    { class: "sheet", "data-state": d.error || (!changed && lines.some((l) => !l.found)) ? "bad" : changed ? "ask" : lines.length ? "ok" : "no" },
    el(
      "div",
      { class: "head" },
      el("div", {}, el("strong", {}, d.title), el("p", { class: "loc" }, d.source), el("p", { class: "small quiet" }, `${d.owner ? `Owner: ${d.owner}. ` : ""}${d.appliesTo && d.appliesTo.length ? `Applies to: ${d.appliesTo.join(", ")}. ` : ""}${d.recorded ? `This reading came with the samples, made by ${d.model.replace("ollama:", "")} on` : "Read"} ${new Date(d.readAt).toLocaleDateString()}.`)),
      el("div", { class: "row" }, d.error ? tag("bad", "Could not be read") : changed ? tag("ask", "Changed since") : lines.some((l) => !l.found) ? tag("bad", "Quote missing") : lines.length ? tag("ok", lines.length === 1 ? "Quote matches" : "Quotes match") : tag("no", "No obligations found"), canRead() ? readButton(d, "Read again") : null),
    ),
    d.error ? el("p", { class: "small" }, describeError(d.error)) : null,
    changed ? el("p", { class: "small" }, "The document has changed since these lines were read. They may be out of date until it is read again.") : null,
    filtering || !d.changes || !(changed || d.changes.items.length)
      ? null
      : el(
          "details",
          { "data-keep": `${d.source} changes` },
          el("summary", {}, changeSummary(d.changes, changed)),
          ...d.changes.items.map(renderChange),
          d.changes.items.length ? null : el("p", { class: "small" }, "The file is different, but every sentence is the same: only the layout or file details changed."),
        ),
    lines.length
      ? el(
          "table",
          { class: "duty" },
          el("thead", {}, el("tr", {}, el("th", {}, "Obligation"), el("th", {}, "Who"), el("th", {}, "Deadline"))),
          el(
            "tbody",
            {},
            ...lines.map((l) =>
              el(
                "tr",
                { "data-line": l.id, tabindex: "-1" },
                el(
                  "td",
                  {},
                  el("strong", {}, l.requirement),
                  quote(l.quote, current && l.found),
                  l.section ? el("p", { class: "loc" }, l.section) : null,
                  l.kind === "permission" ? el("p", { class: "small quiet" }, "Permission or benefit, by its wording: not a duty.") : null,
                  l.flags.length ? el("div", { class: "check-line" }, tag("bad", "Not in the quote"), ...l.flags.map((f) => el("p", { class: "small problem" }, FLAG[f.reason](f)))) : null,
                  l.found ? null : el("div", { class: "check-line" }, tag("bad", "Quote missing"), el("p", { class: "small problem" }, l.replacement ? "This quote is no longer in the document. It now says:" : "This quote is no longer in the document, and no sentence resembles it. Remove the line if the duty is gone."), l.replacement ? quote(l.replacement.quote, false) : null),
                  l.checked ? el("p", { class: "small" }, `Checked by ${l.checked.by}, ${new Date(l.checked.at).toLocaleDateString()}.`) : null,
                  !canReview(d) ? null : editing === l.id ? reviewForm(d, l) : lineActions(d, l),
                ),
                el("td", { "data-label": "Who" }, l.who || el("span", { class: "quiet" }, "Not named")),
                el("td", { "data-label": "Deadline" }, l.deadline || el("span", { class: "quiet" }, "None stated")),
              ),
            ),
          ),
        )
      : null,
    filtering || !d.uncovered.length
      ? null
      : el(
          "details",
          { "data-keep": `${d.source} open` },
          el("summary", {}, `${plural(d.uncovered.length, "sentence")} to check: ${d.uncovered.length === 1 ? "sounds" : "sound"} like a duty, no line`),
          ...d.uncovered.map((u) => el("div", { class: "check-line", "data-line": u.id, tabindex: "-1" }, quote(u.sentence, false), u.section ? el("p", { class: "loc" }, u.section) : null, !canReview(d) ? null : editing === u.id ? reviewForm(d, { id: u.id, requirement: u.sentence, deadline: null, kind: "duty" }) : sentenceActions(d, u))),
        ),
    filtering || !d.removed.length
      ? null
      : el(
          "details",
          { "data-keep": `${d.source} removed` },
          el("summary", {}, `${d.removed.length} taken out by a person`),
          ...d.removed.map((r) =>
            el(
              "div",
              { class: "check-line", "data-line": r.id, tabindex: "-1" },
              el("p", {}, r.text),
              el("p", { class: "small quiet" }, `By ${r.by}, ${new Date(r.at).toLocaleDateString()}.`),
              canReview(d) ? el("div", { class: "line-actions" }, action("Undo", r.text, () => undoReview(d, r.id))) : null,
            ),
          ),
        ),
    filtering || !(d.rejected.length || d.sectionsWithout.length)
      ? null
      : el(
          "details",
          { "data-keep": `${d.source} rest` },
          el("summary", {}, [d.rejected.length && `${plural(d.rejected.length, "line")} left out`, d.sectionsWithout.length && `nothing taken from ${plural(d.sectionsWithout.length, "section")}`].filter(Boolean).join(", ").replace(/^n/, "N")),
          d.rejected.length ? el("p", { class: "small" }, "Left out because the quote isn’t in the document:") : null,
          ...d.rejected.map((r) => el("div", { class: "check-line" }, tag("bad", "Quote rejected"), el("p", {}, r.requirement), quote(r.quote, false))),
          d.sectionsWithout.length ? el("p", { class: "small" }, "Sections with no line and no sentence that sounds like a duty:") : null,
          d.sectionsWithout.length ? el("ul", { class: "loc" }, ...d.sectionsWithout.map((x) => el("li", {}, x))) : null,
        ),
  );
}

function changeSummary({ since, items }, now) {
  const n = (type) => items.filter((c) => c.type === type).length;
  const parts = [["reworded", "reworded"], ["new", "new"], ["gone", "gone"]].filter(([t]) => n(t)).map(([t, words]) => `${n(t)} ${words}`);
  const what = items.length ? `${plural(items.length, "sentence")} changed (${parts.join(", ")})` : "No sentence changed";
  return `${what} since ${new Date(since).toLocaleDateString()}${now ? "" : ", when the earlier version was read"}`;
}

/** A changed sentence, before and now, with the words that differ picked out. */
function renderChange(c) {
  const line = (label, text, cut, name) => {
    const [from, to] = cut || [0, 0];
    const w = text.split(/\s+/);
    const parts = cut && to > from ? [`“${w.slice(0, from).join(" ")}${from ? " " : ""}`, el(name, {}, w.slice(from, to).join(" ")), `${to < w.length ? " " : ""}${w.slice(to).join(" ")}”`] : [`“${text}”`];
    return el("div", { class: "version" }, el("span", { class: "small quiet" }, label), el("blockquote", { class: "quote" }, ...parts));
  };
  let [b, a] = [null, null];
  if (c.type === "reworded") {
    const [x, y] = [c.before.split(/\s+/), c.after.split(/\s+/)];
    let start = 0;
    while (start < Math.min(x.length, y.length) && x[start] === y[start]) start++;
    let end = 0;
    while (end < Math.min(x.length, y.length) - start && x[x.length - 1 - end] === y[y.length - 1 - end]) end++;
    [b, a] = [[start, x.length - end], [start, y.length - end]];
  }
  return el(
    "div",
    { class: "check-line" },
    c.before ? line(c.type === "gone" ? "Gone" : "Before", c.before, b, "s") : null,
    c.after ? line(c.type === "new" ? "New" : "Now", c.after, a, "strong") : null,
    c.section ? el("p", { class: "loc" }, c.section) : null,
  );
}

/** Decisions are for admins, and only on a document that is still the one that was read. */
const canReview = (d) => canRead() && d.state === "current";
const action = (words, about, onclick) => el("button", { type: "button", class: "link", "aria-label": `${words}: ${about}`, onclick }, words);
const edit = (id) => {
  const row = id || editing; // closing a form goes back to its line
  editing = id;
  renderDuties();
  lineNode(row)?.querySelector("textarea, button")?.focus();
};
const lineNode = (id) => document.querySelector(`#duties-list [data-line="${id}"]`);

const lineActions = (d, l) =>
  el(
    "div",
    { class: "line-actions" },
    l.replacement ? action("Use the new wording", l.requirement, () => edit(l.id)) : null,
    l.checked ? action("Undo", l.requirement, () => undoReview(d, l.id)) : action("Confirm", l.requirement, () => review(d, l.id, { verdict: "confirmed" })),
    l.found ? action("Correct", l.requirement, () => edit(l.id)) : null,
    action("Remove", l.requirement, () => review(d, l.id, { verdict: "removed" })),
  );
const sentenceActions = (d, u) =>
  el("div", { class: "line-actions" }, action("Add as obligation", u.sentence, () => edit(u.id)), action("Not a duty", u.sentence, () => review(d, u.id, { verdict: "removed" })));

function reviewForm(d, l) {
  const requirement = el("textarea", { id: "edit-requirement", rows: "3", maxlength: "1000", required: "" });
  // On new wording: a line in the old quote's own words becomes the new one, and a deadline that is gone is left out.
  const now = l.replacement ? l.replacement.quote : null;
  requirement.value = now && l.quote.toLowerCase().includes(l.requirement.trim().toLowerCase()) ? now : l.requirement;
  const deadline = el("input", { id: "edit-deadline", type: "text", maxlength: "200", placeholder: "None stated" });
  deadline.value = l.deadline && (!now || now.toLowerCase().includes(l.deadline.toLowerCase())) ? l.deadline : "";
  const who = el("input", { id: "edit-who", type: "text", maxlength: "200", placeholder: "Not named" });
  who.value = l.who || "";
  const kind = el("select", { id: "edit-kind" }, el("option", { value: "duty" }, "Obligation"), el("option", { value: "permission" }, "Permission or benefit"));
  kind.value = l.kind;
  return el(
    "form",
    {
      class: "line-form",
      onsubmit: (e) => {
        e.preventDefault();
        review(d, l.id, { verdict: "confirmed", requirement: requirement.value, who: who.value.trim() || null, deadline: deadline.value.trim() || null, kind: kind.value, ...(now ? { useReplacement: true } : {}) });
      },
      onkeydown: (e) => e.key === "Escape" && edit(null),
    },
    el("label", { for: "edit-requirement" }, "What must be done"),
    requirement,
    el("label", { for: "edit-who" }, "Who"),
    who,
    el("label", { for: "edit-deadline" }, "Deadline, in the document’s words"),
    deadline,
    el("label", { for: "edit-kind" }, "Kind"),
    kind,
    el("div", { class: "row" }, el("button", { type: "submit", class: "button" }, "Save as checked"), el("button", { type: "button", class: "link", onclick: () => edit(null) }, "Cancel")),
  );
}

const review = (d, id, decision) =>
  decide(id, "/admin/obligations/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: d.source, id, ...decision }) });
const undoReview = (d, id) => decide(id, `/admin/obligations/review?${new URLSearchParams({ source: d.source, id })}`, { method: "DELETE" });

async function decide(id, path, init) {
  try {
    const res = await api(path, init);
    const body = await res.json();
    if (!res.ok) {
      $("duties-run").replaceChildren(errorBox(describeError(body)));
      return $("duties-run").scrollIntoView({ block: "center" });
    }
    renderRun(duties.run); // clears an earlier error
    duties.documents = duties.documents.map((x) => (x.source === body.document.source ? body.document : x));
    editing = null;
    const sheetAt = duties.documents.filter((x) => x.state !== "unread").findIndex((x) => x.source === body.document.source);
    renderDuties();
    // Keep the keyboard where the work is: on the line, or on its document when the line moved away.
    const row = lineNode(id);
    const target = row && !row.closest("details:not([open])") ? row : document.querySelectorAll("#duties-list > .sheet")[sheetAt];
    if (target) {
      target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
    }
  } catch (err) {
    if (err.message !== "unauthorized") $("duties-run").replaceChildren(errorBox("Could not reach the server."));
  }
}

for (const id of ["duties-text", "duties-doc", "duties-deadline", "duties-binding", "duties-flagged", "duties-open"]) $(id).addEventListener("input", renderDuties);

$("duties-csv").addEventListener("click", async () => {
  const res = await api("/obligations?format=csv");
  if (res.ok) save(await res.blob(), "obligations.csv");
});

// ------------------------------------------------------------ audit (admin)

const AUDIT_STATUS = {
  answered: ["ok", "Answered"],
  insufficient_context: ["no", "Not in the documents"],
  needs_clarification: ["ask", "Asked which one"],
  error: ["bad", "Error"],
  ok: ["ok", "Passed checks"],
  incomplete: ["ask", "Incomplete"],
  invalid: ["bad", "Needs review"],
};

$("audit-form").addEventListener("submit", (e) => {
  e.preventDefault();
  loadAudit();
});

async function loadAudit() {
  const q = new URLSearchParams({ since: $("audit-since").value, until: $("audit-until").value, limit: "200" });
  if ($("audit-type").value) q.set("type", $("audit-type").value);
  if ($("audit-status").value) q.set("status", $("audit-status").value);
  $("auditlist").replaceChildren(el("p", { class: "quiet small" }, "Loading…"));
  try {
    const res = await api(`/admin/audit?${q}`);
    const body = await res.json();
    if (!res.ok) return $("auditlist").replaceChildren(errorBox(describeError(body)));
    if (body.mode === "off") return $("auditlist").replaceChildren(el("p", {}, "The audit log is turned off on this server (AUDIT_LOG_CONTENT=off)."));
    if (!body.records.length) return $("auditlist").replaceChildren(el("p", { class: "quiet" }, "No entries for these filters."));
    $("auditlist").replaceChildren(
      el("p", { class: "small quiet note" }, `${plural(body.count, "entry", "entries")}, newest first${body.mode === "hashed" ? ". Text is stored as hashes on this server." : ""}`),
      el("ol", { class: "audit" }, ...body.records.map(renderAuditRecord)),
    );
  } catch (err) {
    if (err.message !== "unauthorized") $("auditlist").replaceChildren(errorBox("Could not reach the server."));
  }
}

function renderAuditRecord(r) {
  let what;
  let outcome = AUDIT_STATUS[r.status] || ["", r.status];
  let detail = [];
  const bad = (text, words) => el("div", {}, tag("bad", text), " ", words);
  if (r.type === "qa") {
    what = r.content === "hashed" ? "Question (stored as a hash)" : r.question;
    if (r.status === "answered" && (r.rejectedCitations.length || (r.unsupportedClaims || []).length)) outcome = ["bad", "Answered, flagged"];
    const readable = r.content !== "hashed";
    detail = [
      r.answer ? el("p", {}, r.answer) : null,
      ...r.citations.map((c) => el("div", {}, locator(c.source, c.section), quote(c.quote, readable))),
      ...r.rejectedCitations.map((c) => el("div", {}, tag("bad", c.problem === "quote_too_short" ? "Quote too short" : c.problem === "unknown_chunk" ? "Unknown source" : "Quote rejected"), quote(c.quote, false))),
      ...(r.unsupportedClaims || []).map((u) => bad("Not in the quotes", `${u.sentence} (${u.reason === "number" ? "" : "“not” claim: "}${u.detail})`)),
      r.clarifyingQuestion ? el("p", {}, `Asked back: ${r.clarifyingQuestion}`) : null,
      r.declineReason ? el("p", {}, `Declined: ${r.declineReason}`) : null,
    ];
  } else if (r.type === "extract") {
    what = `Extraction, ${r.kind}: ${r.file ? r.file.name : "text input"}`;
    detail = [el("p", { class: "small" }, plural(r.attempts, "attempt")), ...r.issues.map((i) => el("p", { class: "small problem" }, i))];
  } else if (r.type === "record") {
    what = r.action === "delete" ? `Saved record deleted: ${r.file}` : `Value ${{ confirm: "confirmed", correct: "corrected", undo: "change undone" }[r.action]}: ${r.field}, ${r.file}`;
    outcome = null;
    const value = (v) => v ?? "(empty)";
    detail = [
      r.reason ? el("p", {}, "The document it was read from was deleted for good.") : null,
      r.field && r.content !== "hashed" ? el("p", {}, r.action === "confirm" ? value(r.to) : `${value(r.from)} → ${value(r.to)}`) : null,
      el("p", { class: "loc" }, `${r.kind}, read in trace ${r.extractionTraceId}`),
    ];
  } else if (r.type === "register") {
    what = `Obligation ${{ confirm: "confirmed", remove: "removed", undo: "decision undone" }[r.action]}: ${r.source}`;
    outcome = null;
    detail = r.content === "hashed" ? [] : [el("p", {}, r.requirement), r.who ? el("p", { class: "small" }, `Who: ${r.who}`) : null, r.deadline ? el("p", { class: "small" }, `Deadline: ${r.deadline}`) : null, quote(r.quote, false)];
  } else {
    what = `Document ${r.action}: ${r.source}`;
    // A document change has no check to pass: only a failure gets a tag.
    outcome = r.status === "error" ? AUDIT_STATUS.error : null;
  }
  if (r.error) detail.push(el("p", { class: "small problem" }, `${r.error.code}: ${r.error.message}`));
  return el(
    "li",
    {},
    el(
      "details",
      {},
      el("summary", {}, el("time", { datetime: r.at }, new Date(r.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })), el("span", { class: "quiet" }, r.userId), el("span", { class: "what" }, what), outcome ? tag(...outcome) : null),
      el(
        "div",
        { class: "detail" },
        ...detail,
        el("p", { class: "loc" }, `trace ${r.traceId}, ${r.latencyMs} ms${r.reusedFrom ? `, repeats the answer of trace ${r.reusedFrom}` : ""}`),
      ),
    ),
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
          { class: "set" },
          el(
            "div",
            { class: "head" },
            el("h3", {}, setName(d.id)),
            el(
              "div",
              {},
              el("button", { type: "button", class: "link", disabled: running ? "" : null, onclick: () => startEval(d.id, "retrieval-only") }, "Check search (fast)"),
              el("button", { type: "button", class: "link", disabled: running ? "" : null, onclick: () => startEval(d.id, "full") }, "Full check (slow)"),
            ),
          ),
          el("p", { class: "small quiet" }, plural(d.cases, "case")),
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

/** Always the count, never a lone percentage. */
const passed = (s) => (typeof s.passRate === "number" ? `${Math.round(s.passRate * s.cases)} / ${s.cases}` : "–");
const setName = (id) => (id === "dataset.jsonl" ? "Main test set" : id);
const MODE = { "retrieval-only": "Search only", full: "Full" };

function renderHistory(list) {
  if (!list.length) return el("p", { class: "small quiet" }, "No runs yet.");
  return el(
    "table",
    { class: "plain" },
    el("thead", {}, el("tr", {}, el("th", {}, "Run"), el("th", {}, "Check"), el("th", {}, "Passed"), el("th", {}, "Passed before, fail now"))),
    el(
      "tbody",
      {},
      ...list.map((h) =>
        el(
          "tr",
          {},
          el("td", { class: "num" }, runTime(h.file)),
          el("td", {}, h.summary ? MODE[h.summary.mode] || h.summary.mode : "–"),
          el("td", { class: "num", "data-label": "Passed" }, h.summary ? passed(h.summary) : "–"),
          el("td", { class: h.regressions ? "problem" : "", "data-label": "Passed before, fail now" }, h.regressions === null ? "no baseline" : String(h.regressions)),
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
  const failed = job.status === "failed";
  const running = job.status === "running";
  return el(
    "div",
    { class: "sheet", ...(running ? {} : { "data-state": failed || (broken && broken.length) ? "bad" : "ok" }) },
    el(
      "div",
      { class: "head" },
      el("strong", {}, `${setName(job.dataset)}, ${(MODE[job.mode] || job.mode).toLowerCase()}`),
      running ? tag("", `Running since ${new Date(job.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`) : failed ? tag("bad", `Stopped, exit code ${job.exitCode}`) : tag(broken && broken.length ? "bad" : "ok", `${s ? passed(s) : ""} passed`),
    ),
    broken ? el("p", { class: broken.length ? "problem" : "" }, broken.length ? `Passed in the baseline, fail now: ${broken.join(", ")}` : "No case that passed in the baseline fails now.") : null,
    el("pre", {}, (job.output || []).slice(-40).join("\n")),
  );
}

const RECORD_STATE = { ok: ["ok", "Passed checks"], incomplete: ["ask", "Incomplete"], invalid: ["bad", "Needs review"], error: ["bad", "Failed"] };

/** Values whose quote is real but doesn't say them word for word. */
const byPerson = (result) => (result.fields || []).some((f) => f.person);
const toCompare = (result) => (result.fields || []).filter((f) => f.compare).length;

function renderRecord({ id, file, result, savedAt, notSaved }, item) {
  const [state, words] = recordState(result.status, toCompare(result), byPerson(result));
  const head = el("div", { class: "head" }, el("p", { class: "loc" }, file), tag(state, words));
  if (result.status === "error") return sheet(state, head, el("p", {}, describeError(result)));
  const issues = result.status === "invalid" && !result.fields ? result.issues : [];
  const loose = issues.filter((i) => !Object.keys(result.data || {}).some((name) => issueOf(i, name)));
  const why =
    result.status === "incomplete"
      ? el("p", { class: "small" }, "Required but not found: ", el("code", {}, result.missing.join(", ")))
      : loose.length
        ? el("ul", { class: "small problem" }, ...loose.map((i) => el("li", {}, i)))
        : null;
  const rows = result.fields ? fieldRows(result.data, result.fields, item) : policyRows(result.data, result.status === "ok", issues);
  const node = sheet(
    state,
    head,
    notSaved ? el("p", { class: "small problem" }, "This record could not be saved on the server, so it can’t be corrected here. Download it before you leave the page.") : null,
    savedAt ? el("p", { class: "small quiet" }, `Read ${when(savedAt)}`) : null,
    result.attempts > 1 ? el("p", { class: "small quiet" }, `The first version failed its checks; this is attempt ${result.attempts}.`) : null,
    why,
    el("table", { class: "record" }, el("thead", {}, el("tr", {}, el("th", {}, "Field"), el("th", {}, "Value"), el("th", {}, "Check"))), el("tbody", {}, ...rows)),
  );
  node.setAttribute("data-record", id || "");
  return node;
}

const isEmpty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

/** Field-based records: each value with its quote and its own check result (src/extraction/fields.ts). */
function fieldRows(data, report, item) {
  return report.map((f) => {
    const { value, evidence } = data[f.name] || {};
    const passedCheck = f.status === "ok";
    const quotes = isEmpty(evidence) ? [] : [].concat(evidence);
    const editing = records.editing === `${item}/${f.name}`;
    const was = f.person === "corrected" ? el("p", { class: "small quiet" }, isEmpty(f.was) ? "The model found nothing." : `The model had: ${[].concat(f.was).join("; ")}`) : null;
    return el(
      "tr",
      { "data-field": `${item}/${f.name}` },
      el("th", { scope: "row" }, f.name),
      el("td", {}, isEmpty(value) ? el("span", { class: "quiet" }, "Not found") : [].concat(value).join("; "), f.seen ? el("p", { class: "small" }, `Also in the document, not used: ${f.seen.join("; ")}. Check whether it belongs here.`) : null, ...(isEmpty(value) ? [] : quotes.map((q) => quote(q, passedCheck))), was, editing ? fieldForm(item, f, value) : null, el("div", { class: "form-problem", "aria-live": "polite" })),
      el(
        "td",
        {},
        f.person ? el("p", {}, f.person === "confirmed" ? "Confirmed by you" : isEmpty(value) ? "Left empty by you" : "Corrected by you") : f.compare ? tag("ask", "Compare") : passedCheck ? tag("ok", quotes.length > 1 ? "Quotes match" : "Quote matches") : f.status === "missing" ? tag("ask", "Required") : f.status === "invalid" ? tag("bad", "Check failed") : null,
        f.compare ? el("p", { class: "small" }, "The quote is in the document, but doesn’t say this word for word.") : null,
        ...f.problems.map((p) => el("p", { class: "small problem" }, p)),
        editing || !records.shown[item].id ? null : fieldActions(item, f, value),
      ),
    );
  });
}

/**
 * The policy record. Its checks run on the record as a whole (src/extraction/schemas.ts), so they are only
 * named once it passed: a real date, an email that is in the document, a quote for every obligation. The
 * other fields are held to a format and nothing more, and say so.
 */
const POLICY_CHECKS = { effective_date: "Real date", contact_email: "In the document", obligations: "Quotes match" };

/** "effective_date …" and "obligations[0].evidence …" belong to the field they start with. */
const issueOf = (issue, name) => issue.startsWith(name) && /^\W/.test(issue.slice(name.length));

function policyRows(data, allPassed, issues) {
  return Object.entries(data).map(([name, v]) => {
    let value;
    if (isEmpty(v)) value = el("span", { class: "quiet" }, "Not found");
    else if (Array.isArray(v) && typeof v[0] === "object") {
      value = el(
        "ul",
        {},
        ...v.map((o) => el("li", {}, el("strong", {}, o.requirement), el("p", { class: "due" }, `${o.who ? `who: ${o.who}, ` : ""}deadline: ${o.deadline || "none stated"}`), quote(o.evidence, allPassed))),
      );
    } else value = Array.isArray(v) ? v.join(", ") : String(v);
    const check = POLICY_CHECKS[name];
    const failed = issues.filter((i) => issueOf(i, name));
    return el(
      "tr",
      {},
      el("th", { scope: "row" }, name),
      el("td", {}, value),
      failed.length
        ? el("td", {}, tag("bad", "Check failed"), ...failed.map((i) => el("p", { class: "small problem" }, i)))
        : el("td", {}, isEmpty(v) || !allPassed ? null : check ? tag("ok", check) : el("span", { class: "quiet" }, "Format only")),
    );
  });
}

/** Downloads the records as they are on the page; no second extraction. */
async function download(format) {
  const items = records.shown.map(({ file, result }) => ({ file, result }));
  if (format === "json") return save(new Blob([JSON.stringify(items, null, 2)], { type: "application/json" }), "records.json");
  downloadCsv(async () => {
    const res = await api("/extract/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items, changes: [] }) });
    const body = await res.json();
    if (!res.ok) throw new Error(describeError(body));
    return new Blob([body.csv], { type: "text/csv" });
  });
}

/** Every saved record of one type, or of all. */
const downloadSaved = (kind) =>
  downloadCsv(async () => {
    const res = await api(`/records?${new URLSearchParams({ format: "csv", ...(kind ? { kind } : {}) })}`);
    if (!res.ok) throw new Error(describeError(await res.json()));
    return res.blob();
  }, `${kind || "record"}s.csv`);

async function downloadCsv(make, name = "records.csv") {
  try {
    save(await make(), name);
  } catch (err) {
    if (err.message !== "unauthorized") alert(`The CSV could not be made: ${err instanceof TypeError ? "could not reach the server" : err.message}`);
  }
}

function save(blob, name) {
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
}

// ------------------------------------------------------------ start

if (key) connect().catch((err) => err.message !== "unauthorized" && unreachable());
else signOut();
