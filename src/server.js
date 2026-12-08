import {practiceResume, extractResume} from './resume.js';
import {Operations, withValidationRetry, isValidationRejection} from './operations.js';
import {configuredProviders} from './cloud.js';
import {progressView, decideProgress, cleanDerivedState, removeRecord, focusCandidate} from './progress.js';
import {skillModelView} from './skill-model.js';
import {dueRedos, startRedo, redoComparison} from './spaced-redo.js';
import {decideFocusMerge, focusCandidates, fallbackSuggestions, focusMergeProposal, storedProposal, validateFocusMerges, pruneFocusMergeProposal} from './focus-merging.js';
import {suggestFocusMerges} from './focus-merge-provider.js';
import {importResume, captureAnswerClaims, decideClaim, evidenceContext} from './evidence.js';
import {FakeJobSource, GreenhouseJobSource, MultiJobSource, profileFields, emptyProfile, validateProfile, validateProfileProposal, validateJobCuration, blockingConditions, matchingJobs, boundedSource} from './jobs.js';
import http from 'node:http';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve, join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {FakeSpeechProvider, clearTemporaryAudio, readAloud, canSpeak, RECORDING_LIMIT_SECONDS, RECORDING_WARNING_SECONDS, RECORDING_MAX_BYTES, RECORDING_MAX_REQUEST_BYTES} from './speech.js';
import {RecordingStore, captureRecording, transcribeRecording, recordingsFor} from './recordings.js';
import {createSession, sessionsFor, sessionView, requireCurrentEntry, sessionFinished} from './mock-sessions.js';
import {LocalWorkspace} from './store.js';
import {FakeLanguageModel} from './providers.js';
import {WorkspaceQuota} from './workspace-quota.js';
import {localRequestPolicy, publicSameOriginPolicy} from './request-policy.js';
import {questionInSet} from './common-questions.js';
import {GRADING_RUN_COUNTS, aggregateFeedback, quorum, markComparable} from './grading.js';
import {AppError, requireValue, requireUnambiguousQuestionSet, nonempty, redactSecrets, validateAnalysis, validateFeedback, validateCoaching, validateFollowUp, validateCorrections, validateMockSummary, dimensions, questionSetView} from './domain.js';

async function body(req, limit = 1000000) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; requireValue(raw.length <= limit, 'Request too large', 413); }
  try { const value=raw?JSON.parse(raw):{};requireValue(value && typeof value==='object' && !Array.isArray(value),'Expected JSON object');return value; } catch { throw new AppError('Invalid JSON object'); }
}
// Operation budgets. `operationTimeoutMs` is sized for one model call and applies to
// every operation kind except question-set generation (a new set, or four more
// questions): that is the slowest call (a real ~3.5 KB JD took ~2m45s with Codex at
// xhigh) and, after a validation rejection, it is asked twice, so its budget is two
// single-call budgets by default. The generation cap is likewise twice the single-call
// cap (2 × 300000), so it never grows unbounded.
const GENERATION_KINDS = ['analysis', 'questions'];
export const MAX_OPERATION_TIMEOUT_MS = 300000, MAX_GENERATION_TIMEOUT_MS = 2 * MAX_OPERATION_TIMEOUT_MS;
export function operationBudgets(env = process.env) {
  const provider = env.COACH_LANGUAGE_PROVIDER;
  const operationTimeoutMs = Number(env.COACH_TIMEOUT_MS || (provider === 'codex' ? 180000 : provider === 'claude' ? 90000 : 30000));
  return {operationTimeoutMs, generationTimeoutMs: env.COACH_GENERATION_TIMEOUT_MS ? Number(env.COACH_GENERATION_TIMEOUT_MS) : Math.min(2 * operationTimeoutMs, MAX_GENERATION_TIMEOUT_MS)};
}
// Rating runs per Feedback Report (grader stability). 1 keeps the single rating call;
// 3 or 5 rate the same answer that many times and keep the median of each dimension.
// Anything else is refused so a typo never silently changes how answers are rated.
export function gradingRunCount(env = process.env) {
  const configured = env.COACH_GRADING_RUNS || '1';
  requireValue(GRADING_RUN_COUNTS.map(String).includes(configured), 'COACH_GRADING_RUNS must be 1, 3 or 5');
  return Number(configured);
}
// A Feedback Report rated N times makes N sequential rating calls in one operation, so
// the feedback kinds get N single-call budgets, capped at N × 300000 ms. The single-call
// cap itself does not change; every other kind keeps its own budget.
const FEEDBACK_KINDS = ['feedback', 'follow-up-feedback', 'session-feedback'];
export const maxFeedbackTimeoutMs = gradingRuns => gradingRuns * MAX_OPERATION_TIMEOUT_MS;
export function operationKindBudgets({operationTimeoutMs, generationTimeoutMs, gradingRuns}) {
  const feedbackTimeoutMs = Math.min(gradingRuns * operationTimeoutMs, maxFeedbackTimeoutMs(gradingRuns));
  return Object.fromEntries([...GENERATION_KINDS.map(kind => [kind, generationTimeoutMs]), ...FEEDBACK_KINDS.map(kind => [kind, feedbackTimeoutMs])]);
}
export {localRequestPolicy, publicSameOriginPolicy};
export async function createApplication({directory = '.workspace', languageModel = new FakeLanguageModel(), speechProvider = new FakeSpeechProvider(), jobSource = new FakeJobSource(), sourceTimeoutMs = 10000, operationTimeoutMs = 30000, generationTimeoutMs = Math.min(2 * operationTimeoutMs, MAX_GENERATION_TIMEOUT_MS), validationRetryLimit = 1, logRejectedOutput = process.env.NODE_TEST_CONTEXT ? () => {} : line => console.error(line), requestPolicy = localRequestPolicy, maxWorkspaceBytes = Infinity, deployment = {mode:'local'}, gradingRuns = 1} = {}) {
  requireValue(GRADING_RUN_COUNTS.includes(gradingRuns), 'COACH_GRADING_RUNS must be 1, 3 or 5');
  requireValue(Number.isFinite(operationTimeoutMs) && operationTimeoutMs >= 10 && operationTimeoutMs <= MAX_OPERATION_TIMEOUT_MS, `Operation timeout must be between 10 and ${MAX_OPERATION_TIMEOUT_MS} milliseconds`);
  requireValue(Number.isFinite(generationTimeoutMs) && generationTimeoutMs >= 10 && generationTimeoutMs <= MAX_GENERATION_TIMEOUT_MS, `Generation timeout must be between 10 and ${MAX_GENERATION_TIMEOUT_MS} milliseconds`);
  const recordingMaxBytes = maxWorkspaceBytes === Infinity ? RECORDING_MAX_BYTES : Math.min(RECORDING_MAX_BYTES, Math.max(1, maxWorkspaceBytes - 100_000));
  const recordingMaxRequestBytes = maxWorkspaceBytes === Infinity ? RECORDING_MAX_REQUEST_BYTES : Math.ceil(recordingMaxBytes / 3) * 4 + 100_000;
  const resumeExtractRequestMaxBytes = maxWorkspaceBytes === Infinity ? 8_100_000 : Math.min(8_100_000, maxWorkspaceBytes + 100_000);
  const quota = new WorkspaceQuota(directory,maxWorkspaceBytes);
  const store = await new LocalWorkspace(directory,{quota}).open();
  const operations = new Operations(store, operationTimeoutMs, operationKindBudgets({operationTimeoutMs, generationTimeoutMs, gradingRuns}));
  await operations.recover();
  const audioDirectory = join(directory, 'temporary-audio');
  await clearTemporaryAudio(audioDirectory);
  // Recording recovery. A recording that was captured but never submitted is
  // temporary, so it goes; a retained Answer Recording survives a restart, and any
  // file with no reference left behind by a crash is swept.
  const recordings = await new RecordingStore(directory,{quota}).open();
  if (recordingsFor(store.data, entry => entry.state !== 'retained').length) {
    await store.transact(d => { for (const entry of Object.values(d.recordings || {})) if (entry.state !== 'retained') delete d.recordings[entry.id]; });
  }
  await recordings.sweep(new Set(Object.keys(store.data.recordings || {})));
  // Removing files only after the transaction that dropped their references commits
  // means a crash can leave an unreferenced file (swept above), never a dead reference.
  const commitThenDelete = async (doomed, update) => { const result = await update(); await recordings.remove(doomed); return result; };
  // For a cascading delete the set to remove must be derived from the live data inside
  // the transaction: a pre-transaction snapshot can miss a recording another request
  // retained in the meantime, leaving audio that is orphaned but still servable.
  const deleteOwnedRecordings = async (owns, update) => {
    const removed = [];
    const result = await store.transact(d => {
      removed.length = 0;
      for (const entry of Object.values(d.recordings || {})) if (owns(entry, d)) { removed.push({id: entry.id, mimeType: entry.mimeType}); delete d.recordings[entry.id]; }
      return update(d);
    });
    await recordings.remove(removed);
    return result;
  };
  // Every model output that must pass a validator goes through here: a validation
  // rejection is retried once (see withValidationRetry) and recorded on the operation
  // in our own content-free wording. The rejected output itself is printed to this
  // server's terminal only, for the local operator to diagnose (ADR 0013); it never
  // reaches the workspace, an operation record or a response. Quiet under node --test.
  // A rejection too late in the operation's budget for another attempt is not retried
  // (see withValidationRetry); the operation records `validationRetrySkipped` instead.
  const generate = (context, call, validate) => withValidationRetry(call, validate, {signal: context?.signal, deadline: context?.deadline, maxAttempts:validationRetryLimit+1, onRejection: (error, output, attempt, retrying) => {
    if (attempt === 1) context?.note(retrying ? {validationRetries: 1, firstRejection: error.reason} : {validationRetrySkipped: true});
    logRejectedOutput(`[provider-output-rejected] ${context?.kind ?? 'request'} attempt ${attempt} of ${validationRetryLimit+1}${attempt === 1 && !retrying ? ' (not retried)' : ''}: ${error.reason}\n${redactSecrets(JSON.stringify(output), 200000)}`);
  }});
  // A Feedback Report is rated `gradingRuns` times, one sequential rating call after
  // another, each through `generate` and so each validated (and retried) on its own.
  // With one run the report is stored exactly as before, with no consensus. With more,
  // a run whose output is still rejected after its retry is left out, and the report is
  // saved only when a quorum (a strict majority) of runs is valid; otherwise the last
  // rejection is returned and nothing is saved. Once a quorum is out of reach no further
  // call is made. Once a quorum is valid, a further run is started only if the
  // operation's remaining budget (`deadline`) is at least as long as the longest run
  // made so far in it — the same "fits" rule as the validation retry, measured on a
  // whole run, so a run with a retry counts both calls, and a rejected run counts too,
  // since it still shows how long a run takes. Otherwise no further call is made, the
  // report is saved from the valid runs (configuredRuns stays the configured number)
  // and the operation records `runsSkipped`. With no deadline nothing is skipped. Any
  // other failure (timeout, cancellation, provider error), even after a quorum, discards
  // the completed runs; below a quorum the next run is always attempted. Each dimension
  // keeps the median level (see aggregateFeedback) and the operation records the run
  // counts: counts only, never answer text.
  const rateAnswer = async (context, call, transcript) => {
    const rate = () => generate(context, call, output => validateFeedback(output, transcript));
    if (gradingRuns === 1) return {feedback: await rate()};
    const runs = [], needed = quorum(gradingRuns), deadline = context?.deadline ?? Infinity;
    let rejected = 0, skipped = 0, longest = 0, rejection;
    for (let run = 0; run < gradingRuns && runs.length + gradingRuns - run >= needed; run++) {
      if (runs.length >= needed && deadline - Date.now() < longest) { skipped = gradingRuns - run; break; }
      const started = Date.now();
      try { runs.push(await rate()); }
      catch (error) { if (!isValidationRejection(error)) throw error; rejected++; rejection = error; }
      longest = Math.max(longest, Date.now() - started);
    }
    context?.note({gradingRuns, validRuns: runs.length, runsRejected: rejected, ...(skipped && {runsSkipped: skipped})});
    if (runs.length < needed) throw rejection;
    return aggregateFeedback(runs, gradingRuns);
  };
  const item = (collection, id) => { const held = store.data[collection] || {}; const value = typeof id === 'string' && Object.hasOwn(held,id) ? held[id] : undefined; requireValue(value, 'Not found', 404); return structuredClone(value); };
  // Read-aloud resolves English text from stored content; the browser may only send a
  // reference. Chinese-by-contract fields (meaningZh, reasonZh, explanationZh…) are not
  // addressable at all, which is what keeps them from ever being spoken.
  function readAloudText(input) {
    requireValue(input.text === undefined, 'Read aloud takes a reference to saved practice text, not text');
    if (input.snapshotId !== undefined) {
      const analysis = store.data.analyses[input.snapshotId];
      requireValue(analysis, 'Generate a Question Set first', 409);
      requireUnambiguousQuestionSet(analysis);
      const question = questionInSet(analysis, input.questionId);
      requireValue(question, 'Not found', 404);
      return question.text;
    }
    const record = item('records', input.recordId);
    if (input.followUpId !== undefined) {
      const node = (record.followUps || []).find(n => n.id === input.followUpId);
      requireValue(node, 'Follow-up not found', 404);
      return node.question.text;
    }
    if (input.coachingId !== undefined) {
      const coaching = record.coaching?.[input.coachingId];
      requireValue(coaching && coaching.mode === 'illustrative', 'Only an Illustrative Answer can be read aloud', 404);
      return coaching.text;
    }
    if (input.attemptId !== undefined) {
      const saved = record.corrections?.[input.attemptId];
      requireValue(saved && Number.isInteger(input.correctionIndex) && saved.corrections[input.correctionIndex], 'Not found', 404);
      return saved.corrections[input.correctionIndex].rewrite;
    }
    return record.question.text;
  }
  let readAloudActive = 0;
  async function route(method, path, input, context) {
    const commit = update => store.transact(d => {context?.check(d);const result=update(d);context?.complete(d,result);return result;});
    if (method === 'GET' && path === '/api/health') return {status: 'ok', languageModel: languageModel.name, speechProvider: speechProvider.name, jobSource: jobSource.name};
    if (method === 'GET' && path === '/api/workspace') {const {operations: omitted, operationReceipts: omittedReceipts, ...data} = store.data;return data;}
    if (method === 'GET' && path === '/api/operations') return Object.values(store.data.operations || {});
    const cancel = path.match(/^\/api\/operations\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancel) return operations.cancel(cancel[1]);
    const dismissOp = path.match(/^\/api\/operations\/([^/]+)$/);
    if (method === 'DELETE' && dismissOp) return operations.dismiss(dismissOp[1]);
    if (method === 'GET' && path === '/api/providers/language-status') return languageModel.status ? languageModel.status() : {provider:languageModel.name,authenticated:null,loginRequired:false};
    if (method === 'GET' && path === '/api/providers') return {languageModel:{name:languageModel.name,subscription:!!languageModel.status,external:!!languageModel.external,outbound:languageModel.external?['JD text and selected resume for analysis','JD, selected resume and existing capability/question set for additions','current question and transcript for feedback or English assistance','primary question, frozen formal answer and completed follow-ups for follow-up generation','a question and one formal answer transcript for evidence-safe key-sentence corrections','Focus Point texts and their question categories (no answers or transcripts) for merge suggestions']:[]},speech:{name:speechProvider.name,external:!!speechProvider.external,canSpeak:canSpeak(speechProvider),demonstrationSpeech:!!speechProvider.demonstrationSpeech,recordingLimitSeconds:RECORDING_LIMIT_SECONDS,recordingWarningSeconds:RECORDING_WARNING_SECONDS,recordingMaxBytes,outbound:speechProvider.external?['recorded audio only',...(canSpeak(speechProvider)?['English practice text for reading aloud']:[])]:[]},jobSource:{name:jobSource.name,external:!!jobSource.external,outbound:!!jobSource.external?['public board token and requested job ID; profile filtering stays local']:[]},jobCuration:{name:languageModel.name,external:!!languageModel.external,outbound:languageModel.external?['shortlisted posting excerpts and your selected resume, to explain the fit and the gaps']:[]},deployment};
    if (method === 'POST' && path === '/api/speech') {
      // Learner-initiated, nothing saved: deliberately outside the operations tracker,
      // but bounded so a held request cannot open unlimited provider calls.
      requireValue(readAloudActive < 2, 'Two readings are already in progress; wait for one to finish', 429);
      const text = readAloudText(input);
      readAloudActive += 1;
      try { return await readAloud({provider: speechProvider, text, speed: input.speed ?? 'normal'}); }
      finally { readAloudActive -= 1; }
    }
    if (path === '/api/resume') {
      if (method === 'GET') return store.data.resume || null;
      if (method === 'POST') { const resume=practiceResume(input); return commit(d => (d.resume=resume)); }
      if (method === 'DELETE') return commit(d => {delete d.resume; return {deleted:'current-resume'};});
    }
    if (method === 'POST' && path === '/api/resume/extract') return extractResume(input);
    if (method === 'GET' && path === '/api/progress') return progressView(store.data);
    if (method === 'GET' && path === '/api/skill-model') return skillModelView(store.data);
    const progressMatch = path.match(/^\/api\/progress\/([^/]+)$/);
    if (method === 'POST' && progressMatch) return commit(d => decideProgress(d, progressMatch[1], input));
    // Merge, unmerge, and accept or dismiss a merge suggestion: stored decisions only, no
    // model call.
    // A refused accept (a resolved Focus Point) still stores the proposal without that
    // suggestion, so its 409 is raised after the commit.
    if (method === 'POST' && path === '/api/focus-merges/decide') {
      const decided = await commit(d => {const result = decideFocusMerge(d, input, new Date().toISOString()); return result.merged ? progressView(d).find(p => p.id === result.merged) : result;});
      requireValue(!decided.refused, decided.refused, 409);
      return decided;
    }
    // Merge suggestions (operation kind focus-merge): only the proposal is stored; no
    // merge happens until the learner accepts one. The demonstration provider uses the
    // deterministic fallback; a real provider is asked once (retried once on invalid
    // output) and its failure is the operation's error, never replaced by the fallback.
    // Fewer than two candidates means no call at all. Records can change during the call,
    // so the new proposal is pruned against the live Focus Points before it is stored.
    if (method === 'POST' && path === '/api/focus-merges/suggest') {
      const candidates = focusCandidates(store.data), source = languageModel.external ? 'model' : 'fallback';
      const suggestions = candidates.length < 2 ? [] : source === 'fallback' ? fallbackSuggestions(candidates) : await generate(context, () => suggestFocusMerges(languageModel, {candidates, signal: context?.signal}), output => validateFocusMerges(output, candidates, store.data));
      return commit(d => {d.focusMergeProposal = focusMergeProposal(source, suggestions, new Date().toISOString()); pruneFocusMergeProposal(d); return d.focusMergeProposal;});
    }
    if (method === 'POST' && path === '/api/workspace/delete') {
      requireValue(input.confirmation === 'DELETE ALL LOCAL DATA', 'Type DELETE ALL LOCAL DATA to confirm');
      await operations.cancelTarget();
      await clearTemporaryAudio(audioDirectory);
      const everything = recordingsFor(store.data, () => true);
      return commitThenDelete(everything, () => commit(d => {for (const key of Object.keys(d)) delete d[key]; Object.assign(d, {version:1,snapshots:{},analyses:{},records:{}}); return {deleted:'all'};}));
    }
    if (method === 'GET' && path === '/api/evidence') return {sources: store.data.evidenceSources || {}, claims: store.data.evidenceClaims || {}};
    if (method === 'POST' && path === '/api/evidence/import') return commit(d => importResume(d, input.text));
    const claimMatch = path.match(/^\/api\/evidence\/([^/]+)$/);
    if (method === 'POST' && claimMatch) return commit(d => decideClaim(d, claimMatch[1], input));
    if (path === '/api/job-search-profile') {
      if (method === 'GET') return {...emptyProfile(), ...(store.data.jobSearchProfile || {})};
      if (method === 'POST') {const profile = validateProfile(input); return commit(d => (d.jobSearchProfile = profile));}
    }
    // The learner's own words become a proposed Job Search Profile, shown for
    // confirmation. Nothing is searched and nothing is saved until they confirm.
    if (method === 'POST' && path === '/api/discovery/interpret') {
      requireValue(nonempty(input.request) && input.request.length <= 2000, '請先用一句話描述你想找的職缺（最多 2000 字）。');
      const proposal = validateProfileProposal(await languageModel.interpretSearch({request: input.request, signal: context?.signal}));
      // Held as a proposal, not as the profile: confirming is what saves it.
      return commit(d => (d.jobSearchProposal = {id: randomUUID(), proposal, request: input.request, interpretedAt: new Date().toISOString()}));
    }
    if (method === 'POST' && path === '/api/discovery') {
      const profile = {...emptyProfile(), ...(store.data.jobSearchProfile || {})};
      // Only the profile reaches the job source. The Practice Resume never does.
      const retrieved = await boundedSource(() => jobSource.search({profile: structuredClone(profile), signal: context?.signal}), sourceTimeoutMs);
      const results = matchingJobs(retrieved, profile);
      const sourceStatus = jobSource.lastSourceStatus ?? [{source: jobSource.name, ok: true}];
      const capturedAt = new Date().toISOString();
      const run = {id: randomUUID(), capturedAt, source: jobSource.name, sourceStatus, profile, results, shortlist: [], blocking: [], resumeUsed: false};
      if (!results.length) {
        // No model call: name what removed the most candidates and offer relaxations.
        run.blocking = blockingConditions(retrieved, profile);
      } else {
        const resume = store.data.resume?.text ?? '';
        const candidates = results.slice(0, 12).map(result => ({id: result.id, title: result.title, location: result.location, source: result.source, locationTag: result.locationTag, excerpt: result.text.slice(0, 4000)}));
        const curated = validateJobCuration(await languageModel.curateJobs({candidates, resume, signal: context?.signal}), candidates, resume);
        run.resumeUsed = Boolean(resume);
        run.shortlist = curated.selections.map(selection => {
          const result = results.find(item => item.id === selection.id);
          return {...selection, title: result.title, location: result.location, source: result.source, sourceUrl: result.sourceUrl, locationTag: result.locationTag, text: result.text};
        });
      }
      return commit(d => {d.discoveryRuns ??= {}; d.discoveryRuns[run.id] = run; for (const id of Object.keys(d.discoveryRuns).slice(0, -3)) delete d.discoveryRuns[id]; return run;});
    }
    let selection = path.match(/^\/api\/discovery\/([^/]+)\/select$/);
    if (method === 'POST' && selection) {
      const run = store.data.discoveryRuns?.[selection[1]];
      const result = run?.results.find(r => r.id === input.resultId);
      requireValue(result, 'Select a result from a saved discovery run', 404);
      // Saving from a search must land downstream exactly like a pasted job description.
      requireValue(input.useResume === undefined || typeof input.useResume === 'boolean', 'Invalid resume selection');
      requireValue(['standard','easier','deeper'].includes(input.difficulty || 'standard'), 'Invalid difficulty');
      return commit(d => {
        const existing = Object.values(d.snapshots).find(s => s.discoveryRunId === run.id && s.resultId === result.id);
        if (existing) return existing;
        const snapshot = {id: randomUUID(), text: result.text, sourceType: 'job-source', sourceUrl: result.sourceUrl, source: result.source, capturedAt: run.capturedAt, selectedAt: new Date().toISOString(), discoveryRunId: run.id, resultId: result.id,
          practiceVersion: 3, difficulty: input.difficulty || 'standard', resume: input.useResume === false ? null : structuredClone(d.resume || null)};
        d.snapshots[snapshot.id] = snapshot; return snapshot;
      });
    }
    if (method === 'POST' && path === '/api/snapshots/from-url') {
      requireValue(typeof jobSource.fetchUrl === 'function', 'This Job Source does not support URL intake; paste the JD.', 400);
      const result = await boundedSource(() => jobSource.fetchUrl(input.url, {signal: context?.signal}), sourceTimeoutMs);
      const [validated] = matchingJobs([result], emptyProfile());
      const snapshot = {id: randomUUID(), text: validated.text, sourceType: 'job-source', sourceUrl: validated.sourceUrl, source: validated.source, capturedAt: new Date().toISOString()};
      return commit(d => (d.snapshots[snapshot.id] = snapshot));
    }
    if (method === 'POST' && path === '/api/snapshots') {
      requireValue(nonempty(input.text), 'Paste a job description');
      requireValue(input.text.length <= 100000, '職缺內容過長。');
      requireValue(input.useResume === undefined || typeof input.useResume === 'boolean', 'Invalid resume selection');
      requireValue(['standard','easier','deeper'].includes(input.difficulty || 'standard'), 'Invalid difficulty');
      const snapshot = {id: randomUUID(), text: input.text, sourceType: 'pasted-jd', capturedAt: new Date().toISOString(), practiceVersion:3, difficulty:input.difficulty || 'standard', resume:input.useResume === false ? null : structuredClone(store.data.resume || null)};
      return commit(d => (d.snapshots[snapshot.id] = snapshot));
    }
    const renameMatch = path.match(/^\/api\/snapshots\/([^/]+)\/title$/);
    if (method === 'POST' && renameMatch) {
      const snapshot = item('snapshots', renameMatch[1]);
      requireValue(typeof input.title === 'string' && input.title.length <= 120, 'Enter a job name up to 120 characters');
      const title = input.title.trim();
      return commit(d => { const s = d.snapshots[snapshot.id]; requireValue(s, 'Not found', 404); if (title) s.title = title; else delete s.title; return s; });
    }
    let match = path.match(/^\/api\/snapshots\/([^/]+)(\/(?:analysis|questions))?$/);
    if (match) {
      const snapshot = item('snapshots', match[1]);
      if (method === 'GET' && !match[2]) return snapshot;
      if (method === 'DELETE' && !match[2]) {
        await operations.cancelTarget(snapshot.id);
        const recordIds = Object.values(store.data.records).filter(r => r.snapshotId === snapshot.id).map(r => r.id);
        for (const id of recordIds) await operations.cancelTarget(id);
        const sessionIds = sessionsFor(store.data, s => s.snapshotId === snapshot.id).map(s => s.id);
        for (const id of sessionIds) await operations.cancelTarget(id);
        // Ownership is re-derived from the live data, so a recording another request
        // retained between the read and this transaction is still deleted with its job.
        const ownedByThisJob = (entry, d) => {
          const owner = entry.recordId ? d.records[entry.recordId] : entry.sessionId ? d.mockSessions?.[entry.sessionId] : null;
          return owner?.snapshotId === snapshot.id;
        };
        return deleteOwnedRecordings(ownedByThisJob, d => {for (const r of Object.values(d.records)) if (r.snapshotId===snapshot.id) removeRecord(d,r.id);for (const s of Object.values(d.mockSessions||{})) if (s.snapshotId===snapshot.id) delete d.mockSessions[s.id];delete d.snapshots[snapshot.id];delete d.analyses[snapshot.id];for (const c of Object.values(d.evidenceClaims||{})) c.capabilityLinks=c.capabilityLinks.filter(l=>l.snapshotId!==snapshot.id);cleanDerivedState(d);return {deleted:snapshot.id};});
      }
      const current = store.data.analyses[snapshot.id];
      if (current) requireUnambiguousQuestionSet(current);
      const withFocus = view => { const candidate = focusCandidate(view, store.data, snapshot.id); if (candidate) view.recommendation = {questionId: candidate.questionId, reason: 'Practise a capability or category linked to an unresolved Focus Point; choose any other question if you prefer.', reasonZh: '優先練習與尚未解決的練習重點相關的能力或題型；你也可以選擇其他題目。'}; return view; };
      const view = analysis => ({...withFocus(questionSetView(analysis, Object.values(store.data.records), snapshot.id)), evidenceContext: evidenceContext(store.data, snapshot.id, analysis.capabilities.map(c => c.id)), dueRedos: dueRedos(store.data, snapshot.id, Date.now())});
      if (method === 'GET' && match[2] === '/analysis') {
        requireValue(current, 'Generate a Question Set first', 409);
        return view(current);
      }
      if (method === 'POST' && match[2] === '/analysis') {
        if (current?.questions.length >= 8) return view(current);
        const analysis = await generate(context, () => languageModel.analyze({snapshot: {text:snapshot.text,resume:snapshot.resume,difficulty:snapshot.difficulty}, signal: context?.signal}), generated => {
          if (current) {
            generated.capabilities = [...current.capabilities, ...generated.capabilities.filter(c => !current.capabilities.some(old => old.id === c.id))];
            generated.questions = [...current.questions, ...generated.questions.filter(q => !current.questions.some(old => old.id === q.id))];
          }
          return requireUnambiguousQuestionSet(validateAnalysis(generated, snapshot, {legacyQuestions: current?.questions ?? []}), 502);
        });
        // Keep legacy question IDs and evidence so practice history remains linked.
        await commit(d => {
          requireValue(JSON.stringify(d.analyses[snapshot.id]) === JSON.stringify(current), 'Question Set changed; reload and retry', 409);
          d.analyses[snapshot.id] = analysis;
        });
        return view(analysis);
      }
      if (method === 'POST' && match[2] === '/questions') {
        requireValue(current?.questions.length >= 8, 'Generate an initial Question Set first', 409);
        requireValue(current.questions.length < 40, 'Question Set limit reached', 409);
        const analysis = await generate(context, () => languageModel.additionalQuestions({snapshot: {text:snapshot.text,resume:snapshot.resume,difficulty:snapshot.difficulty}, analysis: structuredClone(current), signal: context?.signal}), output => {
          const analysis = validateAnalysis(output, snapshot, {expanded: true, legacyQuestions: current.questions});
          requireUnambiguousQuestionSet(analysis, 502);
          requireValue(analysis.questions.length > current.questions.length && analysis.questions.length <= 40 && analysis.questions.length <= current.questions.length + 4 && JSON.stringify(analysis.capabilities) === JSON.stringify(current.capabilities) && JSON.stringify(analysis.questions.slice(0, current.questions.length)) === JSON.stringify(current.questions), 'Invalid provider output: additions must preserve existing evidence and questions', 502);
          return analysis;
        });
        await commit(d => {
          requireValue(JSON.stringify(d.analyses[snapshot.id]) === JSON.stringify(current), 'Question Set changed; reload and retry', 409);
          d.analyses[snapshot.id] = analysis;
        });
        return view(analysis);
      }
    }
    // Short Mock Session: three questions in a row, no feedback or coaching between
    // them, assessed once at the end. Stored apart from Practice Records so neither
    // has to bend its rules; a session never creates, completes or edits a record.
    if (method === 'GET' && path === '/api/mock-sessions') return sessionsFor(store.data, () => true).map(sessionView);
    if (method === 'POST' && path === '/api/mock-sessions') {
      const snapshot = item('snapshots', input.snapshotId);
      const session = createSession(store.data, snapshot);
      return commit(d => {
        requireValue(d.snapshots[snapshot.id] && d.analyses[snapshot.id], 'Job Snapshot changed or was deleted', 409);
        requireValue(!sessionsFor(d, s => s.snapshotId === snapshot.id && s.status === 'in-progress').length, 'Finish or leave the mock session you already have for this job', 409);
        d.mockSessions ??= {};
        return sessionView(d.mockSessions[session.id] = session);
      });
    }
    const sessionEntryMatch = path.match(/^\/api\/mock-sessions\/([^/]+)\/entries\/([^/]+)\/(feedback|transcription|corrections|coaching)$/);
    if (method === 'POST' && sessionEntryMatch) {
      const session = item('mockSessions', sessionEntryMatch[1]);
      const entry = session.entries.find(e => e.id === sessionEntryMatch[2]);
      requireValue(entry, 'Not found', 404);
      const entryAction = sessionEntryMatch[3];
      if (entryAction === 'transcription') {
        requireCurrentEntry(session, entry.id);
        const captured = await captureRecording({store: recordings, audio: input.audio, mimeType: input.mimeType});
        let transcript;
        try { transcript = await transcribeRecording({store: recordings, provider: speechProvider, entry: captured, signal: context?.signal}); }
        catch (error) { await recordings.remove([captured]); throw error; }
        const superseded = recordingsFor(store.data, e => e.state === 'pending' && e.sessionId === session.id);
        try {
          return await commitThenDelete(superseded, () => commit(d => {
            const current = d.mockSessions[session.id];
            requireCurrentEntry(current, entry.id);
            d.recordings ??= {};
            for (const e of superseded) delete d.recordings[e.id];
            d.recordings[captured.id] = {...captured, sessionId: session.id, state: 'pending'};
            current.transcriptDraft = {id: randomUUID(), transcript, inputMode: 'voice', recordingId: captured.id, entryId: entry.id};
            return current.transcriptDraft;
          }));
        } catch (error) { await recordings.remove([captured]); throw error; }
      }
      // Everything below is coaching on a finished session; during a run it is refused.
      requireValue(session.status === 'completed', 'Feedback and assistance are available after the mock session ends', 409);
      requireValue(entry.answer, 'A skipped question has no answer to assess', 409);
      if (entryAction === 'feedback') {
        if (entry.feedback) return entry;
        const {feedback, consensus} = await rateAnswer(context, () => languageModel.feedback({question: entry.question, transcript: entry.answer.transcript, approvedEvidence: [], signal: context?.signal}), entry.answer.transcript);
        return commit(d => {
          const target = d.mockSessions[session.id]?.entries.find(e => e.id === entry.id);
          requireValue(target?.answer?.id === entry.answer.id, 'Session changed; reload', 409);
          target.feedback = feedback;
          if (consensus) target.consensus = consensus;
          return target;
        });
      }
      if (entryAction === 'corrections') {
        if (entry.corrections) return entry.corrections;
        const output = await generate(context, () => languageModel.corrections({question: entry.question, transcript: entry.answer.transcript, signal: context?.signal}), output => validateCorrections(output, entry.answer.transcript));
        return commit(d => {
          const target = d.mockSessions[session.id]?.entries.find(e => e.id === entry.id);
          requireValue(target?.answer?.id === entry.answer.id, 'Session changed; reload', 409);
          return target.corrections = {id: entry.answer.id, corrections: output.corrections, createdAt: new Date().toISOString()};
        });
      }
      // English Assistance on a finished session answer: rewrite only, same contract.
      requireValue(input.mode === 'rewrite', 'Only an English rewrite is available for a session answer');
      const key = createHash('sha256').update(JSON.stringify({mode: 'rewrite', transcript: entry.answer.transcript})).digest('hex');
      if (entry.coaching?.[key]) return entry.coaching[key];
      const output = await generate(context, () => languageModel.coach({question: entry.question, transcript: entry.answer.transcript, mode: 'rewrite', signal: context?.signal}), output => validateCoaching(output, 'rewrite', entry.answer.transcript));
      return commit(d => {
        const target = d.mockSessions[session.id]?.entries.find(e => e.id === entry.id);
        requireValue(target?.answer?.id === entry.answer.id, 'Session changed; reload', 409);
        target.coaching ??= {};
        return target.coaching[key] = {id: key, mode: 'rewrite', ...output, createdAt: new Date().toISOString()};
      });
    }
    const sessionMatch = path.match(/^\/api\/mock-sessions\/([^/]+)(?:\/(answer|skip|summary))?$/);
    if (sessionMatch) {
      const session = item('mockSessions', sessionMatch[1]);
      const action = sessionMatch[2];
      if (method === 'GET' && !action) return sessionView(session);
      if (method === 'DELETE' && !action) {
        await operations.cancelTarget(session.id);
        return deleteOwnedRecordings(entry => entry.sessionId === session.id, d => {
          requireValue(d.mockSessions?.[session.id], 'Not found', 404);
          delete d.mockSessions[session.id];
          return {deleted: session.id};
        });
      }
      if (method === 'POST' && (action === 'answer' || action === 'skip')) {
        // An idempotent resubmit is answered before the ordering guard: the learner has
        // already moved on, so "answer in order" would wrongly reject their own retry.
        const replayed = action === 'answer' && nonempty(input.submissionId) && session.entries.find(e => e.answer?.submissionId === input.submissionId);
        if (replayed) { requireValue(replayed.answer.transcript === input.transcript && replayed.id === input.entryId, 'Submission identifier already used for another answer', 409); return sessionView(session); }
        const entry = requireCurrentEntry(session, input.entryId);
        if (action === 'skip') {
          const stranded = recordingsFor(store.data, e => e.state === 'pending' && e.sessionId === session.id);
          return commitThenDelete(stranded, () => commit(d => {
            const current = d.mockSessions[session.id];
            const target = requireCurrentEntry(current, input.entryId);
            for (const e of stranded) delete d.recordings[e.id];
            delete current.transcriptDraft;
            target.skipped = true; target.skippedAt = new Date().toISOString(); current.updatedAt = target.skippedAt;
            if (sessionFinished(current)) current.status = 'awaiting-summary';
            return sessionView(current);
          }));
        }
        requireValue(nonempty(input.transcript) && input.transcript.length <= 100000, 'Enter an answer up to 100000 characters');
        if (input.submissionId !== undefined) requireValue(nonempty(input.submissionId) && input.submissionId.length <= 100, 'Invalid submission identifier');
        const voice = input.transcriptDraftId !== undefined;
        if (voice) requireValue(session.transcriptDraft?.id === input.transcriptDraftId && session.transcriptDraft.entryId === entry.id, 'Transcript draft changed; review again', 409);
        const promotedId = voice ? session.transcriptDraft.recordingId : undefined;
        const abandoned = recordingsFor(store.data, e => e.state === 'pending' && e.sessionId === session.id && e.id !== promotedId);
        const answer = {id: randomUUID(), transcript: input.transcript, inputMode: voice ? 'voice' : 'text', submittedAt: new Date().toISOString(), ...(input.submissionId ? {submissionId: input.submissionId} : {}),
          ...(promotedId ? {recordingId: promotedId, transcriptEdited: session.transcriptDraft.transcript !== input.transcript} : {})};
        return commitThenDelete(abandoned, () => commit(d => {
          const current = d.mockSessions[session.id];
          const target = requireCurrentEntry(current, input.entryId);
          if (input.submissionId) requireValue(!current.entries.some(e => e.answer?.submissionId === input.submissionId), 'Submission identifier already used for another answer', 409);
          for (const e of abandoned) delete d.recordings[e.id];
          if (promotedId) { const kept = d.recordings?.[promotedId]; requireValue(kept, 'Recording is no longer available; record again', 409); kept.state = 'retained'; kept.attemptId = answer.id; }
          delete current.transcriptDraft;
          target.answer = answer; current.updatedAt = answer.submittedAt;
          if (sessionFinished(current)) current.status = 'awaiting-summary';
          return sessionView(current);
        }));
      }
      if (method === 'POST' && action === 'summary') {
        requireValue(sessionFinished(session), 'Answer or skip every question before ending the session', 409);
        if (session.summary || session.status === 'completed') return sessionView(session);
        const answered = session.entries.filter(entry => entry.answer);
        const completedAt = new Date().toISOString();
        // Every question skipped: no provider call, and no invented assessment.
        if (!answered.length) {
          return commit(d => { const current = d.mockSessions[session.id]; requireValue(sessionFinished(current), 'Session changed; reload', 409); current.status = 'completed'; current.completedAt ??= completedAt; current.summary = {nothingToAssess: true}; return sessionView(current); });
        }
        const summary = await generate(context, () => languageModel.mockSummary({answers: answered.map(entry => ({question: entry.question, transcript: entry.answer.transcript})), signal: context?.signal}), output => validateMockSummary(output, answered.map(entry => entry.answer.transcript)));
        return commit(d => {
          const current = d.mockSessions[session.id];
          requireValue(current && sessionFinished(current) && JSON.stringify(current.entries.map(e => e.answer?.id ?? null)) === JSON.stringify(session.entries.map(e => e.answer?.id ?? null)), 'Session changed; reload', 409);
          current.summary = summary; current.status = 'completed'; current.completedAt ??= completedAt;
          return sessionView(current);
        });
      }
    }
    if (method === 'POST' && path === '/api/records') {
      const snapshot = item('snapshots', input.snapshotId);
      const analysis = store.data.analyses[snapshot.id];
      if (analysis) requireUnambiguousQuestionSet(analysis);
      const question = questionInSet(analysis, input.questionId);
      requireValue(question, 'Select a generated question');
      const record = {id: randomUUID(), snapshotId: snapshot.id, question: structuredClone(question), attempts: [], followUps: [], status: 'answer', createdAt: new Date().toISOString(), focusPoint: null};
      return commit(d => {requireValue(d.snapshots[snapshot.id] && d.analyses[snapshot.id],'Job Snapshot changed or was deleted',409);requireUnambiguousQuestionSet(d.analyses[snapshot.id]);requireValue(questionInSet(d.analyses[snapshot.id], question.id),'Job Snapshot changed or was deleted',409);return d.records[record.id]=record;});
    }
    if (method === 'POST' && path === '/api/records/from-focus') {
      const source = item('records', input.recordId);
      requireValue(source.status === 'completed' && nonempty(source.focusPoint), 'Complete a practice and choose a Focus Point before continuing it', 409);
      const snapshot = item('snapshots', source.snapshotId);
      const analysis = store.data.analyses[snapshot.id];
      requireValue(analysis?.questions?.length, 'Generate a Question Set first', 409);
      requireUnambiguousQuestionSet(analysis);
      // Same-JD scenario: prefer an unpractised question in the source category, so
      // the learner works the same focus in a fresh situation without new generation.
      const snapRecords = Object.values(store.data.records).filter(r => r.snapshotId === snapshot.id);
      const used = id => snapRecords.some(r => r.question.id === id);
      const sameCategory = analysis.questions.filter(q => q.category === source.question.category && q.id !== source.question.id);
      const question = sameCategory.find(q => !used(q.id)) || sameCategory[0] || analysis.questions.find(q => q.id !== source.question.id) || analysis.questions[0];
      const record = {id: randomUUID(), snapshotId: snapshot.id, question: structuredClone(question), attempts: [], followUps: [], status: 'answer', createdAt: new Date().toISOString(), focusPoint: null, focusOrigin: {recordId: source.id, questionId: source.question.id, questionText: source.question.text, focusPoint: source.focusPoint}};
      return commit(d => {
        requireValue(d.records[source.id]?.status === 'completed' && d.snapshots[snapshot.id] && d.analyses[snapshot.id]?.questions.some(q => q.id === question.id), 'Practice changed; reload', 409);
        return d.records[record.id] = record;
      });
    }
    // Redo of a due question: a new record for the same question and job, started once
    // per original (see startRedo). Stored decisions only, no model call.
    if (method === 'POST' && path === '/api/records/from-redo') {
      const source = item('records', input.recordId);
      return commit(d => startRedo(d, source.id, Date.now()));
    }
    let followUpMatch = path.match(/^\/api\/records\/([^/]+)\/follow-ups(?:\/([^/]+)\/(attempt|feedback|transcription))?$/);
    if (followUpMatch) {
      const record = item('records', followUpMatch[1]);
      const followUps = Array.isArray(record.followUps) ? record.followUps : [];
      const followUpId = followUpMatch[2];
      const action = followUpMatch[3];
      if (method === 'POST' && !followUpId) {
        requireValue(record.status !== 'completed', 'Completed practice cannot add a follow-up', 409);
        requireValue(followUps.length < 2, 'This practice already has two follow-ups', 409);
        const latestPrimaryAttempt = record.attempts.at(-1);
        requireValue(latestPrimaryAttempt?.feedback, 'Complete primary answer feedback before asking a follow-up', 409);
        requireValue(followUps.every(node => node.status === 'completed' && node.attempt?.feedback), 'Complete the preceding follow-up feedback first', 409);
        const createdAt = new Date().toISOString();
        const primaryAnswerSnapshot=followUps.length
          ? structuredClone(followUps[0].primaryAnswerSnapshot)
          : {attemptId:latestPrimaryAttempt.id,transcript:latestPrimaryAttempt.transcript,feedback:structuredClone(latestPrimaryAttempt.feedback),capturedAt:createdAt};
        requireValue(nonempty(primaryAnswerSnapshot?.transcript) && primaryAnswerSnapshot?.feedback, 'Saved primary answer context is incomplete', 409);
        const primaryQuestion={text:record.question.text,...(nonempty(record.question.meaningZh)?{meaningZh:record.question.meaningZh}:{})};
        const primaryAnswer = {transcript:primaryAnswerSnapshot.transcript};
        const previousFollowUps = followUps.map(node => ({question:structuredClone(node.question),answer:{transcript:node.attempt.transcript}}));
        const question = await generate(context, () => languageModel.followUp({primaryQuestion,primaryAnswer,previousFollowUps,signal:context?.signal}), validateFollowUp);
        const node = {
          id:randomUUID(),
          question,
          primaryAnswerSnapshot,
          previousFollowUpsSnapshot:followUps.map(previous => ({id:previous.id,question:structuredClone(previous.question),attempt:structuredClone(previous.attempt)})),
          attempt:null,
          status:'answer',
          createdAt
        };
        return commit(d => {
          const current=d.records[record.id];
          requireValue(current && current.status !== 'completed', 'Practice was completed or deleted', 409);
          const currentFollowUps=Array.isArray(current.followUps)?current.followUps:[];
          requireValue(current.attempts.at(-1)?.id===latestPrimaryAttempt.id && current.attempts.at(-1)?.feedback && JSON.stringify(currentFollowUps)===JSON.stringify(followUps), 'Practice changed; reload', 409);
          current.followUps??=[];
          requireValue(current.followUps.length<2 && current.followUps.every(previous=>previous.status==='completed'&&previous.attempt?.feedback), 'Follow-up state changed; reload', 409);
          current.followUps.push(node);current.updatedAt=createdAt;return node;
        });
      }
      const node=followUps.find(value=>value.id===followUpId);
      requireValue(node, 'Follow-up not found', 404);
      // A follow-up records against its own node: the transcript draft and the Answer
      // Recording belong to this follow-up, never to the primary attempt.
      if (method === 'POST' && action === 'transcription') {
        requireValue(record.status!=='completed','Completed practice cannot accept another answer',409);
        requireValue(!node.attempt && node.status==='answer' && followUps.at(-1)?.id===node.id,'This follow-up already has an answer',409);
        const captured = await captureRecording({store: recordings, audio: input.audio, mimeType: input.mimeType});
        let transcript;
        try { transcript = await transcribeRecording({store: recordings, provider: speechProvider, entry: captured, signal: context?.signal}); }
        catch (error) { await recordings.remove([captured]); throw error; }
        const superseded = recordingsFor(store.data, entry => entry.state === 'pending' && entry.followUpId === node.id);
        try {
          return await commitThenDelete(superseded, () => commit(d => {
            const current=d.records[record.id];const currentNode=current?.followUps?.find(value=>value.id===node.id);
            requireValue(current && current.status!=='completed' && currentNode && !currentNode.attempt && currentNode.status==='answer','Practice changed; reload',409);
            d.recordings ??= {};
            for (const entry of superseded) delete d.recordings[entry.id];
            d.recordings[captured.id] = {...captured, recordId: record.id, followUpId: node.id, state: 'pending'};
            currentNode.transcriptDraft = {id: randomUUID(), transcript, inputMode: 'voice', recordingId: captured.id};
            return currentNode.transcriptDraft;
          }));
        } catch (error) { await recordings.remove([captured]); throw error; }
      }
      if (method === 'POST' && action === 'attempt') {
        requireValue(nonempty(input.transcript) && input.transcript.length<=100000, 'Enter a follow-up answer up to 100000 characters');
        if(input.submissionId!==undefined)requireValue(nonempty(input.submissionId)&&input.submissionId.length<=100,'Invalid submission identifier');
        if(node.attempt){
          requireValue(input.submissionId && node.attempt.submissionId===input.submissionId && node.attempt.transcript===input.transcript, 'This follow-up already has an answer',409);
          return node;
        }
        requireValue(record.status!=='completed','Completed practice cannot accept another answer',409);
        requireValue(node.status==='answer' && followUps.at(-1)?.id===node.id,'Follow-up state changed; reload',409);
        if(input.submissionId)requireValue(!followUps.some(value=>value.attempt?.submissionId===input.submissionId),'Submission identifier already used for another answer',409);
        const voice = input.transcriptDraftId !== undefined;
        if (voice) requireValue(node.transcriptDraft?.id === input.transcriptDraftId, 'Transcript draft changed; review again', 409);
        const promotedId = voice ? node.transcriptDraft.recordingId : undefined;
        const abandoned = recordingsFor(store.data, entry => entry.state === 'pending' && entry.followUpId === node.id && entry.id !== promotedId);
        const submittedAt=new Date().toISOString();
        const attempt={id:randomUUID(),transcript:input.transcript,inputMode:voice?'voice':'text',submittedAt,...(input.submissionId?{submissionId:input.submissionId}:{}),
          ...(promotedId?{recordingId:promotedId,transcriptEdited:node.transcriptDraft.transcript!==input.transcript}:{}),feedback:null};
        return commitThenDelete(abandoned, () => commit(d=>{
          const current=d.records[record.id];const currentFollowUps=current?.followUps||[];const currentNode=currentFollowUps.find(value=>value.id===node.id);
          requireValue(current && current.status!=='completed' && currentNode && !currentNode.attempt && currentNode.status==='answer' && currentFollowUps.at(-1)?.id===node.id,'Practice changed; reload',409);
          if(input.submissionId)requireValue(!currentFollowUps.some(value=>value.attempt?.submissionId===input.submissionId),'Submission identifier already used for another answer',409);
          for (const entry of abandoned) delete d.recordings[entry.id];
          if (promotedId) { const kept = d.recordings?.[promotedId]; requireValue(kept, 'Recording is no longer available; record again', 409); kept.state='retained'; kept.attemptId=attempt.id; }
          currentNode.attempt=attempt;currentNode.status='feedback';delete currentNode.transcriptDraft;currentNode.updatedAt=submittedAt;current.updatedAt=submittedAt;return currentNode;
        }));
      }
      if (method === 'POST' && action === 'feedback') {
        requireValue(record.status!=='completed','Completed practice cannot generate feedback',409);
        requireValue(node.attempt,'Submit a follow-up answer first',409);
        if(node.attempt.feedback)return node;
        requireValue(node.status==='feedback','Follow-up state changed; reload',409);
        const {feedback,consensus}=await rateAnswer(context,()=>languageModel.feedback({question:node.question,transcript:node.attempt.transcript,approvedEvidence:[],signal:context?.signal}),node.attempt.transcript);
        const completedAt=new Date().toISOString();
        return commit(d=>{
          const current=d.records[record.id];const currentNode=current?.followUps?.find(value=>value.id===node.id);
          requireValue(current && current.status!=='completed' && currentNode?.status==='feedback' && currentNode.attempt?.id===node.attempt.id && !currentNode.attempt.feedback,'Practice changed; reload',409);
          currentNode.attempt.feedback=feedback;if(consensus)currentNode.attempt.consensus=consensus;currentNode.status='completed';currentNode.completedAt=completedAt;currentNode.updatedAt=completedAt;current.updatedAt=completedAt;return currentNode;
        });
      }
    }
    match = path.match(/^\/api\/records\/([^/]+)(?:\/(draft|attempts|feedback|comparison|redo-comparison|complete|reference|transcription|evidence-context|coaching|corrections))?$/);
    if (match) {
      const record = item('records', match[1]);
      const action = match[2];
      if (method === 'GET' && !action) return record;
      if (method === 'POST' && action === 'corrections') {
        requireValue(nonempty(input.attemptId), 'Select an answered attempt');
        const primary = record.attempts.find(a => a.id === input.attemptId);
        const followUpNode = (record.followUps || []).find(node => node.attempt?.id === input.attemptId);
        const attempt = primary || followUpNode?.attempt;
        requireValue(attempt, 'Answer attempt not found', 404);
        requireValue(attempt.feedback, 'Complete feedback before requesting corrections', 409);
        if (record.corrections?.[input.attemptId]) return record.corrections[input.attemptId];
        const question = primary ? record.question : followUpNode.question;
        const output = await generate(context, () => languageModel.corrections({question, transcript: attempt.transcript, signal: context?.signal}), output => validateCorrections(output, attempt.transcript));
        return commit(d => {
          const r = d.records[record.id];
          requireValue(r, 'Not found', 404);
          const target = r.attempts.find(a => a.id === input.attemptId) || (r.followUps || []).find(node => node.attempt?.id === input.attemptId)?.attempt;
          requireValue(target?.feedback, 'Practice changed; reload', 409);
          r.corrections ??= {};
          const result = {id: input.attemptId, corrections: output.corrections, createdAt: new Date().toISOString()};
          r.corrections[input.attemptId] = result;
          return result;
        });
      }
      if (method === 'DELETE' && !action) {
        await operations.cancelTarget(record.id);
        const owned = recordingsFor(store.data, entry => entry.recordId === record.id);
        return commitThenDelete(owned, () => commit(d => removeRecord(d, record.id)));
      }
      if (method === 'GET' && action === 'evidence-context') return evidenceContext(store.data, record.snapshotId, record.question.capabilityIds);
      if (method === 'POST' && action === 'coaching') {
        const mode=input.mode;
        requireValue(['hint','gap','rewrite','ideas','illustrative'].includes(mode),'Invalid coaching mode');
        const attempt=record.attempts.at(-1);
        if(mode==='rewrite')requireValue(attempt?.feedback,'請先回答並取得回饋，再看英文示範。',409);
        const transcript=mode==='rewrite'?attempt.transcript:mode==='ideas'?input.transcript:'';
        requireValue(typeof transcript==='string' && transcript.length<=100000 && (mode!=='ideas'||nonempty(transcript)),'請先寫下想法。');
        const key=createHash('sha256').update(JSON.stringify({mode,transcript})).digest('hex');
        if(record.coaching?.[key])return record.coaching[key];
        const output=await generate(context,()=>languageModel.coach({question:record.question,transcript,mode,signal:context?.signal}),output=>validateCoaching(output,mode,transcript));
        return commit(d=>{const r=d.records[record.id];requireValue(r,'Not found',404);r.coaching??={};const result={id:key,mode,...output,createdAt:new Date().toISOString()};r.coaching[key]=result;return result;});
      }
      if (method === 'POST' && action === 'transcription') {
        requireValue(record.status !== 'completed' && record.attempts.length < 2 && record.attempts.every(a => a.feedback), 'Finish feedback before recording a revision', 409);
        const captured = await captureRecording({store: recordings, audio: input.audio, mimeType: input.mimeType});
        let transcript;
        try { transcript = await transcribeRecording({store: recordings, provider: speechProvider, entry: captured, signal: context?.signal}); }
        catch (error) { await recordings.remove([captured]); throw error; }
        // A new recording for this practice supersedes an earlier unsubmitted one.
        // Follow-up recordings also carry this recordId, so they must be excluded here:
        // recording a primary revision must never discard an unsubmitted follow-up take.
        const superseded = recordingsFor(store.data, entry => entry.state === 'pending' && entry.recordId === record.id && !entry.followUpId);
        try {
          return await commitThenDelete(superseded, () => commit(d => {
            const r = d.records[record.id];
            requireValue(r, 'Practice was deleted', 409);
            requireValue(r.status !== 'completed' && r.attempts.length === record.attempts.length, 'Practice changed; reload', 409);
            d.recordings ??= {};
            for (const entry of superseded) delete d.recordings[entry.id];
            d.recordings[captured.id] = {...captured, recordId: record.id, state: 'pending'};
            r.transcriptDraft = {id: randomUUID(), transcript, inputMode: 'voice', recordingId: captured.id};
            return r.transcriptDraft;
          }));
        } catch (error) { await recordings.remove([captured]); throw error; }
      }
      if (method === 'POST' && action === 'draft') {
        requireValue(typeof input.transcript === 'string' && input.transcript.length <= 100000, 'Enter a text draft up to 100000 characters');
        requireValue(input.ideasText === undefined || (typeof input.ideasText === 'string' && input.ideasText.length <= 50000), '想法內容最多 50,000 字。');
        return commit(d => {
          const r = d.records[record.id];
          requireValue(r && r.status !== 'completed' && r.attempts.length < 2 && r.attempts.every(a => a.feedback) && input.attemptIndex === r.attempts.length, 'Practice changed; reload before editing', 409);
          r.writtenDraft = {transcript: input.transcript, ideasText:input.ideasText ?? (r.writtenDraft?.attemptIndex===input.attemptIndex?r.writtenDraft.ideasText:'') ?? '', attemptIndex: input.attemptIndex, savedAt: new Date().toISOString()};
          r.updatedAt = r.writtenDraft.savedAt;
          return r.writtenDraft;
        });
      }
      if (method === 'POST' && action === 'attempts') {
        requireValue(nonempty(input.transcript), 'Enter an answer');
        // The session answer limit; an over-long answer is refused, never truncated, so
        // every quote stays an exact substring of what the learner submitted.
        requireValue(input.transcript.length <= 100000, 'Enter an answer up to 100000 characters');
        if (input.submissionId !== undefined) {
          requireValue(nonempty(input.submissionId) && input.submissionId.length <= 100, 'Invalid submission identifier');
          const existing = record.attempts.find(a => a.submissionId === input.submissionId);
          if (existing) {
            requireValue(existing.transcript === input.transcript && record.attempts.indexOf(existing) === input.attemptIndex, 'Submission identifier already used for another answer', 409);
            return record;
          }
          requireValue(input.attemptIndex === record.attempts.length, 'Practice changed; reload', 409);
        }
        requireValue(record.status !== 'completed' && record.attempts.length < 2 && record.attempts.every(a => a.feedback), 'Finish feedback before revising; at most two attempts', 409);
        const voice = input.transcriptDraftId !== undefined;
        if (voice) requireValue(record.transcriptDraft?.id === input.transcriptDraftId, 'Transcript draft changed; review again', 409);
        // Promote this answer's recording; drop any other unsubmitted one for this practice.
        const promotedId = voice ? record.transcriptDraft.recordingId : undefined;
        const abandoned = recordingsFor(store.data, entry => entry.state === 'pending' && entry.recordId === record.id && !entry.followUpId && entry.id !== promotedId);
        const attempt = {id: randomUUID(), transcript: input.transcript, inputMode: voice ? 'voice' : 'text', submittedAt: new Date().toISOString(), ...(input.submissionId ? {submissionId: input.submissionId} : {}),
          // The recording is evidence of what was said; an edited transcript is labelled,
          // never re-cut, so the audio is not presented as matching the edited text.
          ...(promotedId ? {recordingId: promotedId, transcriptEdited: record.transcriptDraft.transcript !== input.transcript} : {}), feedback: null};
        return commitThenDelete(abandoned, () => commit(d => {
          const r = d.records[record.id];
          requireValue(r, 'Practice was deleted', 409);
          const existing = input.submissionId && r.attempts.find(a => a.submissionId === input.submissionId);
          if (existing) {
            requireValue(existing.transcript === input.transcript && r.attempts.indexOf(existing) === input.attemptIndex, 'Submission identifier already used for another answer', 409);
            return r;
          }
          requireValue(r.status !== 'completed' && r.attempts.length === record.attempts.length, 'Practice changed; reload', 409);
          for (const entry of abandoned) delete d.recordings[entry.id];
          if (promotedId) { const kept = d.recordings?.[promotedId]; requireValue(kept, 'Recording is no longer available; record again', 409); kept.state = 'retained'; kept.attemptId = attempt.id; }
          if (store.data.snapshots[r.snapshotId]?.practiceVersion !== 3) captureAnswerClaims(d, r, attempt); r.attempts.push(attempt); delete r.transcriptDraft; delete r.writtenDraft; r.updatedAt = attempt.submittedAt; r.status = 'feedback'; return r;
        }));
      }
      if (method === 'POST' && action === 'feedback') {
        const attempt = record.attempts.at(-1);
        requireValue(attempt, 'Submit an answer first', 409);
        if (attempt.feedback) return record;
        const {feedback, consensus} = await rateAnswer(context, () => languageModel.feedback({question: record.question, transcript: attempt.transcript, previousAttempt: record.attempts.length>1?record.attempts[0]:undefined, approvedEvidence: store.data.snapshots[record.snapshotId]?.practiceVersion === 3 ? [] : evidenceContext(store.data, record.snapshotId, record.question.capabilityIds).approvedEvidence, signal: context?.signal}), attempt.transcript);
        return commit(d => {
          const r = d.records[record.id];
          requireValue(r.attempts.at(-1).id === attempt.id, 'Practice changed; reload', 409);
          r.attempts.at(-1).feedback = feedback; if (consensus) r.attempts.at(-1).consensus = consensus; r.updatedAt = new Date().toISOString(); r.status = r.attempts.length === 2 ? 'compare' : 'revise';
          if (r.attempts.length === 2) r.comparison = {attemptIds: r.attempts.map(a => a.id), changes: Object.fromEntries(dimensions.map(d => [d, {before: r.attempts[0].feedback.ratings[d], after: r.attempts[1].feedback.ratings[d]}])), remainingPriority: feedback.priorityImprovement};
          return r;
        });
      }
      if (method === 'GET' && action === 'reference') {
        requireValue(record.attempts.length === 2 && record.attempts.every(a => a.feedback), 'Reference unavailable until revision feedback', 409);
        return {reference: 'State your approach, explain the assumptions, work through an example, then discuss a trade-off. This is an answer outline, not a claim about your experience.'};
      }
      if (method === 'GET' && action === 'comparison') {
        requireValue(record.attempts.length === 2 && record.attempts.every(a => a.feedback), 'Complete both feedback reports first', 409);
        const hasConsensus = record.attempts.some(attempt => attempt.consensus);
        return {...record.comparison, ...(hasConsensus && {changes: markComparable(record.comparison.changes, record.attempts)}), attempts: record.attempts};
      }
      if (method === 'GET' && action === 'redo-comparison') return redoComparison(store.data, record.id);
      if (method === 'POST' && action === 'complete') {
        requireValue(record.attempts.length >= 1 && record.attempts.every(a => a.feedback), 'Complete feedback first', 409);
        requireValue(!(record.followUps||[]).some(node=>node.attempt&&!node.attempt.feedback), 'Complete follow-up feedback before ending this practice', 409);
        requireValue(nonempty(input.focusPoint) && input.focusPoint.length <= 500 && /[\p{L}\p{N}]/u.test(input.focusPoint), 'Choose one meaningful Focus Point (up to 500 characters)');
        // Completing discards the transcript draft, so its unsubmitted recording goes too.
        const stranded = recordingsFor(store.data, entry => entry.state === 'pending' && entry.recordId === record.id);
        return commitThenDelete(stranded, () => commit(d => { const r = d.records[record.id]; requireValue(r && r.attempts.length >= 1 && r.attempts.every(a=>a.feedback), 'Complete feedback first', 409); requireValue(!(r.followUps||[]).some(node=>node.attempt&&!node.attempt.feedback), 'Complete follow-up feedback before ending this practice', 409); if (r.status === 'completed') {requireValue(r.focusPoint === input.focusPoint, 'Completed Focus Point is immutable; start a new loop', 409); return r;} r.focusPoint = input.focusPoint; if(r.writtenDraft)r.unsubmittedDraft=r.writtenDraft; delete r.writtenDraft; delete r.transcriptDraft; for (const node of r.followUps || []) delete node.transcriptDraft; for (const entry of stranded) delete d.recordings[entry.id]; r.status = 'completed'; r.completedAt ??= new Date().toISOString(); cleanDerivedState(d); return r; }));
      }
    }
    throw new AppError('Not found', 404);
  }
  const handler = async (req, res) => {
    try {
      requestPolicy(req);
      const path = new URL(req.url, 'http://localhost').pathname;
      // Playback of one retained Answer Recording. Binary, local-only, never cached.
      const playback = path.match(/^\/api\/recordings\/([^/]+)$/);
      if (req.method === 'GET' && playback) {
        const entry = store.data.recordings?.[playback[1]];
        // Defence in depth: an entry whose owning practice or session is gone is treated
        // as deleted, so no recording can outlive the thing the learner deleted.
        const owner = entry?.recordId ? store.data.records?.[entry.recordId] : entry?.sessionId ? store.data.mockSessions?.[entry.sessionId] : null;
        requireValue(entry && entry.state === 'retained' && owner, 'Recording is no longer available', 404);
        let content;
        try { content = await recordings.read(entry); }
        catch (error) { requireValue(error.code !== 'ENOENT', 'Recording is no longer available', 404); throw error; }
        res.writeHead(200, {'Content-Type': entry.mimeType, 'Content-Length': content.length, 'Cache-Control': 'no-store', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff'});
        res.end(content);
        return;
      }
      if (path.startsWith('/api/')) {
        const input = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await body(req, path.endsWith('/transcription') ? recordingMaxRequestBytes : path === '/api/resume/extract' ? resumeExtractRequestMaxBytes : 1_000_000) : {};
        let external;
        if(req.method==='POST'){
          const standard=path.match(/^\/api\/(?:snapshots|records)\/([^/]+)\/(analysis|questions|feedback|transcription|coaching|corrections)$/);
          const followUpGeneration=path.match(/^\/api\/records\/([^/]+)\/follow-ups$/);
          const followUpFeedback=path.match(/^\/api\/records\/([^/]+)\/follow-ups\/[^/]+\/feedback$/);
          const followUpTranscription=path.match(/^\/api\/records\/([^/]+)\/follow-ups\/([^/]+)\/transcription$/);
          const sessionSummary=path.match(/^\/api\/mock-sessions\/([^/]+)\/summary$/);
          const sessionEntry=path.match(/^\/api\/mock-sessions\/([^/]+)\/entries\/([^/]+)\/(feedback|transcription|corrections|coaching)$/);
          if(sessionSummary)external={targetId:sessionSummary[1],kind:'session-summary'};
          // Scoped to the entry: opening feedback for one question must not block another.
          else if(sessionEntry)external={targetId:`${sessionEntry[1]}:${sessionEntry[2]}`,kind:`session-${sessionEntry[3]}`};
          else if(standard)external={targetId:standard[1],kind:standard[2]};
          else if(followUpGeneration)external={targetId:followUpGeneration[1],kind:'follow-up'};
          else if(followUpFeedback)external={targetId:followUpFeedback[1],kind:'follow-up-feedback'};
          else if(followUpTranscription)external={targetId:followUpTranscription[1],kind:'follow-up-transcription'};
          else if(path==='/api/discovery/interpret')external={targetId:'workspace',kind:'interpret'};
          else if(path==='/api/focus-merges/suggest')external={targetId:'workspace',kind:'focus-merge'};
          else if(['/api/discovery','/api/snapshots/from-url'].includes(path))external={targetId:'workspace',kind:path.endsWith('from-url')?'url':'discovery'};
        }
        const replay = async op => {
          if (['analysis','questions'].includes(op.kind)) return route('GET',`/api/snapshots/${op.targetId}/analysis`,{});
          if (op.kind==='coaching') {const r=item('records',op.targetId); requireValue(r.coaching?.[op.resultId],'Assistance no longer available',409);return r.coaching[op.resultId];}
          if (op.kind==='corrections') {const r=item('records',op.targetId); requireValue(r.corrections?.[op.resultId],'Corrections no longer available',409);return r.corrections[op.resultId];}
          if (['follow-up','follow-up-feedback'].includes(op.kind)) {const r=item('records',op.targetId);const node=r.followUps?.find(value=>value.id===op.resultId);requireValue(node,'Follow-up no longer available',409);return node;}
          if (op.kind==='feedback') return item('records',op.targetId);
          if (op.kind==='transcription') {const r=item('records',op.targetId);requireValue(r.transcriptDraft?.id===op.resultId,'Transcript already consumed; reopen saved record',409);return r.transcriptDraft;}
          if (op.kind==='follow-up-transcription') {const r=item('records',op.targetId);const draft=(r.followUps||[]).map(n=>n.transcriptDraft).find(d=>d?.id===op.resultId);requireValue(draft,'Transcript already consumed; reopen saved record',409);return draft;}
          // A per-entry operation's targetId is `${sessionId}:${entryId}`.
          const ofSession = () => item('mockSessions', op.targetId.split(':')[0]);
          if (op.kind==='session-summary') return sessionView(item('mockSessions',op.targetId));
          if (op.kind==='session-transcription') {const s=ofSession();requireValue(s.transcriptDraft?.id===op.resultId,'Transcript already consumed; reopen the session',409);return s.transcriptDraft;}
          if (op.kind==='session-feedback') {const s=ofSession();const entry=s.entries.find(e=>e.id===op.resultId);requireValue(entry,'Session answer no longer available',409);return entry;}
          if (op.kind==='session-corrections') {const s=ofSession();const saved=s.entries.map(e=>e.corrections).find(c=>c?.id===op.resultId);requireValue(saved,'Corrections no longer available',409);return saved;}
          if (op.kind==='session-coaching') {const s=ofSession();const saved=s.entries.flatMap(e=>Object.values(e.coaching||{})).find(c=>c.id===op.resultId);requireValue(saved,'Assistance no longer available',409);return saved;}
          if (op.kind==='interpret') {const saved=store.data.jobSearchProposal;requireValue(saved?.id===op.resultId,'Search criteria expired; describe the job again',409);return saved;}
          if (op.kind==='focus-merge') {const saved=storedProposal(store.data.focusMergeProposal);requireValue(saved?.id===op.resultId,'Merge suggestions expired; ask for suggestions again',409);return saved;}
          if (op.kind==='url') return item('snapshots',op.resultId);
          const run=store.data.discoveryRuns?.[op.resultId];requireValue(run,'Discovery run expired; start a new request',409);return run;
        };
        const result = external ? await operations.run({kind:external.kind,targetId:external.targetId,requestId:req.headers['x-request-id'],input,execute:context=>route(req.method,path,input,context),replay}) : await route(req.method,path,input);
        res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(result));
      } else {
        // Fonts are self-hosted Latin subsets (ADR 0013: no third-party request on page load).
        const fonts = ['inter-latin-400-normal', 'inter-latin-500-normal', 'inter-latin-600-normal', 'inter-latin-700-normal', 'jetbrains-mono-latin-400-normal', 'jetbrains-mono-latin-500-normal'];
        const name = {'/': 'index.html', '/app.js': 'app.js', '/annotate.js': 'annotate.js', '/voice.js': 'voice.js', '/style.css': 'style.css', ...Object.fromEntries(fonts.map(font => [`/fonts/${font}.woff2`, `fonts/${font}.woff2`]))}[path];
        requireValue(name, 'Not found', 404);
        let content = await readFile(new URL(`../public/${name}`, import.meta.url));
        const headers = {'Content-Type': name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : name.endsWith('.woff2') ? 'font/woff2' : 'text/html', // media-src must name blob: explicitly: read-aloud audio is fetched as JSON and
// played from a blob URL, which 'self' does not cover, so without this every
// reading fails with MEDIA_ERR_SRC_NOT_SUPPORTED. Retained recordings stream from
// this origin and are covered by 'self'.
'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'", 'Vary':'Accept-Encoding'};
        if (!name.endsWith('.woff2') && /(?:^|,)\s*gzip(?:\s*;|\s*,|$)/i.test(String(req.headers['accept-encoding'] || ''))) {content=gzipSync(content);headers['Content-Encoding']='gzip';}
        res.writeHead(200, headers); res.end(content);
      }
    } catch (error) {
      res.writeHead(error.status || 502, {'Content-Type': 'application/json'});
      // A server-side failure used to collapse into one generic sentence, so a rejected
      // recording and a broken disk read identically and retrying was a guess. An
      // AppError's `reason` is our own wording, vetted never to quote a provider body,
      // so it is safe to return; anything else still falls back to the generic text.
      res.end(JSON.stringify({error: error.status===504?'Provider operation timed out; retry your original action.':error.status===429?'Provider rate limit reached; retry later.':error instanceof AppError ? error.reason : 'Provider or storage operation failed; your saved work is retained. Retry.', retryable: !error.status || error.status === 429 || error.status >= 500}));
    }
  };
  const server = http.createServer(handler);
  return {server, store, handler};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo=process.env.COACH_DEPLOYMENT_MODE==='demo';
  requireValue(!process.env.COACH_DEPLOYMENT_MODE||demo,'Unsupported deployment mode');
  // Checked in every mode so an invalid value always stops startup; the public demo
  // still rates once, because more than one rating run there is Ask-first.
  const gradingRuns=gradingRunCount();
  const application=demo
    ? await (await import('./demo-server.js')).createDemoApplication({applicationFactory:createApplication,rootDirectory:process.env.DEMO_WORKSPACE_ROOT||'/tmp/interview-coach-demo',seedDirectory:process.env.DEMO_SEED_DIR||fileURLToPath(new URL('../demo/seed',import.meta.url))})
    : await createApplication({directory: process.env.WORKSPACE_DIR || '.workspace', ...configuredProviders(), ...operationBudgets(), gradingRuns});
  const {server}=application;
  const port = Number(process.env.PORT || 4310);
  const host=process.env.HOST||(demo?'0.0.0.0':'127.0.0.1');
  let stopping=false;
  const stop=()=>{
    if(stopping)return;stopping=true;
    server.close(async()=>{try{await application.close?.();}finally{process.exit(0);}});
    setTimeout(()=>process.exit(1),10_000).unref();
  };
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  server.once('error', error => {
    if (error.code === 'EADDRINUSE') {
      console.error(`無法啟動：${host}:${port} 已被其他服務占用。`);
      console.error(`若 Interview Coach 已在執行，請先停止原本的服務，再重新啟動。`);
    } else {
      console.error(`無法啟動 Interview Coach：${error.code || error.message}`);
    }
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Interview Coach: http://${host}:${server.address().port}`));
}
