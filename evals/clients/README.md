# Client test sets

One folder per client. Built during pilot discovery from the 15–25 questions the client's team really asks, and run before every change that ships to them.

```
evals/clients/
  acme/
    dataset.jsonl   # the test cases
    docs/           # the client's documents (optional: see --docs)
    results/        # written by each run: results JSON + traces
```

Everything under `evals/clients/` except this README and `_example/` is git-ignored: these folders hold client documents and model answers.

## Run

```bash
npm run eval -- --dataset evals/clients/acme/dataset.jsonl --retrieval-only   # seconds, no LLM calls
npm run eval -- --dataset evals/clients/acme/dataset.jsonl --min-pass 0.9     # full run, exits non-zero below the bar
```

- **Documents:** `docs/` next to the dataset if it exists, otherwise `DOCS_DIR`. Override with `--docs <dir>`, e.g. to point at the client's live document share.
- **Index:** each run rebuilds its own index at `evals/.index/<client>.json`. It never uses `INDEX_PATH` and refuses to start if `--index` points at it, so an eval can't overwrite the index a running service reads.
- **Results:** `evals/clients/<client>/results/<timestamp>-<mode>.json`, plus the run's traces in `results/traces.jsonl`. Eval traces don't go into the production trace log.
- Other flags work as with the built-in set: `--only <id-prefix|tag>`, `--concurrency`.

Try it on the example: `npm run eval -- --dataset evals/clients/_example/dataset.jsonl --retrieval-only`

## Writing cases

One JSON object per line. `sources` are paths relative to the docs folder; `sections` are headings, `Page N` for PDFs, or the last part of a nested heading.

| Kind of question | `expect` |
|---|---|
| Answerable | `"status":"answered"`, `sources`, `sections` (every section the answer needs), `facts` (strings that must appear; an array lists alternatives), optional `forbidden` |
| Not in the documents | `"status":"insufficient_context"` |
| Ambiguous | `"status":"needs_clarification"`, optionally `sources`/`sections` for the candidates |
| Extraction | `"type":"extraction"`, `"kind":"policy"`, `"file"` (relative to the working directory or the dataset folder), expected fields, `min_obligations` |

A good set for a pilot: mostly real answerable questions, 3–4 the documents can't answer, 1–2 ambiguous ones, a multi-part question, and an extraction case per document type the client wants as records. Agree the `--min-pass` bar with the client before building.
