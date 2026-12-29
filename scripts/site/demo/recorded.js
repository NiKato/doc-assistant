/**
 * The public recorded demo: the app's own page and script, with recorded responses instead of a server.
 * Loaded after match.js and before app.js, whose functions (ask, renderAnswer, loadDuties, loadDocuments, showChanges, refreshState,
 * reusedNote) are used below.
 * Nothing typed here leaves the page: the only request made is for the recording itself.
 */
{
  const load = window.fetch("/demo/recorded.json").then((r) => r.json());
  let changed = false;
  const matcher = load.then((r) => globalThis.questionMatcher(r.questions)).catch(() => undefined);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  window.fetch = async (path, init = {}) => {
    const url = new URL(path, location.origin);
    const recording = await load;
    const now = changed ? recording.after : recording.before;
    if (url.pathname === "/health") {
      return json({ status: "ok", index: { ok: true, documents: now.documents.files.length }, llm: { ok: true }, role: "user", extractionKinds: ["policy"], samples: { state: "loaded", count: now.documents.files.length } });
    }
    if (url.pathname === "/extract/kinds") return json(recording.kinds);
    if (url.pathname === "/documents") return json(now.documents);
    if (url.pathname === "/obligations") return url.searchParams.get("format") === "csv" ? new Response(now.csv, { headers: { "content-type": "text/csv" } }) : json(now.obligations);
    if (url.pathname === "/ask") {
      const { question } = JSON.parse(init.body);
      const { hit } = (await matcher)(question);
      // Not asked again after the change: the model would have read the same passages (record-questions.ts).
      const a = [now, recording.before].flatMap((r) => r.answers).find((x) => x.result.question === hit);
      if (a) return json({ ...a.result, inOtherWords: a.result.question !== question, reused: { answeredAt: a.answeredAt, seconds: a.seconds } });
    }
    return json({ code: "RECORDED", message: "This is a recording, so that isn’t possible here." }, 404);
  };

  // The app asks for a key before anything else. There is nothing to protect here.
  sessionStorage.setItem("docassist.key", "recorded-demo");

  document.addEventListener("DOMContentLoaded", async () => {
    const $ = (id) => document.getElementById(id);
    const recording = await load.catch(() => null);
    const match = await matcher;
    if (!recording || !match) {
      $("guide-state").textContent = "The recording could not be loaded. Please reload the page.";
      return;
    }

    window.reusedNote = (r) => {
      const p = document.createElement("p");
      p.className = "small quiet after";
      p.textContent = `Recorded. Writing this took ${r.seconds} seconds on a laptop.`;
      return p;
    };

    /** The answer belongs to the recorded question, so that one is shown above it if it was asked in other words. */
    const plainAnswer = window.renderAnswer;
    window.renderAnswer = (r) => {
      const sheet = plainAnswer(r);
      if (r.inOtherWords) {
        const p = document.createElement("p");
        p.className = "quiet";
        p.textContent = `Recorded question: ${r.question}`;
        sheet.prepend(p);
      }
      return sheet;
    };

    /** A question that wasn't recorded gets no answer, but the closest ones that were, and a list of them all. */
    const notRecorded = (close) => {
      const box = document.createElement("div");
      box.className = "sheet";
      box.dataset.state = "ask";
      const part = document.createElement("div");
      const text = document.createElement("p");
      text.textContent = close.length ? "This recording has no answer to that. It does answer:" : "This recording has no answer to that.";
      const links = (questions) => {
        const list = document.createElement("div");
        list.className = "questions";
        list.append(...questions.map((q) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "link";
          b.textContent = q;
          b.addEventListener("click", () => put(q));
          return b;
        }));
        return list;
      };
      const all = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "All recorded questions";
      all.open = !close.length;
      all.append(summary, links(recording.questions.map((q) => q.question)));
      part.append(text, ...(close.length ? [links(close)] : []), all);
      box.append(part);
      $("ask-empty").hidden = true;
      $("answer").replaceChildren(box);
    };
    $("ask-form").addEventListener("submit", (e) => {
      const q = $("question").value;
      if (!q.trim()) return;
      const { hit, close } = match(q);
      if (hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      notRecorded(close);
    }, { capture: true });

    const open = (tab) => $(tab).getAttribute("aria-selected") === "true" || $(tab).click();
    /** Only once it is there: the result, or the whole section if that shows the result too. */
    const bring = (id) => {
      document.querySelector(".tabs").scrollIntoView({ block: "start" });
      if ($(id).getBoundingClientRect().top > innerHeight / 3) $(id).scrollIntoView({ block: "start" });
    };
    const put = async (question) => {
      open("tab-ask");
      $("question").value = question;
      await ask(question);
      bring("answer");
    };
    const list = async (tab, load, id) => {
      open(tab);
      await load();
      bring(id);
    };
    /** The question whose answer the policy change alters: asked before it and again after it. */
    const first = recording.before.answers.find((a) => (a.result.citations || []).some((c) => c.source === recording.changed)).result.question;
    /** Says where the visitor is, and offers the step that follows. */
    const steps = ["step-ask", "step-duties", "step-change", "step-again"];
    const done = (id) => {
      const n = steps.indexOf(id) + 1;
      const last = n === steps.length;
      $("next").hidden = false;
      $("next-go").hidden = last;
      $("next-end").hidden = !last;
      if (!last) {
        $("next-go").textContent = `Next: ${$(steps[n]).textContent.toLowerCase()}`;
        $("next-go").onclick = () => $(steps[n]).click();
      }
    };
    $("step-ask").addEventListener("click", () => (put(first), done("step-ask")));
    $("step-again").addEventListener("click", () => (put(first), done("step-again")));
    $("step-duties").addEventListener("click", () => (list("tab-duties", loadDuties, "duties-list"), done("step-duties")));
    $("step-change").addEventListener("click", async () => {
      changed = !changed;
      $("step-change").textContent = changed ? "Put the old policy back" : "Change the policy";
      $("guide-state").textContent = changed ? "The security policy now says 30 minutes instead of 1 hour." : "The old policy is back.";
      $("answer").replaceChildren();
      $("ask-empty").hidden = false;
      await refreshState();
      if (changed) {
        await showChanges(recording.changed);
        done("step-change");
      } else {
        await list("tab-docs", loadDocuments, "doclist");
        $("next").hidden = true;
      }
    });
  });
}
