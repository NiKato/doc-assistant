// Accounts, on a server for several organisations: signing in, invites, a new password, the second factor, and which
// workspace is open. Loaded after app.js, whose small helpers ($, el, fill, connect, selectTab …) it uses.
"use strict";

const NOTE = "docassist.note";
const PASSWORD_MIN = 12;
const ROLE_NAME = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" };

/** Who is signed in, and where: {me, org, workspace}. Null until a workspace is open. */
let here = null;

// ------------------------------------------------------------ requests and forms

/** A request to the account side of the server. Fails with the server's own words, and its code. */
async function call(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  } catch {
    throw new Error("The app doesn’t answer. Check your connection and try again.");
  }
  const answer = await res.json().catch(() => ({}));
  if (res.ok) return answer;
  if (answer.code === "UNAUTHORIZED" && here) sessionEnded();
  throw Object.assign(new Error(answer.message || "Something went wrong. Try again."), { code: answer.code, status: res.status });
}
const orgPath = (path = "") => `/o/${encodeURIComponent(here.org.address)}${path}`;

let fieldCount = 0;
/** A label with its input. `value` is asked for when the form is sent. */
function field(name, label, props = {}, node = el("input", { type: "text", required: "", ...props })) {
  const id = `field-${++fieldCount}`;
  node.id = id;
  node.name = name;
  return { name, node: el("div", {}, el("label", { for: id }, label), node), input: node, value: () => (node.type === "password" ? node.value : node.value.trim()) };
}
const passwordField = (name = "password", label = "Password", props = {}) => field(name, label, { type: "password", autocomplete: "current-password", maxlength: "128", ...props });
const newPassword = (name = "password", label = "Choose a password") =>
  field(name, `${label}, at least ${PASSWORD_MIN} characters`, { type: "password", autocomplete: "new-password", minlength: String(PASSWORD_MIN), maxlength: "128" });
const codeField = (label = "Code from your authenticator app") => field("code", label, { autocomplete: "one-time-code", inputmode: "text", maxlength: "20", spellcheck: "false", autocapitalize: "off" });
const choice = (name, label, options, value) => {
  const node = el("select", {}, ...options.map(([v, words]) => el("option", { value: v }, words)));
  if (value !== undefined) node.value = value;
  return field(name, label, {}, node);
};

/** A form: what went wrong is under its button, and the button waits for the answer. `send` gets the values. */
function formOf(fields, button, send, ...more) {
  const wrong = el("p", { class: "problem", role: "alert" });
  const press = el("button", { type: "submit", class: "button" }, button);
  return el(
    "form",
    {
      class: "account-form",
      onsubmit: async (e) => {
        e.preventDefault();
        wrong.textContent = "";
        press.disabled = true;
        try {
          await send(Object.fromEntries(fields.map((f) => [f.name, f.value()])), e.target);
        } catch (err) {
          wrong.textContent = err.message;
          for (const f of fields) if (f.input.name === "code") f.input.select();
        } finally {
          press.disabled = false;
        }
      },
    },
    ...fields.map((f) => f.node),
    press,
    wrong,
    ...more,
  );
}
const wordButton = (words, onclick) => el("button", { type: "button", class: "link", onclick }, words);
/** A press that needs no form: waits, and says what went wrong beside it. */
function press(words, send) {
  const wrong = el("p", { class: "problem", role: "alert" });
  const button = wordButton(words, async () => {
    wrong.textContent = "";
    button.disabled = true;
    try {
      await send();
    } catch (err) {
      if (err.message !== "unauthorized") wrong.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
  return el("div", {}, button, wrong);
}
const day = (at) => new Date(at).toLocaleDateString([], { dateStyle: "long" });

// ------------------------------------------------------------ pages before a workspace is open

/** One page of its own, in place of the app. */
function page(title, ...children) {
  $("app").hidden = true;
  $("signin").hidden = false;
  document.title = `${title}, KatoDoc`;
  const heading = el("h2", { tabindex: "-1" }, title);
  fill($("signin"), heading, ...children);
  // The first thing to fill in. Without one, the heading, so that a screen reader says where one is now.
  ($("signin").querySelector("input:not([readonly]), select") || heading).focus();
}
const said = (...words) => el("p", {}, ...words);

/** The password, then the code if this account has a second factor. */
function signInForm(email, then) {
  const box = el("div", {});
  const first = () =>
    formOf(
      [field("email", "Email", { type: "email", autocomplete: "username", maxlength: "320", ...(email && { value: email, readonly: "" }) }), passwordField()],
      "Sign in",
      async (v) => {
        const { status } = await call("POST", "/auth/sign-in", v);
        if (status !== "code_needed") return then();
        fill(box, second());
        box.querySelector("input").focus();
      },
      wordButton("Forgot your password?", () => forgotPage()),
    );
  const second = () =>
    formOf([codeField()], "Sign in", async (v) => {
      try {
        await call("POST", "/auth/code", v);
      } catch (err) {
        if (err.code !== "SIGN_IN_AGAIN") throw err;
        fill(box, first(), el("p", { class: "problem", role: "alert" }, err.message));
        return;
      }
      await then();
    }, el("p", { class: "small quiet" }, "Without your phone: use one of your backup codes."));
  box.append(first());
  return box;
}

const signInPage = (note) => page("Sign in", note ? el("p", { role: "status" }, note) : null, signInForm("", () => start()));

const forgotPage = () =>
  page(
    "Set a new password",
    formOf([field("email", "Email", { type: "email", autocomplete: "username", maxlength: "320" })], "Send me a link", async (v) => {
      const { message } = await call("POST", "/auth/forgot", v);
      page("Look in your inbox", said(message), wordButton("Back to sign-in", () => signInPage()));
    }, wordButton("Back to sign-in", () => signInPage())),
  );

function resetPage(token) {
  if (!token) return page("Set a new password", said("Open the link in the email again, or ask for a new one."), wordButton("Send me a new link", () => forgotPage()));
  page(
    "Set a new password",
    formOf([newPassword("password", "New password")], "Save password", async (v) => {
      await call("POST", "/auth/reset", { token, ...v });
      leaveFor("", "Your new password is saved. Sign in with it.");
    }, wordButton("Send me a new link", () => forgotPage())),
  );
}

async function invitePage(token) {
  if (!token) return page("Your invite", said("Open the link in the email again."), wordButton("Go to sign-in", () => leaveFor("")));
  let found;
  let me;
  try {
    [found, me] = await Promise.all([call("POST", "/invites/look", { token }), whoAmI()]);
  } catch (err) {
    return page("Your invite", said(err.message), wordButton("Go to sign-in", () => leaveFor("")));
  }
  const accept = async (more = {}) => {
    const before = (me && me.organizations.map((o) => o.address)) || [];
    await call("POST", "/invites/accept", { token, ...more });
    const now = await whoAmI();
    const joined = now && now.organizations.find((o) => !before.includes(o.address) && o.name === found.organization);
    leaveFor(joined ? `#/${joined.address}` : "");
  };
  const title = `Join ${found.organization}`;
  const as = said("You are invited as ", el("strong", {}, ROLE_NAME[found.role].toLowerCase()), ", with the address ", el("strong", {}, found.email), ".");
  if (me && me.email === found.email) return page(title, as, formOf([], title, () => accept()));
  if (me) return page(title, as, said(`You are signed in as ${me.email}.`), press("Sign out, to use this invite", async () => {
    await call("POST", "/auth/sign-out");
    await invitePage(token);
  }));
  if (found.hasAccount) {
    return page(title, as, said("Sign in to join."), signInForm(found.email, async () => {
      me = await whoAmI();
      await accept();
    }));
  }
  page(title, as, formOf([field("name", "Your name", { autocomplete: "name", maxlength: "100" }), newPassword()], title, (v) => accept(v)));
}

// ------------------------------------------------------------ the second factor

/** Password, then the code to scan, then the backup codes. `then` runs once they were saved. */
function secondFactorSteps(then) {
  const box = el("div", { class: "steps", tabindex: "-1" });
  const step = (...children) => {
    fill(box, ...children);
    // Never on "I have saved them": the Enter that sent the code could press it as well.
    (box.querySelector("input") || box).focus();
  };
  fill(box, formOf([passwordField()], "Continue", async (v) => {
    const { uri, backupCodes } = await call("POST", "/me/second-factor", v);
    step(
      said("Scan this with an authenticator app, such as the one built into your phone’s password manager."),
      qrPicture(uri),
      el("details", {}, el("summary", {}, "Can’t scan it?"), el("p", { class: "small" }, "Type this key into the app:"), el("p", { class: "secret" }, new URL(uri).searchParams.get("secret").replace(/(.{4})(?=.)/g, "$1 ")), el("a", { href: uri }, "Or open the app on this device")),
      formOf([field("code", "The six digits the app shows", { autocomplete: "one-time-code", inputmode: "numeric", pattern: "\\d{6}", maxlength: "6", title: "Six digits" })], "Turn on", async (c) => {
        await call("POST", "/me/second-factor/confirm", c);
        step(backupCodesNote(backupCodes, then));
      }),
    );
  }));
  return box;
}

/** Always dark on white, also in dark mode: many apps can't read it the other way round. */
function qrPicture(text) {
  let dark;
  try {
    dark = qrCode(text);
  } catch {
    return null; // too long; the key can still be typed
  }
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `-4 -4 ${dark.length + 8} ${dark.length + 8}`);
  svg.setAttribute("class", "qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code for your authenticator app");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", dark.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join(""));
  svg.append(path);
  return svg;
}

function backupCodesNote(codes, then) {
  const text = codes.join("\n");
  const copied = el("span", { class: "wait", role: "status" });
  return el(
    "div",
    { class: "steps" },
    said("These are your backup codes. Each works once if you lose your phone. They are not shown again."),
    el("ul", { class: "secret codes" }, ...codes.map((c) => el("li", {}, c))),
    el("div", { class: "row" }, wordButton("Copy", () => copyText(text, copied)), wordButton("Download", () => save(new Blob([`KatoDoc backup codes\n\n${text}\n`], { type: "text/plain" }), "katodoc-backup-codes.txt")), copied),
    el("button", { type: "button", class: "button", onclick: () => then() }, "I have saved them"),
  );
}
const copyText = (text, where) =>
  navigator.clipboard.writeText(text).then(
    () => (where.textContent = "Copied"),
    () => (where.textContent = "Copying isn’t allowed here. Select the text instead."),
  );

// ------------------------------------------------------------ who, and where

/** In the reader's own alphabet; the database may go by the letters' numbers. */
const byName = (a, b) => a.name.localeCompare(b.name);

async function whoAmI() {
  try {
    const me = await call("GET", "/me");
    for (const o of me.organizations) o.workspaces.sort(byName);
    return me;
  } catch (err) {
    if (err.status === 401) return null;
    throw err;
  }
}

/** The tab names people see in the address. */
const TAB_IN_ADDRESS = { ask: "tab-ask", obligations: "tab-duties", documents: "tab-docs", records: "tab-extract", members: "tab-members", workspaces: "tab-workspaces", "audit-log": "tab-audit", settings: "tab-settings" };
/** "#/acme/main/documents" */
function readAddress() {
  const [mark, org, workspace, tab] = location.hash.split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  });
  return mark === "#" ? { org, workspace, tab } : {};
}
const addressOf = (org, workspace, tab = "ask") => `#/${encodeURIComponent(org)}/${encodeURIComponent(workspace)}/${tab}`;

/** To another workspace, or out: by loading the page anew, so that nothing of the one before stays in it. */
function leaveFor(hash, note = "") {
  if (note) sessionStorage.setItem(NOTE, note);
  if (location.pathname !== "/") return location.replace(`/${hash}`);
  if (location.hash !== hash) history[here ? "pushState" : "replaceState"](null, "", `/${hash}`);
  if (here) location.reload();
  else start();
}

let ending = false;
/** Signed out from elsewhere, or for too long unused. What was on the page goes; the address stays. */
function sessionEnded() {
  if (ending) return;
  ending = true;
  closeRecords(); // nothing here to be asked about: they are saved, or can't be any more
  sessionStorage.setItem(NOTE, "You were signed out. Sign in again to go on.");
  location.reload();
}
async function signOutOfAccount() {
  if (here && !mayLeave()) return;
  closeRecords();
  try {
    await call("POST", "/auth/sign-out");
  } catch (err) {
    return void ($("status").textContent = err.message);
  }
  history.replaceState(null, "", "/");
  location.reload();
}

async function start() {
  const { pathname, hash } = location;
  if (pathname !== "/") {
    // Out of the address and the history at once: whoever opens this computer next must not find it.
    const token = hash.slice(1);
    history.replaceState(null, "", pathname);
    return pathname === "/invite" ? invitePage(token) : resetPage(token);
  }
  const note = sessionStorage.getItem(NOTE) || "";
  sessionStorage.removeItem(NOTE);
  let me;
  try {
    me = await whoAmI();
  } catch (err) {
    return page("KatoDoc can’t be reached", said(err.message), wordButton("Try again", () => location.reload()));
  }
  $("signout").hidden = !me;
  if (!me) return signInPage(note);
  const want = readAddress();
  const org = me.organizations.find((o) => o.address === want.org) || me.organizations[0];
  if (!org) return nowherePage(me);
  const workspace = org.workspaces.find((w) => w.address === want.workspace) || org.workspaces[0];
  showSwitcher(me, org, workspace);
  if (org.secondFactorNeeded) {
    return page(`Protect ${org.name}`, said("Owners and admins sign in with a password and a code from their phone. Set it up now."), secondFactorSteps(() => start()));
  }
  if (!workspace) return page(org.name, said("No workspace is open to you yet. Ask an admin of your organisation."));
  await openWorkspace({ me, org, workspace }, want, note);
}

async function openWorkspace(place, want, note) {
  const { me, org, workspace } = place;
  base = `/o/${encodeURIComponent(org.address)}/w/${encodeURIComponent(workspace.address)}`;
  if (org.role === "viewer") $("tab-extract").hidden = true;
  here = place;
  try {
    await connect();
  } catch (err) {
    if (err.message === "unauthorized") return;
    here = null;
    return page("KatoDoc can’t be reached", said("The app doesn’t answer. Try again in a moment."), wordButton("Try again", () => location.reload()));
  }
  namePage();
  const elsewhere = want.org && (want.org !== org.address || (want.workspace && want.workspace !== workspace.address));
  fill(
    $("notes"),
    note ? el("p", { role: "status" }, note) : null,
    elsewhere ? el("p", { role: "status" }, `The address led to a workspace that isn’t there or isn’t yours. This is ${placeName()}.`) : null,
    ...(me.leaving || []).map(leavingNote),
  );
  setUpOrganization();
  const tab = $(TAB_IN_ADDRESS[want.tab]);
  openTab(tab && !tab.hidden ? tab : $("tab-ask"));
  history.replaceState(null, "", addressNow());
  if ($("tab-ask").getAttribute("aria-selected") === "true") $("question").focus();
}

const tabNow = () => document.querySelector("[role=tab][aria-selected=true]");
const addressNow = () => addressOf(here.org.address, here.workspace.address, Object.keys(TAB_IN_ADDRESS).find((name) => TAB_IN_ADDRESS[name] === tabNow().id));
function openTab(tab) {
  if ($("more-tabs").contains(tab) && $("more-tabs").hidden) $("more").click();
  selectTab(tab);
}
// After the tab's own listener has selected it.
document.querySelector(".tabs").addEventListener("click", (e) => {
  if (here && e.target.closest("[role=tab]") && location.hash !== addressNow()) history.pushState(null, "", addressNow());
});
window.addEventListener("popstate", () => {
  if (!here) return location.pathname === "/" && location.reload();
  const want = readAddress();
  if (want.org !== here.org.address || want.workspace !== here.workspace.address) return location.reload();
  const tab = $(TAB_IN_ADDRESS[want.tab]);
  if (tab && !tab.hidden && tab !== tabNow()) openTab(tab);
  history.replaceState(null, "", addressNow()); // a tab that is not theirs, or none, leaves the one they are on
});

/** "Contracts, Acme" where there are several, so that nobody mixes up two clients. */
const placeName = () => (here.org.workspaces.length > 1 ? `${here.workspace.name}, ${here.org.name}` : here.org.name);
const namePage = () => (document.title = `${placeName()}, KatoDoc`);

/** Where one is, in the header. A list to choose from only if there is a choice. */
function showSwitcher(me, org, workspace) {
  document.querySelector(".place")?.remove();
  const several = me.organizations.length > 1;
  const all = me.organizations.flatMap((o) =>
    (o.workspaces.length ? o.workspaces : [null]).map((w) => ({ hash: w ? addressOf(o.address, w.address) : `#/${encodeURIComponent(o.address)}`, now: o === org && w === (workspace || null), words: !w || (several && o.workspaces.length === 1) ? o.name : several ? `${o.name}: ${w.name}` : w.name })),
  );
  let node;
  if (all.length < 2) node = el("p", { class: "place" }, org.name);
  else {
    node = el("select", { class: "place", "aria-label": "Workspace", onchange: () => {
      if (here && !mayLeave()) return void (node.value = all.find((x) => x.now).hash);
      closeRecords();
      leaveFor(node.value);
    } }, ...all.map((x) => el("option", { value: x.hash }, x.words)));
    node.value = all.find((x) => x.now)?.hash;
  }
  document.querySelector(".name").after(node);
}

/** After a workspace was made or renamed. */
async function renewSwitcher() {
  const me = await whoAmI();
  const org = me?.organizations.find((o) => o.address === here.org.address);
  const workspace = org?.workspaces.find((w) => w.address === here.workspace.address);
  if (!workspace) return;
  here = { me, org, workspace };
  showSwitcher(me, org, workspace);
  namePage();
}

/** For its owners: until the last day everything can stay as it was. */
const leavingNote = (o) =>
  el("div", { class: "note" }, el("p", {}, el("strong", {}, `${o.name} will be deleted on ${day(o.deletesAt)}.`)), press(`Keep ${o.name}`, async () => {
    await call("POST", "/me/keep-organization", { address: o.address });
    leaveFor(`#/${encodeURIComponent(o.address)}`);
  }));

function nowherePage(me) {
  const leaving = me.leaving || [];
  if (!leaving.length) return page("No organisation yet", said(`You are signed in as ${me.email}. To see documents, open the link in your invite, or ask the person who runs your organisation for one.`));
  // Whoever lost the second factor in the meantime has to set it up again first.
  page(leaving.length === 1 ? leaving[0].name : "Your organisations", ...(me.secondFactor ? leaving.map(leavingNote) : [said("To keep your organisation, set up your second factor first."), secondFactorSteps(() => start())]));
}

/** The files are there, but what was made from them for searching can't be used any more. */
function readAgain() {
  return sheet("no", el("div", {}, tag("no", "The documents have to be read again"), isAdmin ? press("Read them now", async () => {
    const res = await api("/admin/reindex", { method: "POST" });
    if (!res.ok) throw new Error(describeError(await res.json()));
    await refreshState();
  }) : el("p", {}, "Ask an admin of your organisation to start that.")));
}

$("tab-evals").remove();
$("evals").remove();
$("app").prepend(el("div", { id: "notes" }));
document.querySelector(".tabs").before($("notes"));
document.addEventListener("DOMContentLoaded", start);
