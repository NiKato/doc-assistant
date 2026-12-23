/**
 * The public recorded demo: the app's own page and script, with recorded responses instead of a server.
 * Loaded before app.js, whose functions (ask, loadDuties, loadDocuments, showChanges, refreshState, reusedNote) are used below.
 * Nothing typed here leaves the page: the only request made is for the recording itself.
 */
{
  const load = window.fetch("/demo/recorded.json").then((r) => r.json());
  let changed = false;
  const same = (q) => q.trim().replace(/\s+/g, " ").replace(/[?.!\s]+$/, "").toLowerCase().replaceAll("'", "’");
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
      const hit = now.answers.find((a) => same(a.result.question) === same(question));
      if (hit) return json({ ...hit.result, reused: { answeredAt: hit.answeredAt, seconds: hit.seconds } });
    }
    return json({ code: "RECORDED", message: "This is a recording, so that isn’t possible here." }, 404);
  };

  // The app asks for a key before anything else. There is nothing to protect here.
  sessionStorage.setItem("docassist.key", "recorded-demo");

  document.addEventListener("DOMContentLoaded", async () => {
    const $ = (id) => document.getElementById(id);
    const recording = await load.catch(() => null);
    if (!recording) {
      $("guide-state").textContent = "The recording could not be loaded. Please reload the page.";
      return;
    }

    window.reusedNote = (r) => {
      const p = document.createElement("p");
      p.className = "small quiet after";
      p.textContent = `Recorded ${new Date(r.answeredAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. Writing and checking this took ${r.seconds} seconds on a laptop.`;
      return p;
    };

    /** A question that wasn't recorded gets no answer, and is told which ones were. */
    const notRecorded = () => {
      const box = document.createElement("div");
      box.className = "sheet";
      box.dataset.state = "ask";
      const part = document.createElement("div");
      const text = document.createElement("p");
      text.textContent = "This page only holds the answers to these questions. The installed app answers any question from your own documents, or says it can’t.";
      part.append(text, ...recording.before.answers.map((a) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "link";
        b.textContent = a.result.question;
        b.addEventListener("click", () => put(a.result.question));
        return b;
      }));
      box.append(part);
      $("ask-empty").hidden = true;
      $("answer").replaceChildren(box);
    };
    $("ask-form").addEventListener("submit", (e) => {
      const q = $("question").value;
      if (!q.trim() || recording.before.answers.some((a) => same(a.result.question) === same(q))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      notRecorded();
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
    const first = recording.before.answers[0].result.question;
    /** Says where the visitor is, and offers the step that follows. */
    const steps = ["step-ask", "step-duties", "step-change", "step-again"];
    const done = (id) => {
      const n = steps.indexOf(id) + 1;
      const last = n === steps.length;
      $("next").hidden = false;
      $("next-text").textContent = last ? (changed ? "That’s the demo: the policy changed, and so did the answer." : "That’s the demo.") : `Step ${n} of ${steps.length} done. Next:`;
      $("next-go").hidden = last;
      $("next-end").hidden = !last;
      if (!last) {
        $("next-go").textContent = $(steps[n]).textContent;
        $("next-go").onclick = () => $(steps[n]).click();
      }
    };
    $("step-ask").addEventListener("click", () => (put(first), done("step-ask")));
    $("step-again").addEventListener("click", () => (put(first), done("step-again")));
    $("step-duties").addEventListener("click", () => (list("tab-duties", loadDuties, "duties-list"), done("step-duties")));
    $("step-change").addEventListener("click", async () => {
      changed = !changed;
      $("step-change").textContent = changed ? "Put the old security policy back" : "Replace the security policy with a stricter one";
      $("guide-state").textContent = changed ? "The security policy has been replaced. Answers now come from the new version." : "The old security policy is back.";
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
