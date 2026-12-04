---
name: addy-loop
description: Run one ready-for-agent issue from docs/issues through bounded implementation, independent review and evidence-based QA. Usage /addy-loop <issue-number> [full|lite].
disable-model-invocation: true
---

# Addy Loop

Coordinates Addy Osmani's `agent-skills` through three project agents. The main session reads, dispatches, judges evidence and records results; it does not write product code or tests itself.

## Input and approval

- Argument: an issue number (`0043`) and optional mode (`full` default, `lite`).
- Read `docs/issues/<NNNN>-*.md`, its parent PRD, `CONTEXT.md` and every ADR the issue or PRD names.
- `Status: ready-for-agent` is the approval. Any other status, missing acceptance criteria, or a PRD that contradicts the issue: stop before dispatching and say what is missing.
- Scope is the issue's acceptance criteria. Work that would change an ADR, the PRD or another issue needs the user's approval first.

## Modes

| Mode | Gates | Repair rounds per gate |
|---|---|---|
| `full` | implement → review → QA | 2 |
| `lite` | implement → QA (no reviewer) | 1 |

Use `lite` only for small, low-risk issues (copy, styling, isolated UI). Never use `lite` when the diff touches the evaluation source list (see Evaluation gate) or `src/codex-*.js`.

## Roles

| Agent | Model | Writes? | Skill it follows |
|---|---|---|---|
| `addy-implementer` | Opus | yes | `agent-skills:incremental-implementation`, `agent-skills:test-driven-development` |
| `addy-reviewer` | Sonnet | no | `agent-skills:code-review-and-quality` |
| `addy-qa` | Sonnet | only in a disposable worktree | `code-review-and-quality` (mutation check) |

Every dispatch brief must include the issue path, the PRD path, the ADR paths and the **Safety rules** below verbatim. Reviewer and QA briefs never include the implementer's report or each other's verdicts: give them the issue, the diff range and the test commands only.

## Run

1. **Preflight.** Confirm approval and scope as above. Confirm the working tree is clean. Create `feat/<NNNN>-<slug>` from `main` unless already on that branch. Append to the issue's `## Comments`: `Addy loop started <date>, mode <mode>, branch <branch>`.
2. **Implement.** Dispatch `addy-implementer`. It works criterion by criterion, test first, committing each green step with a Conventional Commit (`type: Capitalized description`, no trailing period, no `Co-Authored-By`). It reports changed paths, commits, commands run with results, and any criterion it could not complete.
3. **Review** (`full` only). Dispatch a fresh `addy-reviewer` with the diff range `main...HEAD`. It returns `PASS`, `FAIL` or `BLOCKED` with findings graded Critical/Required/Optional/Nit. Only Critical and Required block.
4. **Review repairs.** Send only blocking, in-scope findings to the implementer, then a fresh reviewer to re-check them. Stop at the round limit, or earlier when the same blocker survives a repair or a round shows no progress.
5. **QA.** Dispatch a fresh `addy-qa`. It maps every acceptance criterion to observable evidence, runs the check matrix and the evaluation gate, and runs one isolated mutation experiment per relevant new branch. Returns `PASS`, `FAIL` or `BLOCKED` per criterion and overall.
6. **QA repairs.** Send the criterion, observed result and evidence to the implementer; then a fresh reviewer (`full`) on the new commits and a fresh QA on the affected criteria plus the full regression suite. Same round limits and early stops.
7. **Main verification.** Read the final diff yourself. Check that every criterion has evidence, no Critical/Required finding is open, `npm test` passed on the final commit, and the evaluation gate outcome is recorded.
8. **Record.** Write `docs/verification/<NNNN>.md` in the existing format (AC → evidence table, commands and results, reviewer findings and how they were resolved, limits). Set the issue status:
   - `completed`: every gate passed and nothing needs a person or a model run.
   - `awaiting-human-validation`: gates passed but something cannot be automated (real speech, creator use, a live/Codex evaluation run).
   - leave `ready-for-agent` and add a `Blocked:` comment when a gate failed at its limit.
   `docs/` is gitignored (local-only planning and evidence), so the verification note and issue update are written but not committed; only product commits land on the branch. Never push or open a PR; the user ships with `/ship`.

## Check matrix (QA)

| Diff touches | Required evidence |
|---|---|
| anything | `npm test` |
| `public/` or browser-visible behaviour | `npm run test:browser` (and `test:browser:deep-links` when routing changes) |
| `src/codex-*.js` | `npm run codex:verify`, then `npm run codex:status` shows ready; otherwise every Codex call fails with HTTP 428 |
| evaluation source list | Evaluation gate below |

## Evaluation gate (the project's LLM-as-judge layer)

The project validates model output with an evaluation suite (ADR 0014, 0016, 0020; `evaluation/README.md`). It does not run an automatic model judge (`modelJudge: not used` in every report). Its AI judgement comes from separately attributed artifacts: an independent AI semantic review of all sixty bilingual outputs and persona-drafted, AI-approved case labels, produced only on user-authorized live or Codex runs and then rechecked deterministically.

**Trigger:** the diff touches any file in the `codeHash` file list in `evaluation/run.js` (read the list from the code; do not copy it), any `evaluation/*.js`, or any fixture, label or review artifact under `evaluation/`.

**The loop runs (zero model requests):**
- `npm run evaluate -- --output-root <scratch dir>`: the fake-provider pipeline regression. It must exit 0. Never run it without `--output-root`; that would write into `evaluation/` and `docs/portfolio/`.
- In a disposable worktree only: `node evaluation/review-report.js`, to record `sourceEvidence.changedFiles`. If the change touches model-run source, the saved Codex evaluation evidence is stale by design.

**The loop never runs:** `--codex`, `--live`, any `--accept-*` flag, `--resume` on a real checkpoint, or `--capture-source`. It never edits or deletes labels, semantic reviews, checkpoints, attempt ledgers or results. These consume model quota or rewrite attributed evidence and need the user's explicit authorization.

**Outcome:** a stale-evidence finding does not fail the loop. It makes the final status `awaiting-human-validation`, with a note naming the changed files and the authorized run the user needs to do next.

**Rules borrowed from the evaluation design, applied to this loop:**
- AI verdicts are attributed and never override deterministic failures. A reviewer or QA `PASS` does not stand against a failing test or check.
- Judges are blind to the author's reasoning: reviewer and QA never see the implementer's report.
- The main session does not overrule a QA `FAIL` by judgment. It either sends the failure to repair, or records the disagreement with deterministic evidence and leaves the decision to the user.

## Safety rules (paste into every brief)

- The user's app runs on `127.0.0.1:4310`. Never stop it. No `pkill`, `killall` or other pattern kills. Start your own server on another port with a temporary `WORKSPACE_DIR` and stop it only by its own PID.
- agent-browser: close only your own `--session`, never `close --all`.
- Never write to `.workspace/`.
- Never push, open PRs, deploy, or touch `.gcp-deploy.env` or `.env*`.
- Run mutation experiments and `review-report.js` only in a disposable `git worktree` under the scratchpad; record `git status` of the main tree before and after, and confirm it is unchanged.

## Final response

State the issue, mode, commits, each gate's verdict and evidence, repair rounds used, the evaluation gate outcome, unresolved findings, the final issue status and the verification note path. Name each agent's model as configured. Never call a run complete when a gate lacks evidence.
