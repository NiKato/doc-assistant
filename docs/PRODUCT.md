# Product brief

What this is, who it's for, and what is measured versus built versus planned. Numbers here come from the eval result files in `evals/results/` and the trials recorded in `docs/DEPLOYMENT.md`; nothing else is claimed.

## The wedge

**Policy answers and an obligations register for operations, HR and compliance teams, where every line traces to a quote.**

Who loses time or money today:
- **The people who own policies** (HR, ops, finance, IT security) answer the same questions repeatedly ("how long do I have to submit receipts?", "what do I do if my laptop is stolen?"), by hand.
- **Staff who get it wrong** act on a remembered or guessed answer: an expense rejected, a security incident reported a day late.
- **Whoever prepares for an audit or a customer security questionnaire** compiles "who must do what, by when, according to which policy" by reading every document and copying lines into a spreadsheet.

Why this product fits that, specifically:
- An answer is only shown with a sentence that matches the document word for word. That is what a policy owner needs before they'll let staff rely on it.
- "Not in the documents" is a normal outcome, not a failure. For policy questions, a wrong answer costs more than no answer.
- The extraction schema that exists today (`policy`: title, owner, effective date, who it applies to, obligations with deadline and evidence quote, contact) *is* an obligations register. The Obligations tab keeps it for a whole policy folder, each line with its quote, and a person can confirm, correct or add lines. The AI's list alone is a first draft: on the sample documents it found 22 of 26 duties (`docs/DEPLOYMENT.md`, "Obligations register").

Not the wedge (yet): contracts. A `contract` field template now exists (parties, dates, amount, payment terms, notice period, renewal, contact), with the same quote checks as every record, but it has only unit tests with scripted model output: no eval cases on real contracts and no measured result. Don't sell it before it has them.

## The core loop

```
Ingest            sync a folder: PDF, Word, Markdown, CSV, JSON → passages; hidden instructions removed and listed
  ↓
Ask               search → relevance gate → model answers with quotes → every quote checked word for word
  ↓                outcomes: answered with sources · "not in the documents" · "which one do you mean?"
Extract           schema → validate (real dates, emails present, evidence quotes exact) → retry with errors → ok / needs review
  ↓
Check             eval set of the client's own questions → compared case by case with the accepted baseline
                  before every change; daily report on live use (declines, errors, slow answers)
```

Each step has a visible result for the user: the Documents tab (what it knows), sources and "How this was checked" (why an answer is trusted or declined), "passed checks / needs review" on records, and the eval comparison and daily report for whoever runs it.

## Measured, built, configurable, not built

**Measured** (eval files and recorded trials; local qwen2.5 7B and bge-m3 on an Intel laptop CPU):
- Main test set: 28 / 29 scenarios passed under strict grading. The one failure: an answer cited a meal-limit quote that isn't in the document; it was flagged as unverified, not silently accepted.
- Retrieval check: the right document ranked first for 20 of 20 answerable questions; every passage an answer needs was in the top 3.
- Speed on that laptop: typical answer 35 s, slowest 5% 71 s (p50 34.9 s, p95 70.9 s). Too slow for daily use; faster hardware is estimated, not measured.
- Waiting (one trial, 2026-12-21, same laptop, first question after the model had to load): passages on screen after 0.5 s, the checked answer after 119 s, the same question again in 3 ms. Only an exact repeat is instant; a reworded question goes to the model.
- First question (one trial each, 2026-12-21, same laptop, model not loaded, same question): 81 s without the warm-up, 45 s once it has finished (it takes 37 s), 70 s when asked 10 s after it starts. It doesn't speed up later questions: of a typical 36 s, about 16 s is reading the passages found and 19 s writing.
- Example client set: 5 / 5; the Docker install ran end to end and passed its eval gate.
- **Known limit of the local 7B model (accepted 2026-12-16):** in the KatoCode pilot set (`evals/clients/katocode/`, documents written from the case-study page), it can answer a question with a related fact instead of declining: "What are the payment terms for the pilot?" got the price. Two fixes, an extra instruction and two extra output fields ("what exactly is asked", "is that stated"), were tested outside the code on 8 questions; neither changed this answer and both shifted others, so neither shipped. The case stays in the set as a failure. A larger model is the expected fix and is not measured. The same model twice stated "costs €700" for "from €700"; the claim check can't see this, because 700 is in the quote.

**Built and tested** (unit and API tests, plus live trials): web page, HTTP API, batch extraction to JSON/CSV, document list with removed hidden instructions, per-answer check details, audit log (full / hashed / off), daily report with alerts, eval baseline comparison, Docker install with pinned model versions.

**Claim check** (`src/qa/claims.ts`): real quotes don't prove an answer stays within them, so every answer is also checked for numbers and "not"-claims that none of its kept quotes contains, and those parts are flagged beside the answer (never silently removed). Replayed over the 81 distinct real answers saved from 22 full eval runs (`npx tsx scripts/replay-claims.ts`), it flagged 12. Reading them by hand: 11 did state something no kept quote contained (a 100 EUR meal limit whose quote had been rejected; "do not need specific approval"; "there is no mention of approval"; an included hour with no quote; a "No" that reverses the warranty), and 1 was a false alarm (a correct "No" whose source sentence wasn't quoted). It cannot see an omission, a wrong status, or a wrong claim built only from the quotes' own words; those 7 failing answers in the same runs went unflagged. It is reported in evals as `claimSupportRate` and is not yet part of pass/fail.

**Built, tested with scripted model output only** (unit and API tests; page checked in a browser without model calls): document versions with upload, replace, archive, restore and delete from the page (each followed by a re-index and an audit record); `contract`, `invoice` and custom field extraction with per-field checks (`ok` / `missing` / `empty` / `invalid`) and an `incomplete` status; audit log and quality-check runs in the page for admins. `contract` and `invoice` have a first small measurement: 47 of 51 fields right on six fictional documents, no wrong value shown as checked (README, "Contract and invoice measurement"). The others have no measured quality result yet.

**Configurable, not measured here:** cloud models (Anthropic for answers, Voyage for search). Switching is settings only, but no result on this page used them. A pilot measures them on the client's questions first.

**Not built:** single sign-on (access is by personal API key), HTTPS (put a reverse proxy in front), OCR for scanned PDFs (they're reported as having no text), automatic backups off the machine (the register keeps 30 daily copies beside itself, saved records none), sharing a saved record with a colleague, keeping earlier versions' files (only their hash and date are recorded), removing only the unverified sentence from an answer (today the whole answer is shown, with the unverified quote listed beside it).

## What a pilot proves

Agree these with the client before building, on 15–25 of their real questions, including ones the documents can't answer and one ambiguous one:
1. Pass rate on their test set, under the same strict grading.
2. How often it correctly says "not in the documents", and how often it wrongly does.
3. Whether every shown quote matches their documents (it should always; any miss is a bug).
4. Typical and slowest answer time on the hardware they'll actually use.
5. For extraction: share of records that pass checks first time, and whether "needs review" catches the bad ones.

## Five-minute demo

1. **Documents tab:** what it knows. Point at a document where a hidden instruction was removed.
2. **Ask** something the policy answers: show the quote, the page, and "How this was checked".
3. **Ask** something the documents don't cover: "not in the documents", and the passages it considered.
4. **Ask** something ambiguous: it asks which one.
5. **Obligations:** the register of a policy folder that was read beforehand (minutes, not seconds, on a laptop). Show a sentence the AI passed over, add it as an obligation, confirm a line, download the CSV.
