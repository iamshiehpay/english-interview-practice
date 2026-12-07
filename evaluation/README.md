# Versioned evaluation and attributed validation

## Current contract 3.3 evaluation and checkpoints

`npm run evaluate` runs the twenty synthetic cases three times through the local API with the fake provider. It saves each accepted case/repeat to `evaluation/checkpoints/v3-3.json` with an atomic write before starting the next case. Reports go to `evaluation/results/v3-3.json`, `evaluation/v3-3/`, and `docs/portfolio/v3-3-evaluation-summary.md`. Codex and paid-provider runs use separate `codex-v3-3` and `live-v3-3` checkpoint/report names. Contracts 3.0–3.2 remain historical evidence and are never overwritten by this runner. Contract 3.3 keeps the independent 1–4 dimensions and contiguous exact-quote rule, and clarifies partial relevance, support for concrete steps, transcript-internal structure, and the English-expression 3/4 boundary. The validators and release gates remain strict.

For a separately authorized 3.3 live run, `--analysis-only` durably reserves at most five model analysis requests, freezes the five question sets, and writes a mode-specific blind packet (`v3-3/codex-label-blind-packet.json` or `v3-3/live-label-blind-packet.json`) before any feedback request. Draft and independently approve twenty case labels from that packet before resuming the same checkpoint without `--analysis-only` for sixty feedback requests. The runner rejects live feedback unless the frozen blind packet and narrow, independently AI-approved labels match, then records their checksums before the first feedback call and rejects later edits. Fake-provider `--analysis-only` uses `v3-3/label-blind-packet.json` and no external model requests; `--require-blind-approval` exercises the same pre-feedback gate with fake output. An invalid or interrupted request still consumes its reservation; the default cumulative 65-request limit does not reset between phases. `--analysis-only` cannot claim release approval.

If a run stops, invoke the same command with `--resume`, including the same provider and model options. The runner validates the entire checkpoint, request ledger and frozen analyses before any new provider call, skips only saved case/repeat combinations, and makes calls only for missing combinations. A complete matching checkpoint regenerates reports with zero model calls. Without `--resume`, existing evaluation state is an error; use `--checkpoint PATH` for a new independent run. `--output-root PATH` keeps the versioned reports, analyses, checkpoint, request ledger and portfolio summary under a separate directory, useful for isolated tests.

The checkpoint binds the full fixture suite, contract version, source checksum, provider mode, model configuration and rating-run count. Each entry binds the selected question, exact input/output checksums, feedback and bilingual audit. Its companion `*.json.attempts.json` ledger and `*.slots/` directory are bound to the same identity. For live modes, the runner durably reserves one numbered slot before every analysis or feedback invocation, including calls whose response later fails validation or whose process is interrupted. An unfinished slot still counts against the budget, but it cannot lock out resumption after a crash. The default cumulative limit is 65 requests across `--resume`; more than 65 requires both separate user authorization and `--max-total-model-requests N --accept-extra-model-usage`. Changed fixtures, source, settings, missing frozen analyses or ledger, duplicate entries or tampered entries stop resumption before calls. Do not delete invalid state to trigger a silent rerun; investigate it and select a new path only for an intentionally new evaluation. A failed call is not a completed entry and is not reused. Evaluation disables the app's validation retry, so one rating run cannot silently use a second paid/subscription call. With more than one rating run (see Rating runs below) a case attempt makes that many calls by design, and a run whose output is rejected is left out when a majority of runs is still valid; the summary does not record how many runs were valid for each result.

These unkeyed checksums detect corruption and edits that do not recompute the checksums. They do not authenticate a file against someone who deliberately rewrites both the result and every checksum; the local workspace is the trust boundary.

Reports distinguish fresh feedback invocations (`providerCalls`), cumulative reserved **live** requests (`cumulativeModelRequests`), newly collected results, reused saved results and total collected evidence. Saved reads do not count as fresh calls; fake runs report zero model requests. The three-repeat stability gate still requires three distinct case/repeat results for every case and at least 90% stable dimensions. A fake run is pipeline evidence only; fresh live output and independent semantic/label review remain required for release.

Rating runs: the runner reads `COACH_GRADING_RUNS` exactly as the app does. N defaults to 1; only 1, 3 or 5 are accepted, and any other value stops the run before evaluation state is written. N is recorded as `gradingRuns` in the checkpoint identity in every mode and in the summary, so a checkpoint made with one N is refused on `--resume` with another. Each Feedback Report makes up to N rating calls (fewer when a majority can no longer be reached, or when a majority is already valid and the time budget cannot fit another call), and each one counts in `providerCalls` (a fake N=3 run reports 180 for 60 results) and, in live modes, reserves its own request slot. N above 1 on a live or Codex run needs the owner's authorization: at N=3, sixty feedback requests need 180 rating calls, more than the default 65-request cap, which is raised only with that separate authorization and `--max-total-model-requests N --accept-extra-model-usage`. Median voting is a stability measure, not an accuracy claim. It does not remove bias: an offline analysis matched all four approved dimensions in only 9 of 20 cases.

The standalone bilingual audit reports `automaticPass: true` only when all sixty expected case/repeat entries appear exactly once and each automatic bilingual pair check passes. Empty, partial and duplicate coverage report false, even when their existing entries pass.

## Simulated candidates

Every `npm run evaluate` also replays simulated candidates, answers a real learner sometimes gives badly, through `evaluation/simulated.js`. Four personas are constructed in code at run time and are never committed as fixtures: `repeating` (one sentence said over and over), `gibberish` (the same fixed-seed nonsense words in every process), `empty` (whitespace only) and `far-too-long` (100001 characters, one over the answer limit). Each persona's expected `status` and `providerCalls` sits next to its constructor.

The replay uses only the deterministic fake provider, wrapped to count every call, in every mode that writes reports, including `--live` and `--codex` runs (`--analysis-only` stops before it). Each answer goes through a fresh temporary workspace on the attempts path (answer, then its Feedback Report) and on the mock-session answer path. `empty` and `far-too-long` must be refused with 400 before any provider call on both paths; `gibberish` and `repeating` must be accepted, and every stored quote must be an exact substring of the transcript. Under the fake every rating is level 2, so the replay says nothing about rating quality.

The model-played `strong` and `weak` personas replay only from a reviewed fixture committed by hand as `evaluation/simulated/<persona>.json` (`{persona, question, transcript, expect: {status, providerCalls}}`). While a fixture is absent, its persona is listed as `not-yet-replayed` and the run still passes; a present fixture is replayed and checked against its `expect`, and a malformed one fails. The replay uses the fixture's `transcript` and `expect` only: its `question` is kept as a record of what the answer was written for and is not asked again, because the replay always answers its own fixed questions.

The committed `strong.json` and `weak.json` are synthetic answers written by an AI assistant for the generator's fixed question and accepted by a second AI reviewer; no person reviewed them and no paid generation run produced them. They show that an on-topic answer and a vague answer pass through the pipeline, nothing more.

Results go to `results/simulated-candidates.json` (under `--output-root` when given): counts and pass or fail per persona, with no transcript text. A failed persona makes the evaluation exit 1. Simulated results stay out of the sixty evaluation results, the 60-result gate, the stability gate and the release status.

### Generating strong and weak answers

```bash
COACH_LANGUAGE_PROVIDER=claude ANTHROPIC_API_KEY=... node evaluation/simulated.js generate --accept-provider-cost [--max-requests N]
```

This is the only simulated-candidate step that reaches a paid provider, and it never runs inside `npm run evaluate`. It refuses without `--accept-provider-cost`, and it refuses the fake provider (the default when `COACH_LANGUAGE_PROVIDER` is unset) and `codex` (billed to a subscription). The provider is built from the environment as the server builds it: `claude` takes its model from `COACH_CLAUDE_MODEL` (default `claude-sonnet-5`), `openai` from `COACH_MODEL`. Like the evaluation analysis freeze and read-aloud, it calls the model directly rather than through `Operations`.

For `strong`, then `weak`, it asks the model to play a candidate answering one fixed practice question, then asks for that answer's Feedback Report and validates both. Invalid output is asked for again; any other provider failure stops the run. Every call, failed or not, is reserved first on the run's own ledger, `.workspace/simulated/<run>.attempts.json`, and the run stops at `--max-requests` (default 12). In that ledger the `analysis` kind stands for a candidate answer generation, as its identity records. The 65-request evaluation ledger and cap are not touched.

The answers are written only to `.workspace/simulated/<run>/`: `<persona>.candidate.json` in the fixture shape and `<persona>.feedback.json`. The command prints counts and paths, never transcript text. `--output-root DIR` replaces `.workspace/simulated/` (tests use a temporary directory); a root inside `evaluation/` is refused. To use an answer, review it, then copy `<persona>.candidate.json` by hand to `evaluation/simulated/<persona>.json`.

## Historical contract 2 workflow

The earlier contract 2 run produced `results/v2.json`, `v2/review-packet.json`, `v2/bilingual-audit.json`, and `docs/portfolio/evaluation-v2-summary.md`. Existing v1 reports and frozen analyses remain historical English-only evidence.

`npm run evaluate:release` performs the same checks but exits nonzero while release blockers remain. The ordinary evaluation exits nonzero for automatic failures or less than90% stability; a successful regression exit does not mean MVP release approval. Rating stability is the proportion of80 case/dimension units with a three-run range of at most1 (minimum72). The historical contract 2 runner required sixty fresh calls; contracts 3.2–3.3 instead validate sixty distinct case/repeat results and reports fresh calls separately from checkpoint reuse.

The five original synthetic jobs and twenty synthetic transcripts in `v1/manifest.json` are AI-authored, not employer postings or personal learner data. Each category has five cases. Case tags expose adversarial and gap coverage. A case checksum includes exact JD, generated question, category and transcript. Existing API tests additionally cover invalid provider outputs, actual boundary rejection and operational failures.

## Human labels

For the v1.0.0 gate under [ADR 0020](../docs/adr/0020-validate-v1-with-ai-persona-loops.md), the current Codex packet is `v3/codex-review-packet.json`. Its twenty labels are drafted by a rater persona and individually approved by an independent AI reviewer. The artifact keeps the historical file name `v3/human-labels.json`, but must disclose `labelProvenance.mode: "persona-drafted-ai-approved"` and set `reviewerType: "ai"` on every approved label. The reviewer identity and time belong to each approval. This is AI-reviewed evidence, not human judgement. Real human labels remain post-v1.0.0 work.

The v3 check still requires the exact `caseId` and `inputChecksum`, four inclusive 1–4 rating ranges, a substantive rationale, verbatim transcript evidence quotes, required and forbidden findings, and bilingual semantic approval. Every approved range and finding is checked against **all three** saved feedback repeats. Required and forbidden findings are case-sensitive literal substrings of the four English and Chinese rating reasons plus the strength and priority-improvement text; evidence quotes are excluded from that search. Empty finding arrays are valid when no stable literal rule is justified. These literal checks do not replace independent semantic review of English and Traditional Chinese output.

The [post-run review of 35 contract-3.2 rating mismatches](../docs/verification/0041-prospective-rater-calibration.md) clarifies boundaries for prospective blind rater labels only. It does not revise the frozen 3.2 ranges or make that release gate pass. The saved 3.2 comparison remains 25/60 passing under the current 3.3 source, as checked by the offline historical-gate regression test.

The validator reports label mode `human`, `ai`, or `mixed`. Explicit `reviewerType` values may be `"human"` or `"ai"`; a typed artifact cannot mix typed and untyped entries. A persona-drafted AI artifact accepts only `"ai"`. Historical untyped schema 1 and schema 2 approvals remain human labels when their existing contract checks pass.

The following instructions describe the historical contract 2 human-label workflow:

Read each case's JD, question and transcript in `v2/review-packet.json`. Copy its `humanLabelTemplate` to `v2/human-labels.json` under `labels`, then personally supply:

- `status: "approved"`, your `reviewer` name, and an ISO8601 `reviewedAt` timestamp.
- Four inclusive `[minimum, maximum]` ranges between1 and4 under `ranges`.
- A substantive `rationale`, with one or more exact transcript `evidenceQuotes`.
- `requiredFindings` and `forbiddenFindings` arrays of literal coaching phrases (empty arrays are allowed if no literal rule is suitable).
- `bilingualSemanticConsistency: "approved"` only after personally comparing every English/Traditional Chinese pair and confirming the same assessment, advice and degree of certainty.

Keep `caseId` and `inputChecksum` unchanged. The checksum includes model contract version2, so every v1 label is stale by construction. Proposed machine guidance is not human approval. Review all twenty cases; do not simply accept fixed demo ratings. A meaningful human label can make the fake provider fail, which is an honest result. These labels test literal findings and ranges; human semantic assessment still matters. Model-judge results remain separately attributed and cannot override deterministic failures.

## Bilingual semantic review

`v2/bilingual-audit.json` contains every paired English/Traditional Chinese question meaning, rationale, rating reason, strength and priority improvement, bound to the exact case checksum. Automatic checks only establish that both sides exist, the Chinese side contains Han script and the two values are not identical. They do not establish equivalent meaning.

An independent AI reviewer may copy results into `v2/semantic-reviews.json`, with one entry for every case and repeat: exact `caseId`, `repeat` and `outputChecksum`, `verdict` (`consistent` or `inconsistent`), a substantive `rationale`, and `contradictoryPairs` containing pair names from the audit. All sixty generated feedback reports are therefore reviewed rather than only the first repeat. The artifact also requires `reviewerType: "ai"`, reviewer identity and timestamp. Any missing, stale or inconsistent review blocks release. This review is supporting evidence only; it never completes `human-labels.json` or the creator real-use gate.

## Creator real-use ledger

The creator must personally complete five loops across at least two snapshots and two categories, including a gap and an induced failure followed by recovery. Use their own answers. Do not copy evaluation records or browser smoke into this ledger. For contract2 validation, add each completed loop to `v2/creator-validation.json`:

```json
{
  "recordId": "actual completed record ID",
  "snapshotId": "actual snapshot ID",
  "category": "role-fit",
  "completedAt": "actual ISO8601 completion timestamp",
  "completed": true,
  "synthetic": false,
  "inputMode": "text",
  "experienceGap": false,
  "inducedFailure": null
}
```

For the failure loop, use `"inducedFailure": {"type": "describe the observed failure", "recovered": true}` and retain a short outcome note. A cancelled operation followed by a successful retry is an appropriate failure if personally observed. Use a genuine Experience Gap in at least one loop. Add `creator` and `attestedAt` to the top-level ledger only after personally checking the records. Retrieve IDs from your local API `/api/workspace`; do not publish private transcripts or credentials. The validator checks the attested ledger's structure and coverage; human attestation and inspection of actual records remain necessary, since it intentionally does not access the creator's workspace.

## Live provider gate

No paid/live evaluation is run automatically. After configuring `OPENAI_API_KEY` locally, explicitly opt in:

```sh
npm run evaluate -- --live --accept-provider-cost
```

This sends only these synthetic JDs/transcripts to OpenAI: up to five analysis requests plus sixty feedback requests, with no automatic retries. Charges depend on the chosen model and token usage. `COACH_MODEL` defaults to `gpt-4.1-mini`. The initial analysis for each JD is frozen across three repeats so every selected question/transcript is identical; feedback is always a fresh model invocation. Invalid analysis or feedback remains a reported critical failure. No speech or job-source calls are made.

Contract2 live reports are separate: `results/live-v2.json`, `v2/live-review-packet.json`, `v2/live-bilingual-audit.json`, and `docs/portfolio/live-v2-evaluation-summary.md`. The first valid analyses are frozen in `v2/live-analysis.json` and carry the exact contract version. Missing or changed contract/model/JD metadata requires `--refresh-analysis`; old v1 frozen analyses are never reused. Review the new question-specific labels and paired-language audit, then rerun with `--release` to enforce all gates. A successful live regression or AI semantic review alone is not human approval. The creator ledger must also be complete.

Do not place keys in fixtures/reports or paste them in conversation. Until a live run and human semantic review are recorded, fixed fake ratings cannot establish substantive rating stability.

## Codex / ChatGPT subscription evaluation

After completing the dedicated login and synthetic isolation check, opt into subscription usage explicitly:

```sh
npm run evaluate -- --codex --accept-subscription-usage
```

This may consume up to65 model requests (five analyses and sixty fresh feedback calls) against your account limits. Never run it implicitly from CI. `--codex` and `--live` are mutually exclusive; neither is selected by environment variables. Add `--release` to enforce the attributed label, creator and stability gates. Contract 3 reports are written separately to `results/codex-v3.json`, `v3/codex-review-packet.json`, `v3/codex-bilingual-audit.json`, `v3/codex-analysis.json` and `docs/portfolio/codex-v3-evaluation-summary.md`; the earlier contract 2 run remains under `results/codex-v2.json` and `v2/codex-*.json`. The runner uses the same Codex defaults as the app (`gpt-5.6-luna`, `xhigh` reasoning effort, `priority` service tier; override with `COACH_CODEX_MODEL`, `COACH_CODEX_EFFORT`, `COACH_CODEX_SERVICE_TIER`, where an empty service tier disables it) and a 180-second operation timeout. The frozen analysis records the model, reasoning effort and service tier; if any of them differs, or a legacy file lacks them, the run stops until you pass `--refresh-analysis`. The report identifies the actual configured Codex model, reasoning effort and service tier, and the CLI version reported by `codex --version`; it does not claim direct API temperature settings. Question freezing, contract-bound checksums, independent bilingual review, attributed label review and three independent repeats follow the same rules as the API mode. A subscription run alone cannot approve labels or attest Practice Loops.

## Offline review of the bilingual Codex report

For contract 3.3, capture the versioned source immediately before an authorized live run with `node evaluation/review-report.js --capture-source`. After the run, independent review of all sixty bilingual outputs, the frozen blind-label approval and persona attestation, run:

```sh
node evaluation/review-report.js
```

This command makes **no model calls**. It rechecks the saved raw report against the frozen analyses, fixture inputs, saved review packet, paired output checksums, all three repeats, the captured model-run source hashes, the independent semantic-review artifact, approved labels and the creator ledger. It writes `results/codex-v3-3-reviewed.json` without changing the original raw report; `--v3` selects the historical contract-3.0 paths. The offline label gate applies the same range and literal-finding comparisons to all sixty saved outputs as the runner. Label mismatches block release through the separate label gate; they do not rewrite a passing raw automatic-constraint result as a failure. Missing, stale or inconsistent semantic or label evidence exits nonzero. The model contract, validators and provider source must still match the captured run; subsequent workflow-only changes are listed separately as source differences. Contract 3.3 additionally verifies the pre-feedback blind packet and label-freeze checksums before comparing labels. Its durable report must account for at least five analysis and sixty feedback requests, including retries, within the recorded authorized cap; fresh per-process call counts remain separate for resumed runs.

The independent AI semantic review and AI-approved case labels are separate gates. With all automatic, semantic, label and AI-persona gates passing, the release status is `AI-validated`, never human-validated. Real creator use, real speech and human-reviewed labels remain post-v1.0.0 validation under ADR 0020.

## Spot-check freeze, blind sheet, owner verdicts and figures

The owner's blind spot-check compares the grader with the owner's own judgement on part of the saved 3.3 run. The commands below read saved files only, make no model call, write no ledger and leave `results/`, `v1/`, `v3-3/` and `checkpoints/` unchanged. Their output goes under `.workspace/spot-check/<id>/`; `--output-root DIR` replaces `.workspace/spot-check/` (tests use a temporary directory). A run id names one directory directly under the output root, so it may hold only letters, digits, dots, underscores and hyphens, and must start with a letter or digit; any other `--run` is refused.

```sh
node evaluation/spot-check.js freeze --run <id> [--sample-size K] [--seed S]
node evaluation/spot-check.js sheet --run <id>
node evaluation/spot-check.js record --run <id> --verdicts <path>
node evaluation/spot-check.js score --run <id>
```

`freeze` writes `review-set.json` before the owner sees any grader value. A cell is one case and one dimension (80 on the saved run). A cell disagrees when any of its three repeat levels falls outside the AI-approved range. The review set is every disagreeing cell plus the first K agreeing cells after sorting their IDs by the SHA-256 of `<seed>:<cellId>` (K from 1 to 20, written in plain decimal digits, default 15; default seed `sampled-calibration-v1`). When K is larger than the number of agreeing cells, every agreeing cell is sampled: `freeze` says so on stderr, keeps K as asked in the file (so `score` rebuilds the same sample) and prints the number actually drawn as `sampledAgreeing`; in the file it is `counts.reviewed` minus `counts.disagreeing`. The file records the seed, K, the SHA-256 of its six inputs, each case's question, every cell with its group (`disagreement`, `agreement` for a sampled agreeing cell, or `null` for a cell not reviewed), the counts and the freeze time. `freeze` refuses an existing run id, inputs that are incomplete or invalid (an input that is not valid JSON is named, never shown; an input of the wrong structure, such as a manifest with no `cases` list or a null case, result or label, is refused naming the file and the check; a manifest that lists one case ID twice, or a case whose transcript is empty or only white space, is refused as an input problem; and a `results/codex-v3-3-reviewed.json` whose `labelGate` `score` would refuse is refused now), and a seed that gives two reviewed cells the same item ID. A refusal about one case names its ID only when the ID has the shape of the real ones, lowercase letters and digits in words joined by hyphens (such as `ai-technical-communication`), at most 64 characters; any other ID is the file's own text, so the case is named by its position in the manifest instead (such as "case at position 3").

For the real review, freeze with a `--seed` of your own, chosen before looking at any results: the default seed is public, so the sample it draws is fixed and known in advance.

`freeze` also prints the SHA-256 of the `review-set.json` it wrote and stores it in `review-set.sha256` beside it, in the line format of `shasum -a 256` (so `shasum -a 256 -c review-set.sha256` in the run directory checks it). `sheet`, `record` and `score` refuse a run whose `review-set.json` no longer matches that pin or that has no `review-set.sha256`; one whose pin is malformed, that is, not exactly that one line (64 lowercase hex characters, two spaces, `review-set.json` and a newline, with no carriage return or trailing space), which is reported as a malformed `review-set.sha256` rather than as a changed review set; one whose `review-set.json` or pin is a directory; and one whose `review-set.json` is not valid JSON, holds no JSON object or lacks the shape `freeze` writes (`run` the id given by `--run`; `sampleSize` an integer from 1 to 20; `cells` a list of cells each with a string `id` and `caseId`, a known `dimension` and a `group`; `questions` an object giving a `text` and `meaningZh` for every cell's case; `seed` a string; `frozenAt` an ISO time; `inputChecksums` an object). Each refusal is one line naming the file and the check but never its content. The pin detects an accidental or later edit of the review set; it is not an external anchor, so someone who rewrites both files is not detected. If writing either file fails, `freeze` removes the run directory it created, so the run id can be frozen again.

`sheet` writes two files from `review-set.json`, `v1/manifest.json` and the feedback contract in `src/model-contracts.js`:

- `sheet.md`, the only thing the owner reads while rating. It has one item per reviewed cell, in four sections: Structure, Relevance, Support, English expression. Within a section, items are ordered by item ID, the first 8 hex characters of the SHA-256 of `<seed>:item:<cellId>`. Each item shows the question in English and its Traditional Chinese meaning, the transcript, the dimension, that dimension's four level anchors copied verbatim from the contract, and a blank level. The instruction at the top asks for one level from 1 to 4 per item, using the anchors and the transcript, and then tells the owner to fill in a copy of `verdict-template.json` (each `level` and `recordedAt`) and pass it to `record --verdicts`. The sheet shows no grader level, reason or quote, no AI range, no group and no count, so nothing on it says whether a cell disagrees.
- `verdict-template.json`: `{"run", "freezeChecksum", "recordedAt": null, "verdicts": [{"itemId", "level": null}, ...]}`, with one entry per item in sheet order. `freezeChecksum` is the SHA-256 of the run's `review-set.json`.

Rendering twice from the same freeze gives byte-identical files. `sheet` refuses a run with no `review-set.json` or one that does not match its pin, a manifest or contract whose checksum differs from the one frozen, a manifest that cannot give each reviewed cell's transcript, a contract in which a dimension's four level anchors cannot be read as one complete sentence, and a run that already has `owner-verdicts.json`; a refusal changes no file.

`record` stores the owner's filled copy of the template as `owner-verdicts.json`, beside `review-set.json`. It reads only that run's `review-set.json`, its pin `review-set.sha256` and the file given by `--verdicts`; it never reads or writes `v3-3/human-labels.json`, the results or the checkpoints. The filled file keeps the template's four fields and nothing else, and is refused unless:

- `run` equals `--run`, and `freezeChecksum` equals the SHA-256 of the run's current `review-set.json`;
- `recordedAt` is filled in as an ISO time with seconds and a time zone (such as `2026-12-05T09:30:00Z`), with hours from 00 to 23 and minutes and seconds from 00 to 59, later than the freeze time and not later than the current time. `Z` means UTC, so a local time needs its offset, such as `2026-12-05T17:30:00+08:00`; the sheet and each `recordedAt` time refusal say so, without showing the time typed;
- `verdicts` holds exactly one `{"itemId", "level"}` entry per item on the sheet, with no unknown or duplicate item ID and no other field, and each `level` is an integer from 1 to 4 (not `0`, `5`, `2.5` or `"3"`).

A refusal names the check that failed and the item ID when it is one of this run's, otherwise the entry's position (such as "entry 3"); it never shows a level, case, grader value, AI range, transcript text, an unknown field's name or other text typed into the file, and writes nothing. The stored file is `{"schemaVersion": 1, "run", "reviewerType": "human", "reviewer": "owner", "freezeChecksum", "recordedAt", "verdicts": [{"itemId", "level"}, ...]}`. `record` prints only the run, the path written and that file's SHA-256. A run's verdicts are recorded once: a second `record` is refused and the first file is left unchanged, and `sheet` will not render again for that run.

The owner's verdicts are the owner's judgement, never an AI label, and they stay outside the release gate. The gate reads only `v3-3/human-labels.json` as its label artifact and treats a label with no `reviewerType` as human, so `owner-verdicts.json` is never copied or merged into it. Nothing in the spot-check makes the suite human-validated.

`score` checks the freeze, then computes three separate figures. Before any figure it refuses, naming the file, the check and a known item ID or an entry's position, but never any content, unless: `review-set.json` matches its pin in `review-set.sha256`; `owner-verdicts.json` holds exactly the fields `record` writes, with `schemaVersion: 1`, `reviewerType: "human"`, `reviewer: "owner"` and this run (an unknown field is refused without naming it); the SHA-256 of the current `review-set.json` equals its `freezeChecksum`; each of the six inputs still has the checksum frozen in `review-set.json`; the cells, the disagreeing set and the sample, rebuilt from those inputs with the frozen seed and K, have the same cell IDs, levels, grader medians, AI ranges and groups as frozen; `recordedAt` is later than the freeze time and not later than the current time; every reviewed cell has exactly one verdict, joined through its item ID, with a level from 1 to 4 and no other field; and at least one cell was reviewed. It reads the run's `review-set.json`, `review-set.sha256` and `owner-verdicts.json` and the six inputs, and writes only `figures.json` beside them. That file holds no timestamp of its own, so a rerun on the same inputs prints the same output and rewrites the same bytes. A refusal writes nothing and leaves an earlier `figures.json` as it was.

1. **Grader against AI label, whole set (stored).** Read as stored from `labelGate` in `results/codex-v3-3-reviewed.json`: outputs compared minus failing entries. On the saved run that is 20 of 60 outputs, where an output passes when all four dimensions lie inside the AI-approved ranges. It is never recomputed, and a missing or malformed `labelGate` is refused, by `freeze` and again by `score`.
2. **Grader against owner (human spot-checked on n cells; 人工抽查 n 格).** The grader value is the median of the three repeats. Exact: it equals the owner's level. Within one: they differ by at most one level, so the within-one count includes the exact count (`withinOneIncludingExact`). Off: they differ by two or more, counted as the grader higher (`offHigher`) or lower (`offLower`) than the owner.
3. **AI label against owner (human spot-checked on n cells; 人工抽查 n 格).** Exact: the owner's level lies inside the approved range [lo, hi]. Within one, exact included: it lies inside [lo−1, hi+1]. Off: it lies outside [lo−1, hi+1], counted as the AI range higher or lower than the owner's level.

Figures 2 and 3 each give n, the disagreeing and sampled agreeing cells in it, and counts as "x of n", never percentages: pooled, then for disagreeing cells and sampled agreeing cells separately, then for each dimension. The pooled count mixes every disagreeing cell with a seeded sample of agreeing cells, so it oversamples disagreement by design: it describes the reviewed cells only and is not an estimate for the whole suite. No figure is reweighted, combined into one rate, given a confidence interval or compared with a threshold, and none is part of the release gate.

Limits: model agreement is not accuracy, so agreement with the owner shows how close the grader and the AI labels come to one reader, not that either is right. One owner gave one reading of each cell, with no second rater and no repeat. The AI labels are AI judgement, not human judgement, even where they match the owner. The output never says "human-validated".
