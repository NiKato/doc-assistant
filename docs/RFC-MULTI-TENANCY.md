# RFC: KatoDoc for many client organisations

Status: **steps 1 to 8 and the pages (section 8) built, step 9 is a proposal**. Written 2026-12-28 against commit `b190246`; line numbers refer to that commit.
Everything under "What exists" was read in the code. Everything else is a proposal.

## 1. Summary

KatoDoc today is one installation for one client. It has no users, no organisations, no database and no login beyond access keys. The plan adds them without touching how an answer is found, quoted and checked.

The central choice: **each workspace gets its own search index, files and answer memory**, instead of one shared index filtered by tenant. `createService()` (`src/service.ts:78`) already keeps all of its state inside one call and takes every path from its config, so a workspace becomes one instance of the existing service. A forgotten filter in the search code then cannot mix two clients' documents, because the other client's passages are not in that index.

Two modes, one codebase:

| | `TENANCY=single` (default) | `TENANCY=multi` |
|---|---|---|
| For | Today's installs: laptop, client's own server | A hosted service for many clients |
| Sign-in | Access keys, as now | User accounts, plus keys bound to one workspace |
| Storage | Folders and files, as now | PostgreSQL plus encrypted files |
| New requirements | None | PostgreSQL, a master key, HTTPS, an email service |

## 2. What exists

| Area | Today | Where |
|---|---|---|
| Server | Plain `node:http`, no framework, routes in one function of `if` blocks | `server/app.ts:227` |
| Sign-in | `Authorization: Bearer <key>`; keys from `API_KEYS` and `ADMIN_API_KEYS`, compared in constant time | `server/app.ts:217`, `server/config.ts` |
| Roles | Two: `user` and `admin`. Identity is the key's label | `server/app.ts:239` |
| Users, organisations, sessions, cookies, database | **None** | no match in `src`, `server`, `cli`, `package.json` |
| Documents | Files in `DOCS_DIR`; archived ones in `.archive/` | `src/library/library.ts` |
| Search index | One JSON file, loaded into memory | `src/store/vectorStore.ts` |
| Obligations | One JSON file with 30 daily copies | `src/register/register.ts` |
| Saved records | One JSON file each, visible only to the key that made them | `src/extraction/records.ts` |
| Answer reuse | In memory, per service instance | `src/qa/reuse.ts` |
| Audit | One JSONL file per day: questions, extractions, document and register changes | `src/observability/audit.ts` |
| Limits | Body size, files per batch, model calls at once, queue length. No rate limit, no quotas | `server/config.ts` |
| Page headers | Strict CSP, no framing, `nosniff`, no referrer. No HSTS | `server/app.ts:82` |
| HTTPS | Not in the app; a proxy is expected in front, port bound to 127.0.0.1 | `deploy/compose.yaml` |
| Hosting | Only the public site and recorded demo are online (Vercel). **The app itself is not hosted anywhere** | `site/`, `deploy/` |

Routes that exist and must keep working: `/`, `/ui/*`, `/health`, `/documents`, `/obligations`, `/ask`, `/warm`, `/extract`, `/extract/kinds`, `/extract/batch`, `/extract/review`, `/records`, `/records/<id>`, `/records/<id>/changes`, `/admin/reindex`, `/admin/documents`, `/admin/documents/archive`, `/admin/documents/restore`, `/admin/samples`, `/admin/obligations`, `/admin/obligations/review`, `/admin/audit`, `/admin/evals`, `/admin/evals/<id>`.

## 3. What would go wrong with several clients on today's code

None of these leaks between clients today, because each client has their own installation. Each must be closed before two clients share one. Step 1 closed F10, F11 and F12, and the file permissions in F9. Step 3 closes the rest of F9 where encryption is turned on.

| # | Finding | Where |
|---|---|---|
| F1 | Every admin can list and run every test set, including `evals/clients/<name>`: client names would be visible. The run also inherits all environment secrets | `server/evalJobs.ts:52` |
| F2 | One queue for everybody: one client can fill it, and every key holder sees its size | `server/app.ts:197` |
| F3 | One register run per server; its state names documents | `server/app.ts:199` |
| F4 | Document ids are a hash of the path only, so `policies/travel.pdf` has the same id for every client | `src/ingest/ingest.ts:147` |
| F5 | Answer reuse is keyed by question and document text, not by who may read what | `src/qa/reuse.ts` |
| F6 | The trace file holds passage ids, which contain file names, with no owner | `src/observability/trace.ts` |
| F7 | One audit hash secret: the same question gives the same hash for every client | `src/observability/audit.ts:212` |
| F8 | The spending limit is one total for the whole process | `src/llm/anthropic.ts:25` |
| F9 | Nothing is encrypted at rest. Documents, index, traces and indexing reports are also written with default permissions (readable by other accounts on the machine); register, records and audit are owner-only | `src/store/vectorStore.ts:111`, `src/library/library.ts:78`, `src/service.ts:647` |
| F10 | "Delete for good" leaves text behind: quotes in a `full` audit log, excerpts in indexing reports (closed in step 1; questions and file names stay in the logs on purpose) | `src/service.ts`, `src/ingest/ingest.ts` |
| F11 | File type is judged by extension only. PDF and Word files are parsed inside the server process, with no time or memory limit | `src/ingest/loaders.ts`, `binaryLoaders.ts` |
| F12 | Hidden-instruction removal runs for the index and the register, but not for files sent to `/extract` (the prompt tells the model to ignore them) | `src/service.ts:593` |
| F13 | A failed audit write is counted but the request succeeds. Fine for questions, not for security events | `src/observability/audit.ts:378` |
| F14 | The page keeps its key in browser storage, which any script on the page could read | `server/ui/app.js:24` |

F9 (permissions), F11 and F12 are worth fixing for today's single installs too.

## 4. Design

### 4.1 Request path

```
request
  → security headers, HTTPS check
  → who?        session cookie or API key         → 401
  → where?      org + workspace from the address,
                looked up together with this
                user's membership                 → 404 if not a member
  → may they?   role and workspace permission     → 403
  → how much?   rate limit, quota                 → 429 with the limit named
  → TenantContext { orgId, workspaceId, userId, role, requestId }
  → workspace service (its own index, files, keys)
```

- **The address chooses, membership decides.** `/o/<org>/w/<workspace>` in the address is only a request. The server resolves it in one query joined to `memberships`. No route reads an organisation id from a body, header or query string.
- **API keys carry their workspace.** Existing calls such as `POST /ask` keep working without a new address: the key decides the workspace. If a key is used with another workspace's address, the answer is 404.
- **404 or 403:** anything belonging to another organisation is 404, so nobody learns that it exists. 403 only means "you are a member, but your role can't do this". Saved records already work this way.
- **Routes become a table** `{ method, path, permission, handler }` in place of the `if` blocks. A route without a permission does not compile, and the isolation tests are generated from the same table, so a new route can't be left out of them.

Paths first, subdomains later. `acme.katodoc.example` needs a wildcard certificate and careful cookie scope, and adds no isolation. The organisation's slug is stored so subdomains can be added without a migration.

### 4.2 Workspace services

`WorkspaceRegistry.get(ctx)` builds the config for one workspace and calls the existing `createService()`. It keeps a limited number open and closes the least recently used. Shared between workspaces: the embedding client, the model client and the fair queue. Never shared: index, answer memory, register, records, register run, audit secret.

- Built: one model client for all workspaces, so the spending limit stays one total. Its error messages are logged, and clients get a general one.
- Step 8: the queue takes turns between organisations, so one client's 50-file batch can't block another's question (F2).
- Indexes are held in memory, so **one app process at first**. Built: a PostgreSQL advisory lock lets only one server use a database, not one lock per workspace as first planned: sign-in attempts are counted in memory too. Scaling out means moving the index behind the existing `VectorStore` interface; it is not part of this plan.
- No `pgvector`: vectors in PostgreSQL would have to be readable by the database to be searchable, which works against encrypting them.

### 4.3 Roles

| Action | Owner | Admin | Member | Viewer |
|---|---|---|---|---|
| Ask, read documents and obligations | yes | yes | yes | yes |
| Extract and save records | yes | yes | yes | no |
| Upload, archive, delete documents; read the register; review lines | yes | yes | no | no |
| Members, invites, API keys, workspaces, audit log | yes | yes | no | no |
| Make or remove an owner, export everything, delete the organisation | yes | no | no | no |

Today's `user` key maps to member and `admin` to admin, so nobody gains or loses anything. An organisation always keeps at least one owner. Test sets (`/admin/evals`) become operator-only in multi mode (F1).

A workspace is open to the whole organisation or restricted to listed people. A document is open to its workspace or restricted to listed people. **Restricted documents are filtered before scoring**, as `docs/DEPLOYMENT.md` section 3 already prescribes, so their text never reaches the prompt. The same filter applies to the document list, register, extraction sources, saved records and audit view, and the set of readable documents becomes part of the answer-reuse key (F5).

### 4.4 Sign-in

Proposal: **Better Auth** as a library inside our server, for accounts, password hashing (scrypt) and database sessions. It accepts a `pg` pool and has a Node handler, and it keeps user data on our side, which a hosted login service would not. Its own organisation feature is not used: tenancy stays in our tables, under row-level security.

- Cookies: `HttpOnly`, `Secure`, `SameSite=Lax`, `__Host-` prefix. Built: Better Auth's own defaults differ, so they are set and a test asserts them. On `http://localhost` browsers refuse that prefix, so it is left out there.
- Cookies bring a risk the app doesn't have today: another site triggering requests. Every changing request needs a matching `Origin`.
- Sessions end on password change, on removal from an organisation and on "sign out everywhere".
- Invites: random token, stored hashed, tied to one email address, single use, 7 days. An invite can't grant a higher role than the inviter's.
- **Password reset goes only through the person's own email.** If an organisation's admin could reset it, they could enter that person's account in another client's organisation. This is why multi mode needs an email service.
- Two-factor sign-in (authenticator app): required for owners and admins. Built that way from the start, not only before the first real client.
- Better Auth's own web routes are not reachable. Requests go through KatoDoc's few routes, so sign-up without an invite, changing an email address or trusting a device don't exist.
- Step 8: the operator can remove a lost second factor (`npm run organization -- --remove-second-factor`), and sign-ins are in the security log of each organisation the person is in.

### 4.5 Encryption

```
master key (KMS, or a key file for self-hosting)
  └─ wraps → one data key per organisation (versioned, stored only wrapped)
       └─ derives → one key per file → AES-256-GCM
```

- Encrypted: original documents, search index, register and its copies, saved records, content audit, indexing reports, connector secrets, exports.
- Organisation, workspace, object type and name are bound into each file as authenticated data, as is the version of the data key. A file copied into another client's folder doesn't open.
- Not detected: an older copy of the same file put back, or lines removed from a log. That needs a record kept outside the files, which the database can hold after step 4.
- Names on disk reveal nothing: each is a keyed hash, and the real name is sealed inside the file. (The plan was random ids with the names in the database; this way needs no database and works for a single install.)
- Two key providers behind one interface: `file` (built) and one KMS (step 9). Changing the master key re-wraps data keys without rewriting files.
- **Losing the master key loses the data.** Its backup is a written step of the install, and the app refuses to start without it.

### 4.6 What encryption does not do

This text goes into the docs and, shortened, into the workspace's status panel.

> KatoDoc's server must read a document to search it, quote it and check the quote. While it works, the text is in the server's memory, and whoever runs the server and holds the master key can technically read it. This is encryption in transit and at rest. It is not end-to-end encryption, and we don't call it that.

| Setup | Who can technically read document text |
|---|---|
| Hosted by us, cloud models | Us, and the model providers (Anthropic: question and passages found, or the whole file for extraction; Voyage: all document text and every question, for search) |
| Hosted by us, our own model server | Us |
| Installed on the client's own hardware with local models | The client only |
| Confidential computing (enclaves) | Reduced to the hardware maker's trust model. Not planned |

One correction to the brief: a local model removes the model provider from this list, **not the operator**. Only an install on the client's own hardware does both, and KatoDoc supports that today.

### 4.7 Documents: upload, reading, download

- **Upload checks:** size, extension, first bytes matching the extension, unpacked size of Word files, page limit. Parsing moves to a worker thread with a time and memory limit (F11).
- **Malware scan:** a `FileScanner` interface with `none` and `clamav`. With `none`, the page says "Not scanned". A file isn't indexed until its scan has finished.
- **Redaction** sits next to `sanitizeText()` and also covers `/extract` (F12). Secrets such as private keys and API tokens: on by default. Personal data: a workspace setting, off by default, because quotes are checked word for word and policy records need the contact email. Quotes are then checked against the redacted text. Pattern matching misses things, and the page must say so.
- **Download is new.** No route returns an original file today. A signed link holds workspace, document, version, user and a 60-second expiry, and still needs the same user's session. The app decrypts and streams it, always as an attachment.
- **Status and history** in the document list: scanned, indexed, failed, archived; version, SHA-256, who uploaded it and when, removed passages. Most of it is already in the index file.

### 4.8 Two audit logs

| | Security log (new) | Content log (exists) |
|---|---|---|
| Holds | Actor, organisation, action, resource type and id, IP, user agent, time, outcome | Questions, answers, quotes |
| Stored | PostgreSQL `audit_logs` | Encrypted, per workspace |
| If writing fails | The change is rolled back (F13) | Counted and shown, as now |
| Setting | Always on | `full`, `hashed`, `off` per workspace |

The app's database role may only insert and read `audit_logs`. Each entry contains the hash of the previous one for that organisation, and the newest hash is written outside the database daily. "Immutable" therefore means: the app can't change it, and a change by a database administrator is detectable. It doesn't mean impossible.

### 4.9 Limits, export, deletion

- **Rate limits** per person, per organisation and, for sign-in, per IP address and account.
- **Quotas** per organisation: documents, stored bytes, questions, extractions and model spend (F8). Not pages, as first planned: how many a file has is only known after it was read. Reserved in one SQL statement before the work, so parallel requests can't overshoot.
- **Export** (owner): a zip with original files, records and register as CSV and JSON, members, and both logs. Encrypted on the server, for 24 hours; only for a signed-in owner.
- **Delete** (owner, password again, type the organisation's name): access stops at once; after 7 days files, index, records, content log and rows are removed and the wrapped key is destroyed, with the accounts of members who are in no other organisation. Until then any owner can stop it. A receipt remains with id, dates and counts, no content.
- What deletion can't reach: database backups until they expire, and copies held by model providers under their own retention terms. Both are stated to the client.
- Deleting one document also removes its excerpts from indexing reports and its quotes from the content log (F10).

## 5. Database

PostgreSQL 17 or 18. Built and tested on 14 and 15, the versions at hand; 14 reached end of life on 12 November 2026. Still to be run on 17 or 18. Plain SQL files in `db/migrations/`, a small runner, and `pg`. No ORM.

| Migration | Tables |
|---|---|
| `0001_roles`, built | Roles: `katodoc_owner` (migrations only), `katodoc_app` (no ownership, no `BYPASSRLS`), `katodoc_purge` (retention and deletion), `katodoc_lookup` (owns the few lookup functions, can read only what they need) |
| `0002_tenancy`, built | `organizations`, `memberships`, `workspaces`, `workspace_members`, `invites`, `api_keys` |
| `0003_keys`, built | `org_keys` (wrapped data keys, version, provider, key id). The first one is made when an organisation's workspace is first opened. A single install keeps its `data-keys.json` |
| `0004_documents`, built | `documents`, `document_versions`, `document_grants`. Filled since step 7 |
| `0007_redaction`, built | A workspace's setting for removing personal data |
| `0005_audit`, built | `audit_logs` |
| `0006_identity`, built | Better Auth's tables for users, accounts, sessions, second factors and verification, in schema `katodoc_auth` (some hosts already use `auth`), and the foreign key from `memberships`. People belong to no organisation, so no row security there |
| `0008_lifecycle` | `org_limits`, `usage_counters`, `exports`, `deletion_receipts`. No `jobs` table: scanning and indexing still run inside the request |
| With the first connector | `connector_secrets` (ciphertext). KatoDoc has no connector today |

The pattern every tenant table follows:

```sql
CREATE TABLE documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  source        text NOT NULL,               -- path inside the workspace, as today
  access        text NOT NULL DEFAULT 'workspace' CHECK (access IN ('workspace', 'restricted')),
  status        text NOT NULL CHECK (status IN ('scanning', 'indexing', 'ready', 'failed', 'archived')),
  UNIQUE (workspace_id, source),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces (org_id, id)
);
ALTER TABLE documents ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON documents TO katodoc_app, katodoc_purge
  USING      (org_id = current_org())        -- nullif(current_setting('app.org_id', true), '')::uuid
  WITH CHECK (org_id = current_org());
```

- Queries are only possible through `withTenant(ctx, tx => …)`, which opens a transaction and calls `set_config('app.org_id', …, true)`. The value ends with the transaction, so a pooled connection can't carry it to the next client. With no value set, no rows are visible.
- PostgreSQL doesn't apply row security to foreign key checks. That is why foreign keys include `org_id`.
- Lookups before the organisation is known (session, invite token, API key, address) go through a few narrow functions, each answering one exact question. (`find_organizations` returns the list of one person's organisations.)
- `audit_logs`: `GRANT INSERT, SELECT` only for the app, plus a trigger that refuses `UPDATE`, `DELETE` and `TRUNCATE`. Retention runs as `katodoc_purge`.

Register, records and index stay in their present formats, encrypted, one set per workspace. Moving them into tables can come later if a feature needs it.

## 6. Threat model

| Threat | Defence | Test |
|---|---|---|
| A member of A opens B's address or ids | Membership lookup, row security, separate index | Every route × B's ids → 404 |
| Organisation id forged in body, header or query | Never read | Same request with forged fields: unchanged result |
| A developer forgets a filter | Row security shows no rows without context | Raw query as `katodoc_app` returns nothing |
| Cached answer crosses clients or permissions | Memory per workspace; key includes readable documents | Same question and same files in A and B; restricted document |
| Files swapped on disk | Context bound into the encryption | Copy A's file to B: refuses to open |
| Stolen disk or backup | Encryption, master key kept elsewhere | Search stored files for known text: none |
| Stolen session | `HttpOnly`, short life, revocation, strict CSP | Removed member's next request fails |
| Request forged by another site | `SameSite`, `Origin` check | Foreign `Origin` → 403 |
| Password guessing | Rate limit, second factor | Limit reached → 429 |
| Role raised through invite or API | Can't grant above own role; last owner protected | Full role × action table |
| Harmful file | Type check, worker limits, scan | Wrong type, zip bomb, slow PDF |
| Instructions hidden in a document | Existing filter and quote check; the model has no tools and sees one workspace | Existing tests, plus "show me other clients' files" |
| One client uses everything | Fair queue, quotas | A floods, B still gets answered |
| Operator misuse | Operator actions logged; stated openly in 4.6 | Every operator command writes an entry |

Not defended: a compromised server while running, a malicious operator holding the master key, a weakness at a model provider. An outside penetration test should come before real client data. Our own tests don't replace it.

## 7. Phase 2: foundations

Each step is one reviewable commit, with all existing tests passing unchanged in single mode.

| Step | Work | Main files |
|---|---|---|
| 1, done | **Fix what helps today's installs too:** owner-only permissions (F9), type check and parsing limits (F11), filter for `/extract` (F12), excerpts gone after deletion (F10) | `src/store/vectorStore.ts`, `src/library/library.ts`, `src/observability/trace.ts`, `src/ingest/*`, `src/service.ts` |
| 2, done | **Route table, `TenantContext`, `WorkspaceRegistry`**, with one built-in workspace. No visible change | `server/app.ts` → `server/routes/*.ts`, new `src/tenancy/{context,permissions,registry}.ts`, `server/registerRun.ts` |
| 3, done | **Storage interface** with plain and encrypted versions, a key file, and a command to turn encryption on and off. Off unless `MASTER_KEY_FILE` is set | New `src/storage/{folder,encryptedFolder,storage,convert}.ts`, `src/crypto/{envelope,keyProvider,dataKeys}.ts`, `cli/encryption.ts`; the modules in step 1 plus `register.ts`, `records.ts`, `audit.ts` |
| 4, done | **PostgreSQL**, migrations, roles, row security, `withTenant`, creating an organisation, the security log's table. The app doesn't use it yet | New `db/migrations/`, `src/db/`, `src/tenancy/organizations.ts`, `cli/migrate.ts`, `test/db.test.ts`; `src/config.ts` |
| 5, done | **Accounts, sessions, invites, API keys**, role checks, security headers, HSTS. An API only: no pages, no documents | New `server/auth/`, `server/security.ts`, `server/multi.ts`, `src/tenancy/{members,invites,apiKeys,securityLog}.ts`, `cli/organization.ts`, `test/accounts.test.ts`; `server/main.ts` (the single server moved to `server/single.ts`) |
| 6, done | **Tenant addresses and the isolation tests.** The routes of the app under `/o/<org>/w/<workspace>`, keys from the database, one server per database | New `server/workspaces.ts`, `src/tenancy/orgKeys.ts`, `cli/single.ts`, `test/isolation.test.ts`; `server/auth/handler.ts`, `server/multi.ts` |
| 7, done | **Documents:** restricted access, download by link, malware scan, redaction. An API only | New `src/library/book.ts`, `src/tenancy/documentBook.ts`, `src/ingest/{scan,redact}.ts`, `server/downloads.ts`, `db/migrations/0007_redaction.sql`; `src/service.ts`, `src/store/vectorStore.ts`, `src/qa/reuse.ts`, `src/ingest/ingest.ts`, `server/routes/documents.ts` |
| 8, done | **Security log, quotas, rate limits, fair queue, retention, export, deletion** | `src/tenancy/{limits,logReview,lifecycle,exports}.ts`, `src/storage/zip.ts`, `server/{limiter,modelQueue,housekeeping}.ts`, `cli/organization.ts` |
| 9 | **Import** of an existing install as an organisation (copies, never moves) and the hosted deployment | New `cli/tenant.ts`, `deploy/hosted/`; `Dockerfile` |

New dependencies: `pg`, `better-auth`, `nodemailer`. The zip for exports is written with Node's own `zlib` (`src/storage/zip.ts`). A KMS client only if a KMS is chosen.

Database tests start a temporary PostgreSQL and never use an existing one. If none is installed they are reported as skipped, not passed.

## 8. Phase 3: pages (done)

Built in `server/pages.ts` and `server/ui/{account,organization,settings,qr}.js` with `account.css`; tests in `test/pages.test.ts`. New for them: `GET /status`, the workspaces in `GET /me`, `daysKept` in `GET /o/:org`, and names beside decisions and log entries. Checked by hand against a real server in one browser (Chromium), not in Safari, Firefox or on a real phone.

Same design rules as now: short text, navy and blue, Atkinson, no counters. The recorded demo is built from `server/ui/`, so new elements stay hidden unless the server reports multi mode, and `npm run build:site` runs with every change.

1. Sign-in, invite and reset pages. In single mode the key form stays.
2. Workspace switcher in the header, shown when there is more than one. The current tab goes into the address.
3. Under **More**: Members, Settings, and the existing Audit log with a "Security" type.
4. Documents: status, history, who may read it, download.
5. Workspace status panel, filled from the running configuration: stored encrypted (yes/no, key provider), where text is processed (from the existing `dataLocation()`), scanning, redaction, retention, and the sentence from 4.6. No badges, no "GDPR compliant", no padlock.
6. Export and delete.
7. Browser checks at computer and phone size, in light and dark, by keyboard, for each role.

The new pages are in separate files, added to the fixed list of served files.

A workspace is meant for one client or matter, showing only the parts it needs. Owners and admins make workspaces and choose who may open them (`src/tenancy/workspaces.ts`, the Workspaces tab). Not built: deleting a single workspace, and hiding the parts of the app it doesn't need.

## 9. Decisions needed

| # | Decision | Proposal | Needed before |
|---|---|---|---|
| D1 | Sign-in | **Decided:** Better Auth in our server, email and password with a second factor; Google and Microsoft later | Step 5 |
| D2 | Email service for invites and resets | **Decided:** any SMTP service in the EU; which one is still open | Step 5 |
| D3 | Master key | **Decided for self-hosting: a key file.** The host's KMS for the hosted service is still open | Step 9 (KMS) |
| D4 | Models for the hosted service | Cloud models, after the paid test. The local model takes about 35 seconds per answer on this laptop, one at a time, which can't serve several clients | Step 9 |
| D5 | Hosting | One EU server with the existing container and managed PostgreSQL. Not Vercel: the app keeps indexes in memory and files on disk | Step 9 |
| D6 | Who may upload | **Decided:** owners and admins, as now | Step 5 |
| D7 | Security log after an organisation is deleted | **Decided:** delete it with the organisation, keep the receipt. Still to be confirmed with a lawyer before real clients | Step 8 |

Steps 1 and 2 need none of these.

## 10. Risks of the plan itself

- **It weakens the strongest isolation KatoDoc has.** One server per client can't leak between clients. Keep offering that for sensitive clients; `TENANCY=single` exists for this.
- **It adds duties, not only features:** backups, updates, incident response, a data processing agreement, and a person on call.
- **Cloud models are unmeasured here.** No accuracy or speed result in this repo used them. D4 depends on that test.
- **Limits of this document:** it was written from the code and from public pages. Only steps 1 to 8 and the pages have been built and run, and the malware scan only against a stand-in for ClamAV.

## Sources

- Better Auth: [installation](https://www.better-auth.com/docs/installation), [sessions](https://www.better-auth.com/docs/concepts/session-management), [email and password](https://www.better-auth.com/docs/authentication/email-password)
- PostgreSQL: [supported versions](https://www.postgresql.org/support/versioning/), [row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [set_config](https://www.postgresql.org/docs/current/functions-admin.html)
