// What an organisation adds to the app: members and invites, workspaces and who may open them, who may read a document, its versions and the original
// file, and the security log. Loaded after account.js.
"use strict";

const ROLE_WORDS = {
  viewer: "Viewer: asks questions",
  member: "Member: also reads files into records",
  admin: "Admin: also manages documents, members and access keys",
  owner: "Owner: everything, also exporting and deleting",
};
const isOwner = () => here.org.role === "owner";
/** What this person may give, and take away. */
const roleChoices = () => Object.entries(ROLE_WORDS).filter(([role]) => role !== "owner" || isOwner());

const dateTime = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const sizeOf = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Once, after the workspace has opened: the tabs and fields that only make sense with accounts. */
function setUpOrganization() {
  if (isAdmin) {
    addTab("members", "Members", loadMembers);
    addTab("workspaces", "Workspaces", loadWorkspaces);
    $("audit-type").append(el("option", { value: "security" }, "Security"));
    $("audit-type").addEventListener("change", showAuditFields);
    $("upload-form").querySelector(".fields").after(el("label", { class: "check" }, el("input", { id: "upload-restricted", type: "checkbox" }), " Only for owners and admins, until you choose more people"));
  }
  addTab("settings", "Settings", loadSettings);
}

function addTab(id, words, load) {
  const tab = el("button", { type: "button", role: "tab", id: `tab-${id}`, "aria-controls": id, "aria-selected": "false", onclick: () => selectTab(tab) }, words);
  ON_OPEN[tab.id] = load;
  $("more-tabs").append(tab);
  $("where").before(el("section", { id, role: "tabpanel", "aria-labelledby": tab.id, class: "panel", hidden: "" }));
}

// ------------------------------------------------------------ members

async function loadMembers() {
  const email = field("email", "Email", { type: "email", autocomplete: "off", maxlength: "320" });
  const role = choice("role", "Role", roleChoices(), "member");
  const done = el("div", { "aria-live": "polite" });
  const list = el("div", { class: "out" }, el("p", { class: "quiet small" }, "Loading…"));
  const invite = formOf([email, role], "Send invite", async (v) => {
    fill(done);
    const made = await call("POST", orgPath("/invites"), v);
    email.input.value = "";
    fill(done, made.emailed ? said(`Sent to ${made.email}. The link works until ${day(made.expiresAt)}.`) : said(`The email to ${made.email} could not be sent. Send the invite again later. If that fails too, tell whoever runs KatoDoc.`));
    await showMembers(list, done);
  });
  fill($("members"), el("div", { class: "side" }, el("h2", {}, "Members"), invite, done), list);
  await showMembers(list, done);
}

async function showMembers(list, done) {
  let members;
  let invites;
  try {
    [{ members }, { invites }] = await Promise.all([call("GET", orgPath("/members")), call("GET", orgPath("/invites"))]);
  } catch (err) {
    return fill(list, errorBox(err.message));
  }
  const again = () => showMembers(list, done);
  fill(
    list,
    el(
      "table",
      { class: "plain" },
      el("thead", {}, el("tr", {}, ...["Name", "Role", "Actions"].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...members.map((m) => memberRow(m, done, again))),
    ),
    invites.length ? el("h3", {}, "Invited") : null,
    invites.length
      ? el(
          "table",
          { class: "plain" },
          el("thead", {}, el("tr", {}, ...["Email", "Role", "Actions"].map((h) => el("th", {}, h)))),
          el("tbody", {}, ...invites.map((i) =>
            el("tr", {}, el("td", {}, i.email, el("p", { class: "small quiet" }, `Until ${day(i.expiresAt)}`)), el("td", {}, ROLE_NAME[i.role]), el("td", { class: "actions" }, rowAction("Withdraw", i.email, done, async () => {
              await call("DELETE", orgPath(`/invites/${i.id}`));
              fill(done, said(`The invite for ${i.email} no longer works.`));
              await again();
            })))),
          ),
        )
      : null,
  );
}

/** A blue word in a row. What goes wrong is said where the results of this page are. */
const rowAction = (words, about, done, run) => {
  const button = el("button", { type: "button", class: "link", "aria-label": `${words}: ${about}`, onclick: async () => {
    button.disabled = true;
    try {
      await run();
    } catch (err) {
      if (err.message !== "unauthorized") fill(done, errorBox(err.message));
      done.scrollIntoView({ block: "nearest" });
    }
    button.disabled = false;
  } }, words);
  return button;
};

function memberRow(m, done, again) {
  const me = m.email === here.me.email;
  const mayChange = !me && (isOwner() || m.role !== "owner");
  const select = el("select", { "aria-label": `Role of ${m.name}` }, ...roleChoices().map(([role]) => el("option", { value: role }, ROLE_NAME[role])));
  select.value = m.role;
  // Not at the first change: with the keyboard one passes every role on the way to the right one.
  const saveRole = rowAction("Save role", m.name, done, async () => {
    await call("POST", orgPath(`/members/${encodeURIComponent(m.id)}`), { role: select.value });
    fill(done, said(`${m.name} is now ${ROLE_NAME[select.value].toLowerCase()}.`));
    await again();
  });
  saveRole.hidden = true;
  select.addEventListener("change", () => (saveRole.hidden = select.value === m.role));
  return el(
    "tr",
    {},
    el("td", {}, el("strong", {}, m.name), me ? " (you)" : "", el("p", { class: "loc" }, m.email), m.secondFactor ? null : el("p", { class: "small" }, "No second factor")),
    el("td", {}, mayChange ? select : ROLE_NAME[m.role], mayChange ? saveRole : null),
    el("td", { class: "actions" }, mayChange ? rowAction("Remove", m.name, done, async () => {
      if (!confirm(`Remove ${m.name} from ${here.org.name}? They lose access at once.`)) return;
      const { keysToReview } = await call("DELETE", orgPath(`/members/${encodeURIComponent(m.id)}`));
      fill(done, said(`${m.name} is removed.`), keysToReview.length ? said(`They made access keys that still work: ${keysToReview.map((k) => k.label).join(", ")}. Revoke them in Settings if ${m.name} may have a copy.`) : null);
      await again();
    }) : null),
  );
}

// ------------------------------------------------------------ who may open or read something

const isManager = (m) => m.role === "owner" || m.role === "admin";
/**
 * Everybody, or chosen people. Owners and admins aren't in the list: nothing is closed to them. `restricted`: as it is
 * now; left out, it has to be chosen.
 */
function accessFields({ question, everybody, people, restricted, chosen }) {
  const name = `access-${++fieldCount}`;
  const radio = (value, words, on) => el("label", { class: "check" }, el("input", { type: "radio", name, value, required: "", ...(on && { checked: "" }) }), ` ${words}`);
  const list = el("fieldset", { class: "people" }, el("legend", {}, "People"), ...people.map((m) => el("label", { class: "check" }, el("input", { type: "checkbox", value: m.id, ...(chosen.some((c) => c.id === m.id) && { checked: "" }) }), ` ${m.name}`)));
  const ways = el("fieldset", {}, el("legend", {}, question), radio("all", everybody, restricted === false), radio("some", people.length ? "Owners, admins and chosen people" : "Only owners and admins", restricted));
  const isRestricted = () => ways.querySelector(":checked")?.value === "some";
  const show = () => (list.hidden = !isRestricted() || !people.length);
  ways.addEventListener("change", show);
  show();
  return { nodes: [ways, list], isRestricted, people: () => [...list.querySelectorAll(":checked")].map((c) => c.value) };
}
const onlyFor = (people) => (people.length ? `Owners, admins and ${people.map((p) => p.name).join(", ")}` : "Only owners and admins");

// ------------------------------------------------------------ workspaces

async function loadWorkspaces() {
  const panel = $("workspaces");
  const done = el("div", { "aria-live": "polite" });
  const side = el("div", { class: "side" }, el("h2", {}, "Workspaces"), el("p", { class: "quiet" }, "One for each client or matter, with its own documents and answers."), done);
  const list = el("div", { class: "out" }, el("p", { class: "quiet small" }, "Loading…"));
  fill(panel, side, list);
  await showWorkspaces(list, done);
}

/** `then`: the address of the one just saved, to go on from there with the keyboard. */
async function showWorkspaces(list, done, then) {
  let workspaces;
  let members;
  try {
    [{ workspaces }, { members }] = await Promise.all([call("GET", orgPath("/workspaces")), call("GET", orgPath("/members"))]);
  } catch (err) {
    return fill(list, errorBox(err.message));
  }
  const people = members.filter((m) => !isManager(m));
  const saved = async (words, address) => {
    await renewSwitcher();
    fill(done, said(words));
    await showWorkspaces(list, done, address);
  };
  fill(
    list,
    el("ul", { class: "settings" }, setting("New workspace", workspaceForm({ name: "", people: [] }, people, "Create workspace", async (v) => {
      const made = await call("POST", orgPath("/workspaces"), v);
      await saved(`${made.name} is ready.`, made.address);
    })), ...workspaces.sort(byName).map((w) => workspaceRow(w, people, saved))),
  );
  if (then) list.querySelector(`[data-workspace="${then}"] summary`)?.focus();
}

function workspaceRow(w, people, saved) {
  const chosen = w.people.filter((p) => people.some((m) => m.id === p.id));
  const row = setting(
    w.name,
    workspaceForm(w, people, "Save", async (v) => {
      await call("POST", orgPath(`/workspaces/${encodeURIComponent(w.address)}`), v);
      await saved(`${v.name} is saved.`, w.address);
    }),
  );
  row.dataset.workspace = w.address;
  row.className = "workspace";
  row.querySelector("summary").append(" ", el("span", { class: "small quiet" }, w.access === "restricted" ? onlyFor(chosen) : `Everybody in ${here.org.name}`));
  row.append(w.address === here.workspace.address ? el("p", { class: "small quiet" }, "You are here") : el("button", { type: "button", class: "link", "aria-label": `Open ${w.name}`, onclick: () => {
    if (!mayLeave()) return;
    closeRecords();
    leaveFor(addressOf(here.org.address, w.address, "documents"));
  } }, "Open"));
  return row;
}

function workspaceForm(w, people, button, send) {
  const name = field("name", "Name", { maxlength: "100", autocomplete: "off", value: w.name });
  const access = accessFields({ question: "Who may open it", everybody: `Everybody in ${here.org.name}`, people, chosen: w.people, ...(w.access && { restricted: w.access === "restricted" }) });
  const form = formOf([name], button, ({ name }) => send(access.isRestricted() ? { name, access: "restricted", people: access.people() } : { name, access: "organization" }));
  name.node.after(...access.nodes);
  return form;
}

// ------------------------------------------------------------ documents

/** Saves the original file. The link works for a minute, and only for this person. */
const downloadAction = (source) =>
  el("button", { type: "button", class: "link", "aria-label": `Download ${source}`, onclick: async () => {
    try {
      const res = await api("/documents/link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source }) });
      const body = await res.json();
      if (!res.ok) throw new Error(describeError(body));
      saveFrom(base + body.path);
    } catch (err) {
      if (err.message === "unauthorized") return;
      $("upload-result").replaceChildren(errorBox(err instanceof TypeError ? "Could not reach the server." : err.message));
      showResult();
    }
  } }, "Download");
function saveFrom(href) {
  const a = el("a", { href, download: "" });
  document.body.append(a);
  a.click();
  a.remove();
}

/** Under a document's name: where it comes from, what was done to it, and who may read it. */
function documentDetails(f) {
  const by = (v) => [`${v.uploadedBy || "Somebody no longer known"}, ${dateTime(v.uploadedAt)}`, v.bytes ? sizeOf(v.bytes) : null].filter(Boolean).join(", ");
  const earlier = (f.previousVersions || []).filter((v) => v.uploadedAt);
  const access = isAdmin ? el("div", {}) : null;
  return el(
    "div",
    {},
    f.access === "restricted" ? el("p", { class: "small" }, "Only for chosen people") : null,
    el(
      "details",
      { ontoggle: (e) => e.target.open && access && !access.childElementCount && showAccess(f.source, access) },
      el("summary", {}, "Details"),
      el(
        "div",
        { class: "detail small" },
        f.uploadedAt ? el("p", {}, `Added by ${by(f)}`) : null,
        ...earlier.map((v) => el("p", {}, `Version ${v.version}: ${by(v)}`)),
        el("p", {}, f.scan ? `Checked for malware on ${dateTime(f.scan.at)}` : "Not checked for malware"),
        f.redacted.length ? el("p", {}, `Taken out before reading: ${f.redacted.map((r) => `${r.kind} (${r.count})`).join(", ")}. The original file still has it.`) : null,
        access,
      ),
    ),
  );
}

/** Owners and admins aren't in the list: they manage the documents, and read all of them. */
async function showAccess(source, box) {
  fill(box, el("p", { class: "quiet" }, "Loading…"));
  try {
    const [res, { members }, { workspaces }] = await Promise.all([api(`/admin/documents/access?${new URLSearchParams({ source })}`), call("GET", orgPath("/members")), call("GET", orgPath("/workspaces"))]);
    const now = await res.json();
    if (!res.ok) throw new Error(describeError(now));
    // Whoever can't open the workspace couldn't read the document either.
    const place = workspaces.find((w) => w.address === here.workspace.address);
    const people = members.filter((m) => !isManager(m) && (place?.access !== "restricted" || place.people.some((p) => p.id === m.id)));
    const access = accessFields({ question: "Who may read it", everybody: "Everybody in this workspace", people, restricted: now.access === "restricted", chosen: now.readers });
    const form = formOf([], "Save", async () => {
      const answer = await api("/admin/documents/access", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(access.isRestricted() ? { source, access: "restricted", readers: access.people() } : { source, access: "workspace" }) });
      const body = await answer.json();
      if (!answer.ok) throw new Error(describeError(body));
      $("upload-result").replaceChildren(el("p", { class: "small" }, `${source}: ${body.access === "workspace" ? "everybody in this workspace can read it." : body.readers.length ? `only owners, admins and ${body.readers.map((r) => r.name).join(", ")} can read it.` : "only owners and admins can read it."}`));
      await loadDocuments();
      showResult();
    });
    form.prepend(...access.nodes);
    fill(box, form);
  } catch (err) {
    if (err.message !== "unauthorized") fill(box, el("p", { class: "problem" }, err.message));
  }
}

/** Uploaded, but no answer uses them. */
const notUsed = (files, action) => [
  el("h3", {}, "Not used for answers"),
  el(
    "table",
    { class: "plain" },
    el("thead", {}, el("tr", {}, ...["Document", "Why", ...(isAdmin ? ["Actions"] : [])].map((h) => el("th", {}, h)))),
    el("tbody", {}, ...files.map((f) =>
      el(
        "tr",
        {},
        el("td", {}, el("strong", {}, f.source), f.uploadedAt ? el("p", { class: "small quiet" }, `Added by ${f.uploadedBy || "somebody no longer known"}, ${dateTime(f.uploadedAt)}`) : null),
        el("td", {}, f.status === "indexing" ? "Being read" : tag("bad", "Could not be read")),
        isAdmin ? el("td", { class: "actions" }, replaceAction(f.source), action("Delete", f.source)) : null,
      ),
    )),
  ),
  isAdmin && files.some((f) => f.status !== "indexing")
    ? press("Try to read them again", async () => {
        const res = await api("/admin/reindex", { method: "POST" });
        const failed = res.ok ? null : describeError(await res.json());
        await Promise.all([loadDocuments(), refreshState()]);
        $("upload-result").replaceChildren(failed ? errorBox(failed) : el("p", { class: "small" }, "They are read now, and answers use them."));
        showResult();
      })
    : null,
];

// ------------------------------------------------------------ the security log

/** Dates and outcomes are for questions and records. */
function showAuditFields() {
  const security = $("audit-type").value === "security";
  for (const id of ["audit-since", "audit-until", "audit-status"]) {
    $(id).parentElement.hidden = security;
    $(id).required = !security && id !== "audit-status";
  }
}

/** The log says "questions=90 records=default". */
const KEPT_WORDS = { questions: "questions", records: "records", securityLog: "security log" };
const keptWords = (text) =>
  text.split(" ").map((part) => part.split("=")).map(([what, days]) => `${KEPT_WORDS[what] || what} ${days === "default" ? "as the server is set" : `${days} days`}`).join(", ");

const LOG_WORDS = {
  "person.sign_in": (r, e) => (e.outcome === "refused" ? "Wrong password" : "Signed in"),
  "person.password_right": () => "Right password, asked for the code",
  "person.change_password": () => "Changed their password",
  "person.reset_password": () => "Set a new password with an emailed link",
  "person.add_second_factor": () => "Turned on their second factor",
  "person.remove_second_factor": () => "Turned off their second factor",
  "person.lose_second_factor": (r) => `Removed the lost second factor of ${r}`,
  "person.new_backup_codes": () => "Made new backup codes",
  "member.make_owner": (r) => `Made ${r} an owner`,
  "member.make_admin": (r) => `Made ${r} an admin`,
  "member.make_member": (r) => `Made ${r} a member`,
  "member.make_viewer": (r) => `Made ${r} a viewer`,
  "member.remove": (r) => `Removed ${r}`,
  "member.leave": () => "Left the organisation",
  "invite.create": () => "Sent an invite",
  "invite.accept": () => "Accepted an invite",
  "invite.revoke": () => "Withdrew an invite",
  "api_key.create": () => "Made an access key",
  "api_key.revoke": () => "Revoked an access key",
  "data_key.create": () => "Made the key this organisation’s files are encrypted with",
  "document.upload": (r) => `Uploaded ${r}`,
  "document.download": (r) => `Downloaded ${r}`,
  "document.delete": (r, e) => `Deleted ${e.resource?.name || "a document"}`,
  "document.restrict": (r) => `Chose who may read ${r}`,
  "document.open": (r) => `Let everybody read ${r}`,
  "workspace.create": (r) => `Made the workspace ${r}`,
  "workspace.rename": (r) => `Renamed the workspace now called ${r}`,
  "workspace.restrict": (r) => `Limited ${r} to chosen people`,
  "workspace.open": (r) => `Opened ${r} to everybody in the organisation`,
  "workspace.add_person": (r, e) => `Let ${r} open ${e.resource?.workspace}`,
  "workspace.remove_person": (r, e) => `Took ${r} off the list for ${e.resource?.workspace}`,
  "workspace.redact_personal": () => "Had personal data taken out of documents",
  "workspace.keep_personal": () => "Left personal data in documents",
  "export.start": () => "Asked for an export",
  "export.download": () => "Downloaded an export",
  "organization.create": () => "Made the organisation",
  "organization.set_limit": (r) => `Changed a limit: ${r}`,
  "organization.look_at_usage": () => "Looked at the usage",
  "organization.set_retention": (r) => `Changed how long things are kept: ${keptWords(r)}`,
  "organization.start_deletion": () => "Asked to delete the organisation",
  "organization.stop_deletion": () => "Kept the organisation",
};

async function loadSecurityLog() {
  showAuditFields();
  const list = el("ol", { class: "audit" });
  const checked = el("div", { "aria-live": "polite" });
  const more = el("div", {});
  const next = async (before) => {
    const { entries } = await call("GET", orgPath(`/log?${new URLSearchParams({ limit: "100", ...(before && { before }) })}`));
    list.append(...entries.map(renderLogEntry));
    const last = entries.at(-1);
    fill(more, entries.length === 100 && last.number > 1 ? press("Show older entries", () => next(String(last.number))) : null);
  };
  fill($("auditlist"), el("p", { class: "quiet small" }, "Loading…"));
  try {
    await next();
  } catch (err) {
    return err.message === "unauthorized" ? undefined : fill($("auditlist"), errorBox(err.message));
  }
  fill($("auditlist"), press("Check that nobody has changed the log", async () => {
    const r = await call("GET", orgPath("/log/check"));
    fill(checked, tag(r.intact ? "ok" : "bad", r.intact ? "No entry was changed or removed" : "The log was changed"), r.problem ? el("p", {}, r.problem) : null, el("p", { class: "small quiet" }, r.comparedUpTo ? `Compared with the copy kept outside the database, up to ${dateTime(r.comparedUpTo)}.` : "There is no copy outside the database to compare with yet. It is made once a day."));
  }), checked, list, more);
}

function renderLogEntry(e) {
  const about = e.resource ? e.resource.name || (/^(user|workspace_person)$/.test(e.resource.type) ? "somebody no longer known" : e.resource.type === "document" ? "a document that is gone" : e.resource.id) : "";
  const by = e.actor.name || { operator: "Whoever runs KatoDoc", system: "KatoDoc" }[e.actor.type] || "Somebody no longer known";
  const words = LOG_WORDS[e.action] ? LOG_WORDS[e.action](about, e) : e.action;
  return el(
    "li",
    {},
    el(
      "details",
      {},
      el("summary", {}, el("time", { datetime: e.at }, dateTime(e.at)), el("span", { class: "quiet" }, by), el("span", { class: "what" }, words), e.outcome === "ok" ? null : tag("bad", e.outcome === "refused" ? "Refused" : "Failed")),
      el("div", { class: "detail" }, e.ip ? el("p", { class: "loc" }, `From ${e.ip}`) : null, e.userAgent ? el("p", { class: "loc" }, e.userAgent) : null, el("p", { class: "loc" }, `Entry ${e.number}, ${e.action}`)),
    ),
  );
}
