import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gradingRunCount, operationKindBudgets, maxFeedbackTimeoutMs} from '../src/server.js';
import {harness, setup} from './helpers.js';
import {FakeLanguageModel} from '../src/providers.js';

// Starts `node src/server.js` on a free port with its own temporary workspace and only
// the variables this test names, so a developer's provider settings never leak in.
// Resolves once the server either listens (then runs `whileListening` against its base
// URL and stops it by its own PID) or exits.
async function startServer(t, gradingRuns, whileListening) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-grading-runs-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    env: {PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', HOST: '127.0.0.1', WORKSPACE_DIR: directory, COACH_GRADING_RUNS: gradingRuns},
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const listening = new Promise(resolve => child.stdout.on('data', () => { if (output.includes('Interview Coach: http')) resolve('listening'); }));
  const timeout = new Promise(resolve => setTimeout(() => resolve('timeout'), 10000).unref());
  const outcome = await Promise.race([exited.then(code => ({code})), listening, timeout]);
  let result;
  try {
    if (outcome === 'listening' && whileListening) result = await whileListening(output.match(/Interview Coach: (http:\/\/\S+)/)[1]);
  } finally {
    if (outcome === 'listening' || outcome === 'timeout') { child.kill('SIGTERM'); await exited; }
  }
  return {outcome, output, result};
}

for (const value of ['2', '0', '4', '7', 'x']) {
  test(`the server refuses to start when COACH_GRADING_RUNS is ${value}`, async t => {
    const {outcome, output} = await startServer(t, value);
    assert.notEqual(outcome, 'listening', output);
    assert.notEqual(outcome, 'timeout', output);
    assert.notEqual(outcome.code, 0, output);
    assert.doesNotMatch(output, /Interview Coach: http/);
    assert.match(output, /COACH_GRADING_RUNS must be 1, 3 or 5/);
  });
}

for (const value of ['1', '3', '5']) {
  test(`the server starts when COACH_GRADING_RUNS is ${value}`, async t => {
    const {outcome, output} = await startServer(t, value);
    assert.equal(outcome, 'listening', output);
  });
}

test('the server started with COACH_GRADING_RUNS=3 rates record feedback three times', async t => {
  const {outcome, output, result} = await startServer(t, '3', async base => {
    const post = async (path, data) => {
      const response = await fetch(`${base}/api${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});
      const body = await response.json();
      assert.equal(response.status, 200, `${path}: ${JSON.stringify(body)}`);
      return body;
    };
    const snapshot = await post('/snapshots', {text: 'Build reliable Python APIs.\nExplain engineering trade-offs.'});
    const analysis = await post(`/snapshots/${snapshot.id}/analysis`, {});
    const record = await post('/records', {snapshotId: snapshot.id, questionId: analysis.questions.find(q => q.source !== 'common').id});
    await post(`/records/${record.id}/attempts`, {transcript: 'I would validate inputs and test the failure path first.'});
    const rated = await post(`/records/${record.id}/feedback`, {});
    const operations = await (await fetch(`${base}/api/operations`)).json();
    return {consensus: rated.attempts[0].consensus, operation: operations.find(o => o.kind === 'feedback')};
  });
  assert.equal(outcome, 'listening', output);
  assert.equal(result.consensus?.configuredRuns, 3);
  assert.equal(result.consensus.validRuns, 3);
  assert.deepEqual(result.consensus.dimensions.relevance, {levels: [2, 2, 2], spread: 0, lowConfidence: false});
  assert.deepEqual([result.operation.gradingRuns, result.operation.validRuns, result.operation.runsRejected], [3, 3, 0]);
});

test('rating runs default to one when COACH_GRADING_RUNS is unset or empty', () => {
  assert.equal(gradingRunCount({}), 1);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: ''}), 1);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: '3'}), 3);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: '5'}), 5);
  assert.throws(() => gradingRunCount({COACH_GRADING_RUNS: '3.0'}), /COACH_GRADING_RUNS must be 1, 3 or 5/);
  assert.throws(() => gradingRunCount({COACH_GRADING_RUNS: ' 3'}), /COACH_GRADING_RUNS must be 1, 3 or 5/);
});

// --- Feedback requests through the API ---------------------------------------------

const TRANSCRIPT = 'I designed the retry queue. I measured the latency before release. I tested the failure path with real traffic.';
const SENTENCES = ['I designed the retry queue.', 'I measured the latency before release.', 'I tested the failure path with real traffic.'];
const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
// Three valid rating runs whose quotes and reasons differ, so a test can tell which run
// each stored field came from. Levels per run, in run order:
//   relevance [1,2,3] -> median 2, first run at 2 is run 2 (index 1), spread 2
//   support   [3,3,1] -> median 3, first run at 3 is run 1 (index 0), spread 2
//   structure [2,4,3] -> median 3, first run at 3 is run 3 (index 2), spread 2
//   englishExpression [3,4,3] -> median 3, first run at 3 is run 1 (index 0), spread 1
const LEVELS = {relevance: [1, 2, 3], support: [3, 3, 1], structure: [2, 4, 3], englishExpression: [3, 4, 3]};
const scriptedRun = (run, transcript = TRANSCRIPT) => {
  const sentence = offset => SENTENCES[(run + offset) % 3];
  assert.ok(SENTENCES.every(text => transcript.includes(text)));
  return {
    ratings: Object.fromEntries(DIMENSIONS.map((d, i) => [d, {level: LEVELS[d][run], quote: sentence(i), reason: `Run ${run + 1} reason for ${d}.`, reasonZh: `第 ${run + 1} 次評分的${d}理由。`}])),
    strength: {text: `Run ${run + 1} strength.`, textZh: `第 ${run + 1} 次評分的優點。`, quote: sentence(0)},
    priorityImprovement: {text: `Run ${run + 1} priority.`, textZh: `第 ${run + 1} 次評分的優先改進。`, quote: sentence(1)}
  };
};
// A provider that returns the scripted runs in order and counts every feedback call.
function scriptedProvider() {
  const provider = new FakeLanguageModel();
  provider.feedbackCalls = 0;
  provider.feedback = async ({transcript}) => scriptedRun(provider.feedbackCalls++ % 3, transcript);
  return provider;
}
// A counting wrapper over the fake provider's own feedback.
function countingFake() {
  const provider = new FakeLanguageModel(), feedback = provider.feedback.bind(provider);
  provider.feedbackCalls = 0;
  provider.feedback = async args => { provider.feedbackCalls++; return feedback(args); };
  return provider;
}
async function keyed(base, path, data, id) {
  const response = await fetch(base + '/api' + path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Request-Id': id}, body: JSON.stringify(data)});
  return {status: response.status, data: await response.json()};
}
async function recordFeedback(api, base, transcript = TRANSCRIPT, requestId = 'record-feedback-1') {
  const {record} = await setup(api);
  assert.equal((await api(`/records/${record.id}/attempts`, {transcript})).status, 200);
  const response = await keyed(base, `/records/${record.id}/feedback`, {}, requestId);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return {record, response};
}

test('with the default of one rating run, record feedback has no consensus and matches the single fake rating', async t => {
  for (const options of [{}, {gradingRuns: 1}]) {
    const provider = countingFake();
    const {api, base} = await harness(t, provider, options);
    const {record, response} = await recordFeedback(api, base);
    const attempt = response.data.attempts[0];
    assert.equal(provider.feedbackCalls, 1);
    assert.deepEqual(Object.keys(attempt).sort(), ['feedback', 'id', 'inputMode', 'submittedAt', 'transcript']);
    assert.equal(Object.hasOwn(response.data, 'consensus'), false);
    assert.deepEqual(attempt.feedback, await new FakeLanguageModel().feedback({transcript: TRANSCRIPT, approvedEvidence: []}));
    assert.equal(Object.hasOwn((await api(`/records/${record.id}`)).data.attempts[0], 'consensus'), false);
    const operation = (await api('/operations')).data.find(o => o.kind === 'feedback');
    for (const key of ['gradingRuns', 'validRuns', 'runsRejected']) assert.equal(Object.hasOwn(operation, key), false, key);
  }
});

test('the application refuses a rating-run count other than 1, 3 or 5', async t => {
  for (const gradingRuns of [0, 2, 4, 7, '3']) await assert.rejects(harness(t, undefined, {gradingRuns}), /COACH_GRADING_RUNS must be 1, 3 or 5/);
});

test('with three rating runs at relevance 1, 2 and 3, relevance is stored at 2 with spread 2 and low confidence', async t => {
  const {api, base} = await harness(t, scriptedProvider(), {gradingRuns: 3});
  const {response} = await recordFeedback(api, base);
  const attempt = response.data.attempts[0];
  assert.equal(attempt.feedback.ratings.relevance.level, 2);
  assert.deepEqual(attempt.consensus.dimensions.relevance, {levels: [1, 2, 3], spread: 2, lowConfidence: true});
  assert.equal(attempt.consensus.configuredRuns, 3);
  assert.equal(attempt.consensus.validRuns, 3);
  assert.equal(typeof attempt.consensus.method, 'string');
  assert.deepEqual(Object.keys(attempt.consensus.dimensions).sort(), [...DIMENSIONS].sort());
});

test('each dimension stores its median level and the spread across runs', async t => {
  const {api, base} = await harness(t, scriptedProvider(), {gradingRuns: 3});
  const {response} = await recordFeedback(api, base);
  const {feedback, consensus} = response.data.attempts[0];
  const expected = {relevance: [2, 2, true], support: [3, 2, true], structure: [3, 2, true], englishExpression: [3, 1, false]};
  for (const [d, [level, spread, lowConfidence]] of Object.entries(expected)) {
    assert.equal(feedback.ratings[d].level, level, d);
    assert.deepEqual(consensus.dimensions[d], {levels: LEVELS[d], spread, lowConfidence}, d);
  }
});

test('one record feedback request with three rating runs makes exactly three rating calls, and its replay makes none', async t => {
  const provider = scriptedProvider();
  const {api, base} = await harness(t, provider, {gradingRuns: 3});
  const {record, response} = await recordFeedback(api, base);
  assert.equal(provider.feedbackCalls, 3);
  const replayed = await keyed(base, `/records/${record.id}/feedback`, {}, 'record-feedback-1');
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.data, response.data);
  assert.equal(provider.feedbackCalls, 3);
  assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200, 'a new request for rated feedback returns the saved report');
  assert.equal(provider.feedbackCalls, 3);
});

test('quote and both reasons come from the first run at the stored level; strength and priority from the first run', async t => {
  const {api, base} = await harness(t, scriptedProvider(), {gradingRuns: 3});
  const {response} = await recordFeedback(api, base);
  const {feedback} = response.data.attempts[0];
  const runs = [0, 1, 2].map(run => scriptedRun(run));
  const sourceRun = {relevance: 1, support: 0, structure: 2, englishExpression: 0};
  for (const [d, run] of Object.entries(sourceRun)) {
    assert.deepEqual(feedback.ratings[d], runs[run].ratings[d], d);
  }
  assert.notEqual(runs[0].ratings.relevance.quote, runs[1].ratings.relevance.quote, 'the runs quote different sentences');
  assert.deepEqual(feedback.strength, runs[0].strength);
  assert.deepEqual(feedback.priorityImprovement, runs[0].priorityImprovement);
  assert.deepEqual(Object.keys(feedback).sort(), ['priorityImprovement', 'ratings', 'strength']);
});

test('the saved record carries consensus beside feedback, and the operation keeps run counts without answer text', async t => {
  const {api, base} = await harness(t, scriptedProvider(), {gradingRuns: 3});
  const {record, response} = await recordFeedback(api, base);
  const saved = (await api(`/records/${record.id}`)).data.attempts[0];
  assert.deepEqual(saved.consensus, response.data.attempts[0].consensus);
  assert.deepEqual(saved.feedback, response.data.attempts[0].feedback);
  const operation = (await api('/operations')).data.find(o => o.kind === 'feedback');
  assert.equal(operation.state, 'succeeded');
  assert.equal(operation.gradingRuns, 3);
  assert.equal(operation.validRuns, 3);
  assert.equal(operation.runsRejected, 0);
  const text = JSON.stringify(operation);
  for (const fragment of [TRANSCRIPT, ...SENTENCES, 'Run 1', 'Run 2', 'Run 3', '評分']) assert.equal(text.includes(fragment), false, fragment);
});

test('with the fake provider and three rating runs, every dimension agrees with spread 0 and full confidence', async t => {
  const provider = countingFake();
  const {api, base} = await harness(t, provider, {gradingRuns: 3});
  const {response} = await recordFeedback(api, base);
  const {feedback, consensus} = response.data.attempts[0];
  assert.equal(provider.feedbackCalls, 3);
  for (const d of DIMENSIONS) assert.deepEqual(consensus.dimensions[d], {levels: [2, 2, 2], spread: 0, lowConfidence: false}, d);
  assert.deepEqual(feedback, await new FakeLanguageModel().feedback({transcript: TRANSCRIPT, approvedEvidence: []}));
});

async function followUpFeedback(api, base) {
  const {record} = await recordFeedback(api, base);
  const node = (await api(`/records/${record.id}/follow-ups`, {})).data;
  assert.equal((await api(`/records/${record.id}/follow-ups/${node.id}/attempt`, {transcript: TRANSCRIPT})).status, 200);
  const response = await keyed(base, `/records/${record.id}/follow-ups/${node.id}/feedback`, {}, 'follow-up-feedback-1');
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return {record, node, response};
}
async function sessionEntryFeedback(api, base) {
  const {snapshot} = await setup(api);
  const session = (await api('/mock-sessions', {snapshotId: snapshot.id})).data;
  const [first, ...rest] = session.entries;
  assert.equal((await api(`/mock-sessions/${session.id}/answer`, {entryId: first.id, transcript: TRANSCRIPT})).status, 200);
  for (const entry of rest) assert.equal((await api(`/mock-sessions/${session.id}/skip`, {entryId: entry.id})).status, 200);
  assert.equal((await api(`/mock-sessions/${session.id}/summary`, {})).status, 200);
  const response = await keyed(base, `/mock-sessions/${session.id}/entries/${first.id}/feedback`, {}, 'session-feedback-1');
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return {session, entry: first, response};
}

test('with three rating runs, follow-up feedback makes three rating calls and stores consensus beside its feedback', async t => {
  const provider = scriptedProvider();
  const {api, base} = await harness(t, provider, {gradingRuns: 3});
  const {record, node, response} = await followUpFeedback(api, base);
  assert.equal(provider.feedbackCalls, 6, 'three for the primary answer, three for the follow-up');
  assert.equal(response.data.attempt.feedback.ratings.relevance.level, 2);
  assert.deepEqual(response.data.attempt.consensus.dimensions.relevance, {levels: [1, 2, 3], spread: 2, lowConfidence: true});
  assert.equal(response.data.attempt.consensus.configuredRuns, 3);
  const saved = (await api(`/records/${record.id}`)).data.followUps.find(value => value.id === node.id).attempt;
  assert.deepEqual(saved.consensus, response.data.attempt.consensus);
  assert.deepEqual(saved.feedback, response.data.attempt.feedback);
  const operation = (await api('/operations')).data.find(o => o.kind === 'follow-up-feedback');
  assert.deepEqual([operation.gradingRuns, operation.validRuns, operation.runsRejected], [3, 3, 0]);
  await keyed(base, `/records/${record.id}/follow-ups/${node.id}/feedback`, {}, 'follow-up-feedback-1');
  assert.equal(provider.feedbackCalls, 6, 'the replay makes no further call');
});

test('with three rating runs, mock-session entry feedback makes three rating calls and stores consensus beside its feedback', async t => {
  const provider = scriptedProvider();
  const {api, base} = await harness(t, provider, {gradingRuns: 3});
  const {session, entry, response} = await sessionEntryFeedback(api, base);
  assert.equal(provider.feedbackCalls, 3);
  assert.equal(response.data.feedback.ratings.relevance.level, 2);
  assert.deepEqual(response.data.consensus.dimensions.relevance, {levels: [1, 2, 3], spread: 2, lowConfidence: true});
  assert.equal(response.data.consensus.configuredRuns, 3);
  const saved = (await api(`/mock-sessions/${session.id}`)).data.entries.find(value => value.id === entry.id);
  assert.deepEqual(saved.consensus, response.data.consensus);
  assert.deepEqual(saved.feedback, response.data.feedback);
  const operation = (await api('/operations')).data.find(o => o.kind === 'session-feedback');
  assert.deepEqual([operation.gradingRuns, operation.validRuns, operation.runsRejected], [3, 3, 0]);
  await keyed(base, `/mock-sessions/${session.id}/entries/${entry.id}/feedback`, {}, 'session-feedback-1');
  assert.equal(provider.feedbackCalls, 3, 'the replay makes no further call');
});

test('with the default of one rating run, follow-up and session feedback have no consensus', async t => {
  const provider = countingFake();
  const {api, base} = await harness(t, provider);
  const followUp = await followUpFeedback(api, base);
  assert.equal(Object.hasOwn(followUp.response.data.attempt, 'consensus'), false);
  assert.equal(provider.feedbackCalls, 2);
  const session = await sessionEntryFeedback(api, base);
  assert.equal(Object.hasOwn(session.response.data, 'consensus'), false);
  assert.equal(provider.feedbackCalls, 3);
});

// --- The feedback budget (issue 0044) ------------------------------------------------

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// The fake provider's own valid rating, returned after `ms` milliseconds.
function slowFake(ms) {
  const provider = new FakeLanguageModel(), feedback = provider.feedback.bind(provider);
  provider.feedbackCalls = 0;
  provider.feedback = async args => { provider.feedbackCalls++; await delay(ms); return feedback(args); };
  return provider;
}

test('with a single-call budget of 100 ms and three rating runs of 60 ms each, feedback succeeds within its 300 ms budget', async t => {
  const provider = slowFake(60);
  const {api, base} = await harness(t, provider, {operationTimeoutMs: 100, gradingRuns: 3});
  const started = Date.now();
  const {response} = await recordFeedback(api, base);
  assert.ok(Date.now() - started > 100, 'the request ran past the single-call budget');
  assert.equal(provider.feedbackCalls, 3);
  assert.equal(response.data.attempts[0].consensus.validRuns, 3);
  assert.equal((await api('/operations')).data.find(o => o.kind === 'feedback').state, 'succeeded');
});

test('with three rating runs, a provider slower than the feedback budget times out and saves no feedback', async t => {
  // Single-call budget 50 ms, so the feedback budget is 150 ms; the second run ends at 200 ms.
  const provider = slowFake(100);
  const {api, base} = await harness(t, provider, {operationTimeoutMs: 50, gradingRuns: 3});
  const {record} = await setup(api);
  assert.equal((await api(`/records/${record.id}/attempts`, {transcript: TRANSCRIPT})).status, 200);
  const response = await keyed(base, `/records/${record.id}/feedback`, {}, 'slow-feedback-1');
  assert.equal(response.status, 504);
  assert.equal(response.data.error, 'Provider operation timed out; retry your original action.');
  assert.equal(response.data.retryable, true);
  await delay(250);
  const operation = (await api('/operations')).data.find(o => o.kind === 'feedback');
  assert.equal(operation.state, 'failed');
  assert.equal(operation.errorCode, 'TIMEOUT');
  assert.equal(operation.retryable, true);
  const attempt = (await api(`/records/${record.id}`)).data.attempts[0];
  assert.equal(attempt.feedback, null);
  assert.equal(Object.hasOwn(attempt, 'consensus'), false);
  assert.ok(provider.feedbackCalls <= 2, `no rating call after the budget expired (made ${provider.feedbackCalls})`);
});

test('the feedback budget is the single-call budget times the rating runs, capped at runs times 300000 ms', async t => {
  assert.equal(maxFeedbackTimeoutMs(1), 300000);
  assert.equal(maxFeedbackTimeoutMs(3), 900000);
  assert.equal(maxFeedbackTimeoutMs(5), 1500000);
  const five = operationKindBudgets({operationTimeoutMs: 300000, generationTimeoutMs: 600000, gradingRuns: 5});
  for (const kind of ['feedback', 'follow-up-feedback', 'session-feedback']) assert.equal(five[kind], 1500000, kind);
  assert.equal(five.analysis, 600000);
  assert.equal(five.questions, 600000);
  const codex = operationKindBudgets({operationTimeoutMs: 180000, generationTimeoutMs: 360000, gradingRuns: 3});
  for (const kind of ['feedback', 'follow-up-feedback', 'session-feedback']) assert.equal(codex[kind], 540000, kind);
  const one = operationKindBudgets({operationTimeoutMs: 30000, generationTimeoutMs: 60000, gradingRuns: 1});
  for (const kind of ['feedback', 'follow-up-feedback', 'session-feedback']) assert.equal(one[kind], 30000, kind);
  for (const kind of ['coaching', 'corrections', 'follow-up', 'session-summary', 'transcription']) assert.equal(Object.hasOwn(five, kind), false, `${kind} keeps the single-call budget`);
});

test('with five rating runs the application accepts a 300000 ms single-call budget and still refuses 300001 ms', async t => {
  const {api} = await harness(t, undefined, {operationTimeoutMs: 300000, gradingRuns: 5});
  assert.equal((await api('/providers')).status, 200);
  await assert.rejects(harness(t, undefined, {operationTimeoutMs: 300001, gradingRuns: 5}), /Operation timeout must be between 10 and 300000 milliseconds/);
});
