// The Settings tab: one's own account for everybody, how this workspace treats documents, and what owners and admins
// decide for the organisation. Loaded after organization.js.
"use strict";

/** One line that opens to its form. */
function setting(words, ...children) {
  return el("li", {}, el("details", {}, el("summary", {}, words), el("div", { class: "detail" }, ...children)));
}
/** The same, asked for each time it is opened. `load` gets a way to do that again. */
function lazySetting(words, load) {
  const box = el("div", { class: "detail" });
  const run = async () => {
    fill(box, el("p", { class: "quiet" }, "Loading…"));
    try {
      await load(box, run);
    } catch (err) {
      if (err.message !== "unauthorized") fill(box, el("p", { class: "problem" }, err.message));
    }
  };
  return el("li", {}, el("details", { ontoggle: (e) => e.target.open && run() }, el("summary", {}, words), box));
}
/** Takes the place of a form once it is done. */
const doneNote = (box, ...words) => fill(box, el("p", { role: "status" }, ...words));

async function loadSettings() {
  const panel = $("settings");
  fill(panel, el("div", { class: "side" }, el("h2", {}, "Settings")), el("p", { class: "quiet small" }, "Loading…"));
  let org;
  let now;
  try {
    const [o, res] = await Promise.all([call("GET", orgPath()), api("/status")]);
    [org, now] = [o, await res.json()];
    if (!res.ok) throw new Error(describeError(now));
  } catch (err) {
    if (err.message !== "unauthorized") panel.lastChild.replaceWith(errorBox(err instanceof TypeError ? "Could not reach the server." : err.message));
    return;
  }
  const name = here.org.name;
  const group = (title, ...rows) => el("div", {}, el("h3", {}, title), el("ul", { class: "settings" }, ...rows.filter(Boolean)));
  panel.lastChild.replaceWith(
    el(
      "div",
      { class: "out" },
      group("Your account", passwordSetting(), secondFactorSetting(), elsewhereSetting(), leaveSetting(name)),
      el("div", {}, el("h3", {}, "How documents are kept"), protection(now, org.daysKept)),
      isAdmin ? group(name, personalSetting(now), keysSetting(), usageSetting(), isOwner() ? retentionSetting(now) : null, isOwner() ? exportSetting() : null, isOwner() ? deleteSetting(name) : null) : null,
    ),
  );
}

// ------------------------------------------------------------ one's own account

function passwordSetting() {
  const box = el("div", {});
  box.append(formOf([passwordField("current", "Password now"), newPassword("new", "New password")], "Change password", async (v) => {
    await call("POST", "/me/password", v);
    doneNote(box, "Your password is changed. You are signed out everywhere else.");
  }));
  return setting("Password", box);
}

function secondFactorSetting() {
  const box = el("div", { class: "steps" });
  const { me } = here;
  const reload = () => {
    me.secondFactor = !me.secondFactor;
    return loadSettings();
  };
  if (!me.secondFactor) {
    box.append(said("Signing in then also asks for a code from your phone."), secondFactorSteps(reload));
    return setting("Second factor: off", box);
  }
  const codes = el("div", {});
  codes.append(formOf([passwordField()], "Make new backup codes", async (v) => {
    const { backupCodes } = await call("POST", "/me/backup-codes", v);
    fill(codes, backupCodesNote(backupCodes, () => doneNote(codes, "The old backup codes no longer work.")));
  }));
  box.append(codes);
  const needed = me.organizations.filter((o) => o.role === "owner" || o.role === "admin");
  box.append(
    el(
      "details",
      {},
      el("summary", {}, "Turn off, or move to another phone"),
      said("Turn it off here, then set it up again on the other phone.", needed.length ? ` Until then you can’t open ${needed.map((o) => o.name).join(", ")}.` : ""),
      formOf([passwordField(), codeField("Code from the app, or a backup code")], "Turn off", async (v) => {
        await call("POST", "/me/second-factor/remove", v);
        if (needed.length) return leaveFor(location.hash);
        await reload();
      }),
    ),
  );
  return setting("Second factor: on", box);
}

const elsewhereSetting = () =>
  setting("Sign out everywhere", said("Ends your sign-in on every device, this one too."), press("Sign out everywhere", async () => {
    if (!mayLeave()) return;
    await call("POST", "/me/sign-out-everywhere");
    closeRecords();
    leaveFor("", "You are signed out everywhere.");
  }));

const leaveSetting = (name) =>
  setting(`Leave ${name}`, said("You lose access at once. To come back you need a new invite."), press(`Leave ${name}`, async () => {
    if (!mayLeave() || !confirm(`Leave ${name}?`)) return;
    await call("POST", orgPath("/leave"));
    closeRecords();
    leaveFor("", `You have left ${name}.`);
  }));

// ------------------------------------------------------------ how documents are kept

/** Only what the server reports about itself. */
function protection(now, kept) {
  const days = (n, forever = "Until somebody deletes them") => (n ? plural(n, "day") : forever);
  const taken = (on) => (on ? "Taken out before anything reads the text" : "Left in");
  const rows = [
    ["Stored files", now.encrypted ? "Encrypted. The key is on the server." : "Not encrypted"],
    ["Read by", now.dataLocation.mode === "cloud" ? now.dataLocation.processors.join(", ") : `${now.llm.model}, no outside AI service`],
    ["Malware", now.scanner === "none" ? "Files are not checked" : "Every file is checked before it is stored"],
    ["Passwords and keys in documents", taken(now.redaction.secrets)],
    ["Personal data in documents", taken(now.redaction.personal)],
    ["Questions and answers", days(kept.questions, "Until the organisation is deleted")],
    ["Records", days(kept.records)],
    ["Security log", days(kept.securityLog, "Until the organisation is deleted")],
  ];
  return el(
    "div",
    { id: "protection" },
    el("dl", { class: "facts" }, ...rows.map(([what, how]) => el("div", {}, el("dt", {}, what), el("dd", {}, how)))),
    el("p", { class: "small quiet" }, "While KatoDoc works, document text is in the server’s memory. Whoever runs the server and holds the key can technically read it. This is not end-to-end encryption."),
  );
}

// ------------------------------------------------------------ the organisation

function personalSetting(now) {
  const { personal } = now.redaction;
  const box = el("div", {});
  const change = async () => {
    const res = await api("/admin/redaction", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ personal: !personal }) });
    const body = await res.json();
    if (!res.ok) throw new Error(describeError(body));
    await loadSettings();
  };
  box.append(
    said(personal ? "Taken out: email addresses, phone numbers, bank accounts and payment cards. Answers can’t quote them." : "Email addresses, phone numbers, bank accounts and payment cards can be taken out before anything reads the text. Names and addresses stay, and some numbers can be missed."),
    said("This is for the whole workspace. Every document is read again, which can take a while. The original files don’t change."),
    press(personal ? "Leave personal data in" : "Take personal data out", change),
  );
  return setting("Personal data in documents", box);
}

const keysSetting = () =>
  lazySetting("Access keys for programs", async (box, again) => {
    const { keys } = await call("GET", orgPath("/keys"));
    const { workspaces } = here.org;
    const done = el("div", { "aria-live": "polite" });
    const form = formOf(
      [
        field("label", "What uses it", { maxlength: "100", placeholder: "e.g. Intranet search" }),
        ...(workspaces.length > 1 ? [choice("workspace", "Workspace", workspaces.map((w) => [w.address, w.name]), here.workspace.address)] : []),
        choice("role", "Role", ["viewer", "member", "admin"].map((r) => [r, r === "admin" ? "Admin: also manages documents" : ROLE_WORDS[r]]), "viewer"),
        choice("days", "Works for", [["30", "30 days"], ["90", "90 days"], ["365", "a year"], ["730", "two years"]], "90"),
      ],
      "Make a key",
      async (v) => {
        const made = await call("POST", orgPath("/keys"), { workspace: here.workspace.address, ...v, days: Number(v.days) });
        const copied = el("span", { class: "wait", role: "status" });
        await again();
        box.prepend(el("div", { class: "note", role: "status" }, el("p", {}, "This is the key. It is not shown again."), el("p", { class: "secret" }, made.key), el("div", { class: "row" }, wordButton("Copy", () => copyText(made.key, copied)), copied)));
      },
    );
    fill(
      box,
      done,
      keys.length
        ? el(
            "table",
            { class: "plain" },
            el("thead", {}, el("tr", {}, ...["Key", "Role", "Actions"].map((h) => el("th", {}, h)))),
            el("tbody", {}, ...keys.map((k) =>
              el(
                "tr",
                {},
                el("td", {}, el("strong", {}, k.label), el("p", { class: "small quiet" }, `${workspaces.length > 1 ? `${workspaces.find((w) => w.address === k.workspace)?.name || k.workspace}, ` : ""}${new Date(k.expiresAt) > new Date() ? "until" : "ended"} ${day(k.expiresAt)}, ${k.lastUsedAt ? `last used ${day(k.lastUsedAt)}` : "not used yet"}`)),
                el("td", {}, ROLE_NAME[k.role]),
                el("td", { class: "actions" }, rowAction("Revoke", k.label, done, async () => {
                  if (!confirm(`Revoke the key “${k.label}”? The program that uses it stops working at once.`)) return;
                  await call("DELETE", orgPath(`/keys/${k.id}`));
                  await again();
                })),
              ),
            )),
          )
        : null,
      form,
    );
  });
const USAGE_WORDS = { documents: "Documents", stored_bytes: "Stored files, in MB", questions: "Questions this month", extractions: "Files read into records this month", spend_micro_usd: "Paid model use this month, in dollars" };
const usageSetting = () =>
  lazySetting("Limits", async (box) => {
    const { usage } = await call("GET", orgPath("/usage"));
    fill(
      box,
      el("dl", { class: "facts" }, ...usage.map((u) => el("div", {}, el("dt", {}, USAGE_WORDS[u.what] || u.what), el("dd", {}, u.most === null ? `${u.used}, no limit` : `${u.used} of ${u.most}`)))),
      el("p", { class: "small quiet" }, "Whoever runs KatoDoc can change the limits."),
    );
  });

const retentionSetting = (now) =>
  lazySetting("How long things are kept", async (box) => {
    const { daysKept } = await call("GET", orgPath("/usage"));
    const days = (name, label, min) => field(name, label, { type: "number", min: String(min), max: "3650", step: "1", required: null, placeholder: "As the server is set", ...(daysKept[name] && { value: String(daysKept[name]) }) });
    fill(box, said("In days. Leave a field empty to keep things as long as the server does. What is past its time is deleted for good, within a day."), formOf([days("questions", "Questions and answers", 1), days("records", "Records", 1), days("securityLog", "Security log, at least 90 days", 90)], "Save", async (v) => {
      const want = Object.fromEntries(Object.entries(v).map(([k, n]) => [k, n === "" ? null : Number(n)]));
      const shorter = Object.entries(want).some(([k, n]) => n !== null && (daysKept[k] === null || n < daysKept[k]));
      if (shorter && !confirm("Anything older than this is deleted for good. Save?")) return;
      await call("POST", orgPath("/retention"), want);
      doneNote(box, "Saved.");
      const org = await call("GET", orgPath());
      $("protection")?.replaceWith(protection(now, org.daysKept));
    }));
  });

// ------------------------------------------------------------ export and deletion

const EXPORT_WAIT_MS = 2000;
const exportSetting = () =>
  lazySetting("Export everything", async (box) => {
    const show = async () => {
      const { export: last } = await call("GET", orgPath("/exports"));
      const working = last && (last.status === "waiting" || last.status === "running");
      const ready = last && last.status === "ready";
      const ask = async () => {
        await call("POST", orgPath("/exports"));
        await show();
      };
      fill(
        box,
        said("One zip file with every document, question, record, member and log entry. Whoever has it can read all of it."),
        working ? el("p", { role: "status" }, "The export is being made. You can leave this page.") : null,
        ready ? said(`Asked for on ${dateTime(last.askedAt)}, ${sizeOf(last.bytes)}. It can be downloaded until ${dateTime(last.expiresAt)}.`) : null,
        last && last.status === "failed" ? el("p", { class: "problem" }, "The last export failed. Try again. If it fails again, tell whoever runs KatoDoc.") : null,
        ready ? el("button", { type: "button", class: "button", onclick: () => saveFrom(orgPath(`/exports/${last.id}/file`)) }, "Download the export") : null,
        working ? null : press(ready ? "Make a new one" : "Make an export", ask),
      );
      // Only while somebody is looking at it.
      if (working) setTimeout(() => box.isConnected && box.closest("details").open && !$("settings").hidden && show().catch((err) => fill(box, el("p", { class: "problem" }, err.message))), EXPORT_WAIT_MS);
    };
    await show();
  });

function deleteSetting(name) {
  return setting(
    `Delete ${name}`,
    said(`Nobody can open ${name} from the moment you do this. Seven days later its documents, questions, records, members and logs are deleted for good. Until then any owner can sign in and keep it.`),
    said("Backups made before then still hold a copy until they are replaced. A cloud model’s provider keeps what it was sent for as long as its own terms say."),
    said("If you may need anything later, export it first."),
    formOf([field("name", `Type the name: ${name}`, { autocomplete: "off", maxlength: "200" }), passwordField()], `Delete ${name}`, async (v) => {
      if (!mayLeave()) return;
      await call("POST", orgPath("/delete"), v);
      closeRecords();
      leaveFor(""); // the next page says until when it can be kept
    }),
  );
}
