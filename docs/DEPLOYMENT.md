# Deployment and operations blueprint

How to install, run, monitor and maintain this system for one client, for a 2–4 week pilot and then in production. Grounded in the code as it stands; everything marked **MISSING** does not exist yet and is listed in the build order at the end.

Labels used below: **[measured]** = observed in this repo's runs; **[estimate]** = not tested here, verify on the target machine before quoting it to a client.

---

## 0. What exists today

| Piece | Where | State |
|---|---|---|
| Loaders (PDF per page, DOCX → headings, MD, TXT, CSV rows, JSON records) | `src/ingest/loaders.ts`, `binaryLoaders.ts` | Done. Pure JS (`unpdf`, `mammoth`), no native deps, so it containerizes cleanly. Scanned PDFs fail with an `INGEST` error (no OCR). |
| Safety filter (prompt-injection paragraphs removed at ingest) | `src/ingest/sanitize.ts` | Done. Regex patterns; quarantined paragraphs are listed in the ingest report. Files read into records are filtered too, and the record says so. |
| Chunking + embeddings | `src/ingest/chunker.ts`, `src/embeddings/` | Done. Embedders: `local` (lexical hashing, offline) and `voyage` (cloud API). |
| Vector store | `src/store/vectorStore.ts` | One JSON file, loaded fully into memory, brute-force cosine search. Atomic save (write tmp, rename). Refuses to load an index built with a different embedder. |
| Q&A with gates and citation check | `src/qa/` | Done. Outcomes: `answered`, `answered:with_citation_issues`, `clarification`, `abstained:retrieval|model|verification`, `error`. |
| Extraction with validate-and-repair | `src/extraction/` | Done. `policy`, `contract`, `invoice` and custom fields. Outcomes `ok`, `ok:repaired`, `invalid`, `error`. |
| LLM providers | `src/llm/ollama.ts`, `anthropic.ts` | Switched by `LLM_PROVIDER` (`ollama` / `anthropic`). Model names only from env. |
| Facade | `src/service.ts` `createService()` | `ingest()`, `ask()`, `extract()`, `extractFile()`. This is what an API wraps. |
| Traces | `src/observability/trace.ts` | One JSONL line per operation to `TRACE_LOG_PATH`. |
| Eval harness | `evals/run.ts`, `evals/dataset.jsonl` | Full and `--retrieval-only` modes; `--min-pass` exits non-zero below a threshold. |
| Interfaces | `cli/ask.ts`, `cli/extract.ts`, `cli/ingest.ts` | CLI only. **No HTTP API, no UI.** |

Runtime: Node ≥ 22 (`package.json` engines), TypeScript run via `tsx`. All config via env (`src/config.ts`, `.env.example`).

---

## 1. Packaging and installation

### Two deployment shapes

**A. On-premise (client hardware, data never leaves)**

```
client machine / VM
├── app container (Node 22): API + web UI + CLI tools
├── ollama (native on macOS, container on Linux+NVIDIA)
└── volumes: /data/docs  /data/index  /data/logs  /config/.env
```

- `LLM_PROVIDER=ollama`, `OLLAMA_HOST=http://ollama:11434` (or `http://host.docker.internal:11434` when Ollama runs natively on a Mac: Docker on macOS has no access to the Apple GPU, so Ollama must run outside the container there).
- **Embeddings are the catch.** Today the only offline embedder is `local` (lexical). It works but is the weakest part of the system: it failed the Spanish question and ranked two answers 4th [measured]. `voyage` sends document text to Voyage's API, which breaks the "nothing leaves the network" promise. **Done:** `EMBEDDING_PROVIDER=ollama` with `OLLAMA_EMBED_MODEL` (`src/embeddings/ollama.ts`, calling `/api/embed`) gives on-prem semantic search without a cloud call. Optional `OLLAMA_EMBED_QUERY_PREFIX` / `OLLAMA_EMBED_DOCUMENT_PREFIX` for models trained with task prefixes. Pick the model by running `npm run eval -- --retrieval-only` on the client's set.

**B. Single-tenant cloud VPS (one VM per client)**

- Same container, `LLM_PROVIDER=anthropic`, `EMBEDDING_PROVIDER=voyage`, keys in the VM's secret store / env file with `chmod 600`, never in the image.
- No GPU needed; 2 vCPU / 4 GB RAM is plenty for the app [estimate].
- One VM per client, its own disk, its own keys: no shared index, no cross-client leakage by construction.
- Put it behind HTTPS (Caddy or the cloud's load balancer) and restrict by IP allowlist or VPN for the pilot.

Switching between A and B is config only (`LLM_PROVIDER`, `EMBEDDING_PROVIDER`, keys). Changing the embedder requires a re-ingest: the store refuses an index built with another embedder (`INDEX_INCOMPATIBLE`).

### Done: container and install (`Dockerfile`, `deploy/`)

Tested end to end on the Intel Mac (Docker Desktop, native Ollama) with the example client set [measured]:
- `install.sh` from scratch: image built (392 MB), models pinned, 3 documents → 9 chunks, retrieval eval gate 100%, healthy. Exit 0.
- In the container: a question through the API answered with the right quote; audited under the key label `staff`; incremental `kb sync` with 0 changes.
- Hardening checked: runs as the installing user's id; `/app` and the documents are read-only; no `.env`, `client.env` or index in the image; `client.env` is 600.
- Re-running `install.sh` kept `.env` and `client.env` byte-for-byte. A changed model digest made `kb models` exit 1 with the re-eval instruction.
- A bug found and fixed in that test: with `HOST_PORT` set in the shell, Compose published a different port than `.env`, and the health check looked at the wrong one. It now asks Compose for the published port.

- **Image:** multi-stage. TypeScript is compiled to `dist/` with esbuild (`npm run build`); the runtime image has Node 22, production dependencies and `dist/` only. `.dockerignore` is an allow-list of source files, so documents, `.env`, indexes and client material can't end up in an image. One command wrapper: `kb serve|sync|ingest|ask|extract|audit|models|eval`.
- **`deploy/compose.yaml`:** the app, plus an Ollama container behind the `ollama` profile (Linux + NVIDIA). On macOS the app reaches native Ollama via `host.docker.internal`. Container paths are fixed in compose so `client.env` can't redirect them. Runs as the installing user's id with a read-only root file system, no capabilities, `no-new-privileges`, documents mounted read-only, port bound to 127.0.0.1, and container log rotation.
- **`deploy/install.sh`:** idempotent. Generates `client.env` with keys and an audit hash secret (600), creates folders, builds, pulls and **pins models by digest** (`kb models`, lock in `data/index/models.lock.json`; a changed digest stops the install until the eval is re-run and the change accepted), starts the app, runs the first sync, runs the **eval gate** (retrieval check by default, `--full-eval` for answers, threshold `EVAL_MIN_PASS`), then waits for `/health`.
- **Operator guide:** `deploy/README.md`.

### Hardware

| Setup | Spec | Expected latency per question |
|---|---|---|
| Local 7B, CPU only | Intel i7-9750H, 16 GB RAM (this repo's runs) | **25–60 s** [measured]; p50 ≈ 26–31 s across runs. Fine for a demo, too slow for daily use. |
| Local 7B, Apple Silicon | M-series, 16 GB+ unified memory | a few seconds [estimate] |
| Local 7B, NVIDIA GPU | ≥ 8 GB VRAM (qwen2.5:7b Q4 is ~4.7 GB), 16 GB system RAM | a few seconds [estimate] |
| Cloud model | Any small VM; no GPU | network + model time, typically seconds [estimate] |

Other sizing facts:
- Index: ~3.2 KB per chunk in the JSON file (96 KB for 30 chunks, 1024-dim) [measured]. Whole index lives in memory and search is brute force: fine up to tens of thousands of chunks [estimate]; beyond that, swap `VectorStore` for SQLite + `sqlite-vec` or Postgres + `pgvector` (the interface is already a port).
- Ollama on CPU answers one request at a time; concurrent users queue. Set `OLLAMA_NUM_PARALLEL` only when the hardware has headroom.
- `OLLAMA_NUM_CTX=8192` must hold system prompt + top-k chunks + question. If the client's chunks are bigger or top-k higher, raise it (more RAM/VRAM).

---

## 2. Client-facing interface

### Done: HTTP API (`npm run serve`, `server/`)

Built on `node:http` and `createService()`; no framework.

| Endpoint | What it does |
|---|---|
| `GET /health` | 200 when the index loads and Ollama answers, else 503. Without a key only `{status}`; with a key also index, model and queue details. |
| `GET /obligations` | The obligations register, as JSON or `?format=csv`. See below. |
| `POST /ask` `{"question": "..."}` | The `QaResult` as-is: answered with verified citations (source, section/page, quote, and `context`: the paragraph around the quote; `nearby`: periods, amounts or percentages in that paragraph that the answer leaves out), declined with reason and which gate decided, or a clarifying question. 200 for all three; errors map to 400/429/502/503. `"fresh": true` asks the model again instead of repeating an earlier answer. With `Accept: application/x-ndjson` a wait is reported as one JSON event per line: `queued` (`ahead`), `passages` (source, section, text), then `result`; when there is nothing to report on the way, the reply is plain JSON. |
| `GET /documents` | Active documents (id, version, earlier versions, passages, removed hidden instructions) and archived ones. |
| `POST /admin/samples`, `DELETE /admin/samples` | Copy the nine fictional sample documents into an empty documents folder (under `samples/`), or take them out again. A recorded reading by the local model comes with them, so the register has lines at once; its quotes are checked again on loading. 409 if there are other documents. The Docker image ships without samples, so the page offers none there. |
| `POST /warm` | Gets a local model ready because a question is coming; replies at once with `{"warming": true}`, or `false` if there is nothing to do (cloud model, used in the last 4 minutes, or busy with a request). The page calls it when someone starts on a question. |
| `GET /extract/kinds` | Record types and their fields: `policy`, `contract`, `invoice`, `custom`; and the fictional examples, if this install has them (the Docker image doesn't). |
| `POST /extract?kind=policy&filename=x.pdf` (raw file bytes), or JSON `{"kind", "text"}` / `{"kind", "filename", "base64"}`; `kind: "custom"` adds `"fields": [{"name", "type", "required", "description"}]` | One extraction: `ok`, `incomplete` (required fields not in the document, listed in `missing`), `invalid` (with issues, for review) or `error`. Field-based kinds also return `fields`: per field `ok`, `missing`, `empty` or `invalid` with the problems, and `compare: true` on a text value whose quote is in the document but doesn't say it word for word (the record can still be `ok`; the CSV names these fields in `issues`), and `seen` on an empty date or email field: the ones in the document that no field uses. |
| `POST /extract/batch?format=json\|csv` `{"kind": "policy", "fields"?: [...], "files": [...]}` | Each file is `{"filename", "base64"}`, `{"source"}` (a document already in the app), `{"text"}` or `{"example"}`. Up to `API_MAX_BATCH_FILES`. `"save": true` keeps each record for this key; its item then has an `id` (or `notSaved` if it could not be written). Without it nothing is kept. CSV: one row per obligation (policy) or a value and an evidence column per field; file, status and issues on every row so failed files stay visible; spreadsheet-formula injection neutralized. |
| `GET /records` (`?format=csv&kind=`) · `GET /records/<id>` · `DELETE /records/<id>` · `POST /records/<id>/changes` `{"field", "value"}` or `{"field", "confirm": true}` · `DELETE /records/<id>/changes?field=` | The records saved with this key: list, export, open, delete, correct or confirm a value, take that back. See "Saved records" below. |
| `POST /extract/review` `{"items": [...], "changes": [{"item": 0, "field": "total_amount", "value": 1600}, {"item": 0, "field": "currency", "confirm": true}]}` | A person's changes to the `items` of a batch; returns `{counts, items, csv}`. Values must fit their field's type. A changed field carries `person` (`confirmed` or `corrected`) and `was`; its quote stays only if it was a checked one that states the new value. Nothing is stored, and the changes are not in the audit log; for that, save the record and use `/records/<id>/changes`. Not for `policy` records, which have the obligations register. |
| `POST /documents/link` `{"source"}` · `GET /documents/file?link=` | The original file, always as a download. The link works for 60 seconds and only for whoever asked for it. |
| `POST /admin/reindex` | Runs `sync()` in the server and swaps the index in. Admin key only. |
| `POST /admin/documents?filename=dir/x.pdf` (bytes) · `POST /admin/documents/archive` `{"source"}` · `POST /admin/documents/restore` `{"source"}` · `DELETE /admin/documents?source=` | Add or replace (new version), archive (file kept in `.archive/`, not searchable), restore, delete for good. Each runs a sync and writes an audit record. 409 `READ_ONLY` when the documents folder is mounted read-only. Admin key only. |
| `GET /admin/audit?since=&until=&type=qa\|extract\|record\|document\|register&status=&user=&limit=` | Audit records, newest first. Admin key only. |
| `GET /admin/evals` · `POST /admin/evals` `{"dataset", "mode": "retrieval-only"\|"full"}` · `GET /admin/evals/<id>` | Test sets found under `EVALS_DIR`, past results, and runs of the same eval runner as `npm run eval` (one at a time; results land in the usual results folder). Admin key only. |

- **Auth:** `Authorization: Bearer <key>`; `API_KEYS` / `ADMIN_API_KEYS` as `label:key` pairs, keys ≥ 24 chars, compared in constant time. The server refuses to start without keys. Labels appear in the request log.
- **Obligations register:** `GET /obligations` (`?format=csv`) returns every indexed document with the lines read from it. `POST /admin/obligations` (`{"sources": [...]}`, or nothing for all new, changed and failed ones) reads them in the background, one at a time through the same queue as questions, so people asking get their turn between documents; `DELETE` stops after the current one. CSV and JSON files are read only when named. Each line is checked on its own: a line whose quote isn't in the document is set aside, and a deadline, number or "not" that the quote doesn't contain is flagged. When a file changes, its lines are marked as changed until it is read again, and the sentences that were reworded, added or removed are listed at once, by comparing the text (no model). After the next reading, a confirmed line whose quote was reworded offers the new wording. Admins decide on lines with `POST /admin/obligations/review` (confirm, correct, remove, or add a missed duty from its sentence; `DELETE` takes it back). A quote always comes from the document, never from a person, and corrected wording is held to it. Decisions are stored apart from what the AI read and matched to the new lines by quote when a document is read again: a confirmed line stays even if the AI misses it, says "Quote missing" if its quote is gone, and where a match isn't certain both lines are shown. A document that has changed must be read again before its lines can be decided on. Each decision is in the audit log (type `register`). **Backups:** before the first change of a day, the register is copied to `register-backups/<date>.json` beside it; the newest 30 are kept. To restore, stop the app, copy one over the register file and start again. They guard against mistakes and a damaged file, not against losing the disk: include the folder in your normal backups. Deleting a document for good removes its text from the copies too. Saved in `REGISTER_PATH` (default `obligations.json` beside the index, owner-only); it holds document text whatever `AUDIT_LOG_CONTENT` says, like the index. Archiving hides a document's lines, deleting it for good removes them. First run with qwen2.5:7b on the seven sample documents (2026-12-21) [measured]: 7 min 40 s, 42 to 106 s per document, 24 lines, no quote rejected and no line flagged. Compared by hand with the documents: 17 are obligations, 5 are permissions or entitlements ("may work remotely", "receive 22 days"), 2 are borderline. At least 9 duties were missed, and 5 of those sit in a section another line came from, so a list of sections nothing was taken from doesn't point to them (for example "Never share accounts"). One deadline inside a quote ("on the same day") was left empty. Two word checks (`src/register/duties.ts`, no model) were added for this: sentences that sound like a duty but have no line are listed under the document and in the CSV, and lines whose quote only allows or gives something are labelled "permission or benefit". Replayed on the same 24 lines [measured]: 6 of the 9 missed duties are now listed as sentences and the other 3 sit in sections listed as having nothing, with no false pointers; 6 of the 7 lines that aren't clear obligations are labelled, and no real one is. The rules were adjusted on those documents, so the fairer test is the example studio's seven documents, unseen when the rules were written: 9 of 14 duties found, among 15 sentences listed. After adding "due" and "payable": 11 of 14, among 15. On KatoCode's product pages, which are descriptions and not policies, only about 3 of 12 listed sentences were duties. What counts as a duty was judged by one reader (Claude). The checks read English wording only and miss duties stated as plain facts ("Your manager assigns you a buddy"). **Who and deadline (2026-12-21)** [measured with `npm run eval:register`, which scores the register against a written list of the sample documents' 26 duties, `evals/register.jsonl`]: asking the model for "who" on each line changed what it finds: 22 of 26 duties instead of 17, with 1 more listed to check and 3 missed (all three are in sections listed as having nothing). It reads slower: 11 min instead of 7 min 40 s for the seven documents, with other work running on the laptop for part of it. The model itself left out plain deadlines (14 of 18 right) and named who for 1 of the 4 found duties that name someone, so code now fills those from the checked quote (`src/register/details.ts`): 18 of 18 and 4 of 4 on the same run. Those rules were written on these documents; on the unseen studio documents they named nobody wrongly and took one time limit for a deadline that isn't one ("bugs reported within 30 days of launch"). A line whose sentence names nobody says "Not named", and the document's own "applies to" is shown above. Treat the register as a checked first draft, not a complete list.
- **Saved records:** the page saves every record as it is read, one file each in `RECORDS_DIR` (default `records/` beside the index, owner-only files). A record belongs to the key label that read it; every other key, admin keys included, gets a 404. People who share a key share its records, so give each person their own. An admin can still see what was extracted in the audit log if `AUDIT_LOG_CONTENT=full`. The files hold document text whatever that setting says, like the index and the register. The model's result and the person's changes are kept apart, so a change can be taken back; each change and deletion is in the audit log (type `record`, with the old and new value, hashed in `hashed` mode). A record goes when its owner deletes it, when the document in the app it was read from is deleted for good, or `RECORDS_RETENTION_DAYS` after it was read (0 = never; checked at start-up and daily). Records of uploaded files have no link to a document in the app and stay. There are no automatic backup copies: include the folder in your normal backups. A file that can't be read is skipped, left in place and reported in the server log.
- **Repeated questions:** the same question (ignoring spacing, closing punctuation and the first letter's case) gets the earlier checked result without the model and without queueing, as long as the indexed text is unchanged. Any add, replace, archive, restore, delete or edit empties the memory; a sync that finds nothing new doesn't. Errors, withheld answers and answers with a flagged part are never repeated. Kept in memory only (up to 500, gone on restart), marked `reused` in the reply and `reusedFrom` in the audit log, counted separately in the daily report and left out of its times. `ANSWER_REUSE=false` turns it off; evals always run without it.
- **Queue:** `LLM_CONCURRENCY` model calls at once (1 for Ollama, 4 for cloud), up to `API_MAX_QUEUE` waiting, then 503 with `Retry-After`. Batch files go through the queue one at a time, so a batch doesn't block people asking questions for its whole duration.
- **Limits:** `API_MAX_BODY_MB` (413 beyond it), request timeout follows `OLLAMA_TIMEOUT_MS`.
- **Reload:** the server watches the index file and reloads when `npm run sync` (e.g. from cron) replaces it; a failed reload keeps serving the previous index.
- **Request log:** one JSON line per request on stdout: time, method, path, status, ms, key label. No question text or document content (that's the audit log, step 5).
- **Binds to 127.0.0.1 by default.** For other machines put it behind HTTPS (Caddy, the cloud load balancer, or the client's reverse proxy) rather than exposing the port.

[measured] Live run on the Intel laptop with `qwen2.5:7b` + `bge-m3`: equipment-return question answered with the PDF page-2 citation (77 s, first call incl. model load; next questions ~32–45 s); 401(k) question declined at the search gate without a model call; PDF upload extracted in 72 s; 2-file batch (Markdown + Word) to CSV in 115 s; CLI sync picked up by the running server within 2 s; second concurrent question queued and completed after the first.

### Done: web page for staff (`server/ui/`)

Open the server's address (`http://<host>:8080/`) in a browser. The two main jobs:

- **Ask:** the answer with each source (document, section or page) and the exact quoted sentence. If a quote couldn't be matched it says so; questions the documents don't cover get a plain "not in the documents"; ambiguous ones get the clarifying question. A seconds counter shows while the local model works (often a minute or more on CPU).
- **Records** (under More): pick files (up to 15 MB each; they are read one by one, and each record appears when it is ready), pasted text, a document already in the app or a fictional example, and a record type; each record shows its fields with evidence quotes, flags "needs review" items, lets you confirm, correct or undo each value of a contract, invoice or custom record, and offers JSON and CSV downloads from the same run.

Sign-in is the person's API key, pasted once: it's kept for the browser tab only, or on the device if they tick "Remember". Everything they do is audited under the key's label, so give each person (or team) their own key.

No build step and no third-party code: plain HTML, CSS and JavaScript, read into memory at start-up and served from a fixed list of paths. The page is sent with a strict Content-Security-Policy (only this server's own script, styles and API; no inline code; no framing), and all document and answer text is inserted as text, never as HTML, so a document can't inject anything into the page. A test enforces the latter.

## 3. Document lifecycle and access control

### Today

`ingest()` walks `DOCS_DIR`, re-parses and re-embeds **everything**, and atomically replaces the index file. So:
- **Add / update:** drop or replace the file, re-run ingest. Correct, but re-embeds every document (cost with Voyage, time with local models).
- **Remove:** delete the file, re-run ingest; it's gone from search. Nothing else stores document text except the index, logs (see §4) and traces (chunk ids only).
- **Superseded versions:** if both `policy-v1.pdf` and `policy-v2.pdf` are in the folder, both are searchable and the model may cite the old one. Nothing detects this today.
- **Failures:** unreadable files are listed in the report (`failures`) and skipped; the rest of the index still builds.
- **Quarantined paragraphs:** printed, not saved; no one reviews them later.

### Operating rule for the pilot

`DOCS_DIR` is the single source of truth. Only current documents live there; old versions go to an `archive/` folder **outside** `DOCS_DIR`. Re-index after every change set and keep the ingest report.

### Done: `npm run sync` (incremental re-index)

- The index file now carries a manifest: per file its path, sha256, title, chunk ids, quarantined paragraphs and when it was indexed, plus the chunking/sanitize settings used.
- `npm run sync` (or `service.sync()`): unchanged bytes → chunks and vectors reused; new/changed → parsed, sanitized, chunked, embedded; gone → dropped. A changed file that now fails to parse is dropped too and reported with `wasIndexed: true`, so an unreadable new version never leaves the old one searchable. Falls back to a full rebuild, and says why, when there is no previous index, the embedder changed, or chunking/sanitize settings changed.
- Before a file is read, its content is checked against its extension, and a Word file that unpacks to more than 200 MB is refused (`src/ingest/fileCheck.ts`). PDF and Word files are opened in a separate thread, up to 2 minutes and 1 GB of memory each (`src/ingest/isolated.ts`). This limits time and memory; it is not a sandbox. For a malware scan see "Malware scan and redaction" below.
- Files the app writes are readable by its own account only (to encrypt them, see "Encryption" below). At start it also closes an index, register, trace file and reports left open by an earlier version.
- Deleting a document for good also removes its text from the register, saved records, indexing reports and the audit log. The questions, file names and times stay. Backups are not touched.
- Every ingest and sync writes a report to `INGEST_REPORT_DIR` (default `logs/ingest/`): added / updated / removed / unchanged, failures, quarantined paragraphs, possible duplicates. Exit code 1 if any file failed.
- Duplicate warnings: same content, same extracted title, or same file name once version endings are stripped (`-v2`, `_2025-01`, `(1)`, `final`, …). [measured] With a `travel-expense-v2.md` added next to the original, the meal-limit question retrieved both versions at 0.620 and 0.615, so the model could have cited either; the sync warned about exactly that pair.
- Writes are serialized within a process; after saving, the service swaps in the new index (`reloadIndex()`); requests already running finish on the old one.
- [measured] Re-sync of 9 unchanged documents with `bge-m3`: 1.4 s vs 14.6 s for a full rebuild.
- A separate API server picks up a CLI sync by watching the index file (`API_WATCH_INDEX`), or runs the sync itself via `POST /admin/reindex`.

Change the chunk id from `${source}#${i}` to include a content hash prefix so a cited chunk id in an old log can be traced to the exact text that was indexed at the time.

### Encryption

Off by default. When it is on, these are stored encrypted: documents (archived ones too), index, obligations register and its copies, saved records, question log, indexing reports, audit log and operations reports. File names are encrypted as well; on disk a file is called something like `documents-5e2f….kdoc`.

**Turn it on**

1. `npm run encryption -- new-key` makes a master key in `~/.katodoc/master.key`. It must not be in a folder with the data.
2. **Copy that file to a safe place apart from the data and its backups,** such as a password manager. Without it nobody can open the data again.
3. Add the `MASTER_KEY_FILE=` line it prints to `.env`, and stop the app.
4. `npm run encryption -- on` lists what would be encrypted. `npm run encryption -- on --delete-originals` does it: every file is encrypted, read back and compared, and only then are the originals deleted. If it stops halfway, run it again.
5. Start the app. `npm run encryption -- check` opens every file, which is also the way to test a restored backup.

**From then on**

- Add and remove documents on the page. A file put into the folder by hand is not used until `on --delete-originals` is run again; the app warns about it at start.
- Back up the data folders **with `data-keys.json`** (beside the index), and the master key separately. Neither opens anything without the other.
- The app doesn't start with a missing or wrong key, or without the setting once files are encrypted, so it never looks empty by mistake.
- `npm run encryption -- change-key <file>` switches to another master key without rewriting the files. Do this when somebody who had the key leaves. If somebody may have copied the data keys too, replace those: `off --delete-encrypted`, then `on --delete-originals`.
- `npm run report -- --full` prints the daily report, which is stored encrypted.

**In Docker:** see the two volumes in `deploy/compose.yaml`. Run the commands with the app stopped, which they can't check from another container: `docker compose stop app`, then `docker compose run --rm app encryption on`. Not tried yet.

**What it protects, and what it doesn't**

- It protects a stolen disk, a copied folder and a leaked backup. A changed file, or one copied from another place, doesn't open.
- It does not protect a running server: KatoDoc must read a document to search and quote it, so whoever runs the server and holds the key can read everything. This is encryption at rest, not end-to-end.
- The sizes, number and dates of files stay visible, and so does the kind (document, record, log).
- Somebody who can write to the disk can put back an older copy of a file, or remove a file or lines from a log, without the app noticing.
- Deleting the originals doesn't wipe them from the disk: they can remain in its free space, in snapshots and in earlier backups. Use full-disk encryption as well (FileVault, LUKS).
- Test sets and their results under `evals/` and settings in `.env` are not encrypted.

How it works: the master key encrypts the data keys in `data-keys.json`; each file gets its own key derived from a data key. The organisation, workspace, kind of file and name are bound into each file (`src/crypto/`, `src/storage/`).

### Database

**A single install doesn't need one.** It is for several organisations in one install, see the next section.

1. Create an empty database with your PostgreSQL's administrator, for example `createdb katodoc`.
2. Put `DATABASE_ADMIN_URL=postgresql://admin:password@localhost:5432/katodoc` in `.env`. This login must be allowed to create roles. Special characters in the password are written as in web addresses (`@` is `%40`). For a database on another computer add `?sslmode=verify-full`; without it the address is refused.
3. `npm run migrate` shows what would be applied, `npm run migrate -- --apply` applies it.
4. Make the server's login, in `psql`: `CREATE ROLE katodoc_server LOGIN IN ROLE katodoc_app;` and then `\password katodoc_server`. Put it in `DATABASE_URL`.
5. `npm run migrate` again: it now also checks that this login can't get past the separation between organisations. Then take `DATABASE_ADMIN_URL` out of `.env`.

How organisations are kept apart:

- Every table has row security. Each transaction names one organisation, and the database shows and accepts only that one's rows. A query that forgets its filter finds nothing of another organisation; a transaction that names none finds nothing at all.
- The server's login can't switch this off, own a table, or delete an organisation. A login with more rights is refused.
- The security log can only be added to and read. Entries are numbered and linked by hashes, so a changed or missing one in the middle shows. Entries cut off at the end don't show yet.
- This protects against mistakes in KatoDoc's code, not against somebody who has taken over the server or administers the database.
- File names, workspace names, and names and email addresses of people are readable in the database. Document text is not in it.

Tested on PostgreSQL 14 and 15. Not yet on 17 or 18, which are the versions to install.

### Several organisations

**Not ready for clients.** With `TENANCY=multi` one server holds several organisations, each with its own documents, questions, register, records and logs. People sign in on its pages (below); everything the pages do also works through the API. Installing it for clients is not covered yet (step 9 of [the plan](RFC-MULTI-TENANCY.md)). A single install is unchanged.

To try it on your own computer:

1. Set up the database as above.
2. Make a master key: `npm run encryption -- new-key`, and keep a copy apart from the data. Everything stored is encrypted here; without the key the server doesn't start.
3. In `.env`: `TENANCY=multi`, `MASTER_KEY_FILE`, `PUBLIC_URL=http://localhost:8080`, `AUTH_SECRET=` (from `openssl rand -base64 32`) and `MAIL_FOLDER=mail-out`. Emails are then written to that folder, not sent.
4. `npm run organization -- --address acme --name "Acme" --owner anna@example.com` opens an organisation and invites its first owner. If the invite runs out, the same command sends a new one.
5. `npm run serve`, then open the link in the newest file in `mail-out`.

For programs: accounts and members are in `server/auth/routes.ts`. Documents and questions are the routes at the top of `server/app.ts`, under `/o/acme/w/main`, for example `POST /o/acme/w/main/ask`. Programs with an access key can use the short address (`POST /ask`): the key says which workspace.

On a server, `PUBLIC_URL` must be `https://`. KatoDoc doesn't speak https itself, so a proxy such as Caddy or nginx stands in front, is the only way in, and sets `X-Forwarded-For` and `X-Forwarded-Proto` itself. Then set `TRUST_PROXY=true`. Emails need `SMTP_URL` and `MAIL_FROM`.

The pages:

- **Invite, sign-in, new password.** The links in emails open `/invite` and `/reset`. The secret part of a link stands after the `#`, so it reaches no server log, and the page takes it out of the address at once. Owners and admins set up their second factor before anything opens; the QR code is drawn in the browser.
- **The app** as in a single install, for the workspace named in the header. Somebody with several gets a list there. The address names the organisation, the workspace and the tab, so a link leads a colleague to the same place, if they may see it.
- **Documents:** who added one and when, whether it was checked for malware, who may read it, the original file, and files that couldn't be read, with a way to try again.
- **Members** (owners and admins): invite, change a role, remove.
- **Audit log:** the type "Security" shows the security log and checks it.
- **Workspaces** (owners and admins): make one for each client or matter, rename it, and choose who may open it.
- **Settings:** for everybody the own account and how this workspace treats documents, as the server reports it, including that whoever runs the server can technically read them. For owners and admins also personal data, access keys and limits; for owners how long things are kept, the export and the deletion.

A single install doesn't serve or load any of this.

How it works:

- **Accounts** are only made with an invite. An invite is for one email address, works once and ends after 7 days. It stops working if its sender leaves or gets a lower role.
- **Passwords** have at least 12 characters and are stored as scrypt hashes. A new password ends every other session. Only the person can reset it, by email; an organisation's admin can't.
- **Second factor** (authenticator app, 10 backup codes): owners and admins can't do anything in an organisation without it.
- **Sessions** end after three days without use. Membership and role are looked up at every request, so a removed member is out at once.
- **Roles:** owners and admins manage members, invites and access keys. Only an owner can make, change or remove an owner, and the last one stays.
- **Access keys** work in one workspace and end after a year unless you choose otherwise. They can't manage people or keys. When a member is removed, their keys go on working; the answer lists them for you to check.
- **Organisations are kept apart** three times: the address is looked up together with the person's membership or the key, each workspace has its own index, files and answer memory, and its files are encrypted with its organisation's key. Another organisation's address, document or record gives the same 404 as one that doesn't exist. An organisation named in a body, header or query is not read. `test/isolation.test.ts` tries every route from outside; a new route without such a test fails it.
- **Shared by all:** the model and search model and their settings. In front of the model each organisation has its own queue and they take turns, so one that sends a lot doesn't keep the others waiting for all of it. `ANTHROPIC_SPEND_LIMIT_USD` is one total for everybody.
- **Limits for each organisation:** documents, storage, questions and files read a month, and money if the model's prices are set (`ORG_MAX_…` in `.env.example`). For one organisation: `npm run organization -- --address acme --limit questions=8000`. Work is counted before it starts, so requests at the same moment can't go over; what fails isn't counted. Months are calendar months in UTC. Owners and admins see what is used: `GET /o/acme/usage`.
- **Security log:** who signed in, and who changed members, keys, documents or settings. Owners and admins read it with `GET /o/acme/log` and check it with `GET /o/acme/log/check`. Each entry holds the hash of the one before, and once a day the newest hash goes to `WORKSPACES_DIR/.log-hashes` and the server's log. So a later change in the database shows. It isn't prevented, and somebody who can change the database, that folder and your copies of the server's log can hide it.
- **Test sets** (`/admin/evals`) don't exist here: they belong to the installation. Neither do commands that work on one organisation's files (`sync`, `ask`, `report` and so on); they stop with a message.
- **Error messages** about the server's settings, folders or model go to its log. Clients only read that something is wrong.
- **Retention** runs once a day, also in workspaces that nobody uses. An owner can choose a shorter time than `AUDIT_RETENTION_DAYS` and `RECORDS_RETENTION_DAYS`, never a longer one, and at least 90 days for the security log: `POST /o/acme/retention` `{"questions": 90, "records": null, "securityLog": 365}`. `null`: as the server is set; the security log is then kept.
- **Export** (owners): `POST /o/acme/exports` makes a zip in the background, `GET /o/acme/exports` says when it is ready, `GET /o/acme/exports/<id>/file` downloads it. It has the original files, everybody's records, the register, members, invites, the questions log and the security log. On the server it is encrypted and gone after 24 hours; the downloaded file is not encrypted.
- **Deletion** (owners, with their password and the organisation's name): `POST /o/acme/delete`. Nobody can open it from that moment, and every owner gets an email. For 7 days an owner can stop it (`POST /me/keep-organization` `{"address": "acme"}`), or you with `--keep`. Then its files, its database rows, its logs and its key are deleted, and the accounts of members who are in no other organisation. What stays is a receipt with dates and numbers: `npm run organization -- --receipt <id>`.
- **Requests started by other websites** are refused, by their `Origin`.
- **Limits against misuse:** 10 wrong passwords per account and 60 attempts per address in 15 minutes, 600 requests a minute per person or key and 3,000 per organisation. They are kept in memory. Only one server can use a database: a second one stops with a message.

Good to know:

- Somebody who knows a person's email address can use up their 10 attempts and keep them from signing in for 15 minutes.
- Somebody who loses both phone and backup codes: `npm run organization -- --remove-second-factor anna@example.com`. Agree first how you make sure who is asking: afterwards the password alone lets them in, until they set up a new one.
- **What deletion doesn't reach:** backups of the database and the files until you replace them, the server's log (ids, no names), and what the provider of a cloud model keeps under its own terms. Tell the client. After restoring a backup from before a deletion the organisation is back, and its receipt is gone: compare with `organization deleted` in the server's log and have it deleted again.
- Whether the security log may be deleted with the organisation, or has to be kept for a time, is a legal question. Ask a lawyer before the first real client.
- **Back up three things:** the database, `WORKSPACES_DIR` and, elsewhere, the master key. The database holds each organisation's data key, so database and files only open together. If one of them is missing, the server says so instead of starting an empty organisation.
- The master key can't be changed yet with several organisations.
- There is no limit for pages. Storage, questions and spending cover it: how many pages a file has is only known after it was read.
- An export reads everything of the organisation. They are made one after another, at most 5 a day for each organisation.
- A document is open to its workspace unless it is restricted (below). A workspace is open to the whole organisation or limited to chosen people (next paragraph).
- The database connection must be a direct one: a pooler that shares connections between transactions breaks the rule of one server.
- Losing `AUTH_SECRET` signs everybody out and makes every second factor unusable. Keep a copy with the other secrets.

**Workspaces.** Owners and admins see all of them with `GET /o/acme/workspaces` and make one with `POST /o/acme/workspaces` `{"name": "Contracts", "access": "restricted", "people": [member ids]}`, or `{"name", "access": "organization"}` for everybody. The same body to `POST /o/acme/workspaces/contracts` changes the name and who may open it.

- Owners and admins can open every workspace. For anybody else a restricted one they aren't listed for gives the same 404 as one that doesn't exist, from the next request after they are taken off the list. A request that is already running still finishes.
- The address is made from the name and stays when the name changes, so links go on working.
- Somebody invited has to join before they can be put on a list, and can open every unrestricted workspace as soon as they join.
- An access key goes on working in its workspace, whoever is on the list.
- The security log says who made, renamed, limited or opened a workspace, and each person put on or taken off a list.
- An organisation can have 200. A workspace can't be deleted on its own yet, only with the organisation.

**Restricted documents.** `POST /admin/documents?filename=…&access=restricted` uploads a document that only owners and admins can read. `POST /admin/documents/access` `{"source", "access": "restricted", "readers": [member ids]}` says who else may; `{"source", "access": "workspace"}` opens it again.

- For everybody else the document doesn't exist: not in the list, the search, the prompt, repeated answers, the register, extraction, their own saved records or downloads. A new list of readers holds from the next request on.
- Owners, admins and admin keys always read everything. Member and viewer keys never read a restricted document.
- A new version, the archive and restoring keep a document restricted. A document the database doesn't know, for example after restoring an older backup, is closed until an admin opens it.
- What somebody copied, exported or downloaded before stays with them.

### Malware scan and redaction

**Malware scan.** Off by default; the document list then shows `"scanner": "none"`. With `FILE_SCANNER=clamav` and `CLAMAV_ADDRESS` (`host:port` or a socket file) every file goes to a ClamAV daemon before it is stored, read or indexed.

- If the daemon can't be reached, new files are refused. Documents already indexed stay.
- Documents indexed before the scanner was set up are scanned at the next indexing. Scanned ones are not scanned again with newer signatures.
- ClamAV's `StreamMaxLength` must be at least `API_MAX_BODY_MB`. The connection isn't encrypted: same machine or a private network only.
- Tested against a stand-in that speaks ClamAV's protocol, not against a real ClamAV. Try the EICAR test file before relying on it.

**Redaction** replaces what it finds with, for example, `[access key removed]`, before indexing and before the model sees it. The original file stays as it is and can be downloaded.

- Secrets (private keys, access keys and tokens, passwords in addresses and after labels): on, `REDACT_SECRETS=false` turns it off.
- Personal data (email addresses, phone numbers, bank accounts, payment cards): off. On for everybody with `REDACT_PERSONAL_DATA=true`, or for one workspace with `POST /admin/redaction` `{"personal": true}`, which reads all its documents again. Contact emails are then missing from records too.
- **It finds patterns and misses things:** names, street addresses, a password in an ordinary sentence, text in pictures. It is not anonymisation.
- Register lines, saved records and logs made before it was turned on keep what they had.

### Access control in a single install

This is the state without accounts; with several organisations see "Restricted documents" above.


Today every indexed chunk is searchable by every user. For a pilot that's acceptable if the document set is agreed to be readable by all pilot users. For production:
- Assign groups per folder (`DOCS_DIR/hr/` → `hr`, `DOCS_DIR/all/` → `everyone`) via a small `access.json`.
- Store `groups[]` on each chunk; `Retriever.retrieve(query, { groups })` filters **before** scoring and top-k, so restricted text never reaches the prompt.
- User groups come from the SSO header. The citation check already restricts citations to retrieved chunks, so a filtered chunk can never be cited.
- If isolation requirements are strict (HR vs. everyone), use separate indexes per group rather than filtering one index.

---

## 4. Monitoring, audit logs and quality control

### What is logged today (`TRACE_LOG_PATH`, one JSON line per operation)

| Field | Content |
|---|---|
| `traceId`, `operation`, `startedAt`, `totalMs` | id, `ask` / `extract` / `ingest`, timing |
| `stages` | ms per stage (`retrieve`, `generate`) |
| `usage`, `embeddingTokens`, `llmCalls`, `estCostUsd` | tokens and estimated cost (cost is `null` with Ollama) |
| `retrieval` | retrieved chunk ids + scores |
| `outcome` | the outcome strings listed in §0 |
| `error` | `{code, message}` with the typed `AppError` codes |
| `attributes` | `topScore`, `minScore`, `model`, `servedByFallback`, citation counts `{valid, invalid}`; for extraction `spec`, `attempts` |

**Not logged:** the question, the answer, the quoted text, which citations were rejected and why (the `QaResult` returned to the caller has them in `citationIssues`, but the trace only keeps counts), the user, the index version. Traces are good for latency/cost/outcome dashboards but are **not an audit log**.

### Done: audit log (`src/observability/audit.ts`, `npm run audit`)

Written by the service, so the API, the CLI and any future caller are all covered. One JSON line per question or extraction in `AUDIT_LOG_DIR/<UTC date>.jsonl`, files created owner-read/write only (0600).

| Question record | Extraction record |
|---|---|
| `userId` (API key label, or `cli`), `traceId`, `at`, `latencyMs` | same |
| `indexVersion` (when the index was built), `embedder`, `model` | `kind`, `model` |
| `question`, `status`, `decidedBy` (retrieval / model / verification) | `file` (name, sha256, bytes) or `input` (sha256, length) |
| `answer`, `citations` (chunk, source, section/page, quote) | `status`, `attempts`, `issues` |
| `rejectedCitations` (chunk, quote, why), `clarifyingQuestion`, `declineReason` | `record` (the extracted data) |
| `retrieved` (chunk ids + scores), `error` | `error` |

- **`AUDIT_LOG_CONTENT`:** `full` stores text; `hashed` replaces question, answer, quotes, reasons, issues and extracted records with HMAC-SHA256 under `AUDIT_HASH_SECRET` (required, 32+ chars; plain hashes of short questions could be guessed). Source names, sections, scores, statuses and file hashes stay readable in both modes: which document, not what it says. The same question always gives the same hash, so repeats can still be counted. `off` writes nothing.
- **Retention:** `AUDIT_RETENTION_DAYS` (0 = keep); the server deletes older daily files at start-up and daily.
- **Failure handling:** a failed write is logged to stderr and counted in `/health` (`audit.writeErrors`) but doesn't fail the request. Watch that counter.
- **Evals don't write audit records**; they're not user activity.
- **Review:** `npm run audit -- --since 2026-12-01 --status insufficient_context` for the weekly "what couldn't it answer?" review; `--user`, `--type`, `--json` for raw records.

Agree the content mode and retention with the client in writing before the pilot.

### Monitoring for a single-tenant install

No metrics stack needed for a pilot. **Done:** `npm run report` / `kb report` (`src/observability/report.ts`), daily by cron (the install prints the line), over the trace file plus the audit log. It writes `<REPORT_DIR>/<date>.md` and `.json` (owner-only), prints a summary, optionally posts the summary to `REPORT_WEBHOOK_URL` (https only; counts and alerts, never question text), and exits 1 on a critical or warning alert. `--days 7` for the weekly review, `--date`, `--today`. It covers:
- volume per day, p50/p95 latency, error count by code
- outcome mix: answered / declined (by gate) / clarification / answered with citation issues
- extraction: ok / repaired / invalid
- cost per day (cloud only)
- per user (key label), the previous period's volume for comparison, and, in the file only, the text of declined questions (audit `full` mode)

Implemented alerts: **critical** on any `LLM_UNAVAILABLE`, `LLM_AUTH`, `INDEX_MISSING`, `INDEX_INCOMPATIBLE`, `EMBEDDING_API` or `CONFIG` error; **warning** when the error share exceeds `REPORT_MAX_ERROR_RATE` (0.05) or the slowest 5% of questions exceed `REPORT_MAX_P95_MS` (120 s, set to the agreed limit); **notice** when more than `REPORT_MAX_RETRIEVAL_DECLINE_RATE` (30%) of at least 5 questions found no document, or an answer had a quote that didn't match. Email isn't built in: use the webhook, or mail the cron output.

Original plan, for reference: alert (email or webhook) on: any `LLM_UNAVAILABLE` / `LLM_AUTH` / `INDEX_*` error, error rate above a threshold, p95 latency over the agreed limit. Rising `abstained:retrieval` usually means users ask about documents that aren't indexed: review those questions weekly with the client; it's the best source of new documents and new test cases.

Rotate logs (logrotate or size-based) and back up `/data/index` and the manifest with the docs; the index can always be rebuilt from docs, logs cannot.

### Regression testing before every update

The client's 15–25 questions become `evals/clients/<client>/dataset.jsonl` in the existing format (`question`, `expect.status`, `sources`, `sections`, `facts`, `forbidden`; extraction cases with `file` and expected fields). Include questions the documents can't answer and at least one ambiguous one.

Gate, run on a staging copy before deploying any change (code, model, prompt, embedder, top-k, or a large document change):

```bash
npm run eval -- --retrieval-only            # seconds, no LLM: did search still find the right sections?
npm run eval -- --min-pass 0.9              # full run; non-zero exit below the agreed bar
```

**Done (build step 1):** `--dataset`, `--docs` and `--index` flags, client folders under `evals/clients/` (see its README). Evals build their own index in `evals/.index/`, refuse to run against `INDEX_PATH`, and write results and traces to the client's folder, not the production log. **Done (build step 8):** baseline comparison (`evals/compare.ts`). Each run is compared case by case with the accepted baseline for its mode (`results/baseline-full.json`, `baseline-retrieval-only.json`): fixed, **broken**, still failing, new and missing cases, plus changed settings (model, embedder, dataset) as the likely cause. Any broken case exits 1 unless `--allow-regressions`; `--save-baseline` accepts a complete run. The install saves the first passing run as the baseline. Tested in the container too (fresh install of the example client): the first eval was saved as the baseline, a re-run of the install compared against it ("no case changed"), and `kb report --today` wrote `/data/logs/reports/<date>.md` (owner-only) listing the declined question with its user [measured]. That run caught the eval source files being listed one by one in the Dockerfile; it now copies `evals/*.ts`. Tested on this repo: the 28/29 run is the accepted full baseline; the retrieval baseline re-ran with "no case changed"; switching the embedder to word matching listed 15 broken cases, named the embedder change and exited 1 [measured]. Keep results files as the record of what was verified before each release.

Local models are not fully consistent run to run [measured: the injection case gave three different responses across runs]. For the gate, either run the suite twice and require both to pass the bar, or set temperature 0 (already set for Ollama) and accept the residual variance in the agreed bar.

---

## 5. Build order for the first pilot

Pilot-blocking first; each step is testable on its own.

| # | Build | Why first | Size |
|---|---|---|---|
| 1 ✅ | `--dataset` / `--docs` / `--index` flags in `evals/run.ts`, client eval folder layout, eval index isolated from `INDEX_PATH` | Discovery produces the client's test set in week 1; everything after is judged by it. | small |
| 2 ✅ (`bge-m3`, gate 0.35) | Ollama embedding adapter (`src/embeddings/ollama.ts`) + pick model with `--retrieval-only` | On-prem promise ("nothing leaves") is false with Voyage and weak with the lexical embedder. Skip if the client chose cloud. | small |
| 3 ✅ | `reloadIndex()` in the service + `npm run sync` with manifest, deletions, saved ingest report, duplicate warning | Documents change during the pilot; stale policies must not stay searchable. | medium |
| 4 ✅ | HTTP API (`server/main.ts`, `node:http`): `/health`, `/ask`, `/extract`, `/extract/batch` (JSON/CSV), `/admin/reindex`; API-key auth; model request queue | The team can't use a CLI. | medium |
| 5 ✅ | Audit log with content switch + `rejectedCitations` | Needed before real users ask real questions; agree retention first. | small |
| 6 ✅ | Single-page web UI served by the API | Day-to-day use for non-technical staff. | small–medium |
| 7 ✅ | `Dockerfile`, `compose.yaml`, install script (pull pinned model, create volumes, first ingest, run eval gate) | Repeatable install on client hardware or VPS. | small |
| 8 ✅ | `cli/report.ts` daily summary + alerts; baseline diff in eval runner | Week-2 onward operations and the final pilot report. | small |

Production, after a successful pilot:

| # | Build |
|---|---|
| 9 | SSO via reverse proxy; user identity in audit log |
| 10 | Access control: groups per folder, filter-before-score in `Retriever` (or one index per group) |
| 11 | Content-hashed chunk ids; index versioning tied to audit entries |
| 12 | Scheduled sync (watch folder or nightly) with report email |
| 13 | Swap JSON store for `sqlite-vec` / `pgvector` if the corpus outgrows memory |
| 14 | Extraction specs for the client's document types beyond `policy` (each with a semantic `validate()`) |
| 15 | OCR path for scanned PDFs, if the client has them (currently a clear `INGEST` error) |

Pilot report inputs, all produced by the above: eval results on the client's set (before/after), outcome mix and latency from traces, list of questions the documents couldn't answer, ingest reports showing what was indexed and quarantined.
