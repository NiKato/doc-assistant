# Installing for a client

One install per client, on their machine or a VM of their own. Everything that belongs to the client stays in this folder:

| Path | What | Back up? |
|---|---|---|
| `client.env` | settings and access keys (owner-only, 600) | yes, securely |
| `docs/` (or `DOCS_PATH` in `.env`) | the documents; mounted read-only | client's own copy |
| `data/index/` | search index and `models.lock.json` (pinned model versions) | yes |
| `data/index/records/` | extracted records people saved; they hold document text. Kept `RECORDS_RETENTION_DAYS` (0 or missing = until deleted) | yes, for as long as agreed |
| `data/logs/` | audit log, traces, indexing reports | per the agreed retention |
| `evals/` | the client's test questions (`dataset.jsonl`) and results | yes |

## Requirements

- Docker with Compose v2.
- Ollama, one of:
  - **macOS:** installed natively (Docker on a Mac can't use the GPU). Default; nothing to set.
  - **Linux + NVIDIA GPU:** `./install.sh --with-ollama` runs it in a container (needs `nvidia-container-toolkit`).
  - **Linux, Ollama on the host:** start Ollama with `OLLAMA_HOST=0.0.0.0` so containers can reach it, and firewall port 11434 from the network.
- Disk: about 10 GB for the two models, plus the documents.

## Install

```bash
./install.sh
```

1. Writes `.env` (ports, paths, your user id) and `client.env` with a `staff` and an `admin` key, if they don't exist.
2. Builds the image (source only: `.dockerignore` keeps documents, keys and indexes out of it).
3. Pulls the models named in `client.env` if missing, and pins their exact versions in `data/index/models.lock.json`.
4. Starts the app on `http://127.0.0.1:8080/`, reachable from this machine only.
5. Indexes `docs/`. If it's empty, it stops here and tells you what to run.
6. **Eval gate:** if `evals/dataset.jsonl` exists, checks that the right documents are found for the client's questions (pass rate at least `EVAL_MIN_PASS`, default 0.9). `--full-eval` checks the answers too: slower, about 30–90 s per question on CPU.
7. Waits for `/health`.

Re-running is safe: it never overwrites settings, keys, documents, the index or logs. Re-run after pulling a new version of the code to upgrade.

## Day to day

```bash
docker compose exec app kb sync          # after documents change (only changed files are re-read)
docker compose exec app kb audit --since 2026-12-01 --status insufficient_context
docker compose exec app kb ask "How long do I have to return my laptop?"
docker compose exec app kb models        # check the models still match the pinned versions
docker compose exec app kb report        # yesterday's report (--days 7 for a week, --today so far)
docker compose logs -f app               # request log (no question or answer text)
docker compose restart app               # after editing client.env
```

Keys: edit `API_KEYS` in `client.env` (`label:key,label:key`, 24+ characters, e.g. `openssl rand -hex 24`), then restart. The label is what the audit log records, so give each person or system its own key.

**Daily report:** the install prints a cron line that runs `kb report` at 06:00. It writes `data/logs/reports/<date>.md` (with the questions the documents didn't answer, for the weekly review) and exits 1 on a critical or warning alert. Set `REPORT_WEBHOOK_URL` in `client.env` to post the summary to a chat channel; the summary has counts and alerts only, never question text.

**Before any update** (code, model, settings or a big document change): re-run `./install.sh --full-eval`. Each eval run is compared case by case with the accepted baseline in `evals/results/`, and the install stops if a case that used to pass now fails. If the change is intended and the new results are right, accept them: `docker compose exec app kb eval --dataset /data/evals/dataset.jsonl --index /data/index/eval-index.json --save-baseline` (add `--retrieval-only` for that baseline).

**When `kb models` reports CHANGED:** someone pulled a new version of a model. Answers may differ. Run the full eval, and if it passes, accept with `kb models --update-lock`.

## Making it reachable for staff

The port is bound to `127.0.0.1` on purpose. To open it to the office network, put a reverse proxy with HTTPS in front (Caddy, nginx or the cloud's load balancer), restricted to the client's network or VPN. Don't change the port binding to `0.0.0.0`: keys would cross the network unencrypted.

## Hardening already in place

The app runs as your user id (not root), with a read-only file system except `/data` and `/tmp`, no Linux capabilities, `no-new-privileges`, documents mounted read-only, and log rotation for container output. No keys or documents are in the image.
