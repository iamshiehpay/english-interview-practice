import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {harness, setup} from './helpers.js';

const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
const FIRST = 'I would build a Python API.';
const SECOND = 'I would validate requests and test failures because reliability matters.';
const STABLE = [2, 2, 2];
const DISAGREEING = [1, 2, 3]; // spread 2: low-confidence

// A provider that rates each Answer Attempt with three scripted rating runs. `plan`
// lists, per attempt in submission order, each dimension's levels across its runs; a
// dimension left out is rated 3 in every run. Quotes are the whole transcript, so every
// run passes validation.
function scriptedProvider(plan) {
  const provider = new FakeLanguageModel();
  let call = 0;
  provider.feedback = async ({transcript}) => {
    const attempt = Math.floor(call / 3), run = call++ % 3;
    const level = d => (plan[attempt]?.[d] || [3, 3, 3])[run];
    return {
      ratings: Object.fromEntries(DIMENSIONS.map(d => [d, {level: level(d), quote: transcript, reason: `Run ${run + 1} reason for ${d}.`, reasonZh: `第 ${run + 1} 次評分的理由。`}])),
      strength: {text: 'A clear opening.', textZh: '開頭清楚。', quote: transcript},
      priorityImprovement: {text: 'Add one example.', textZh: '補一個例子。', quote: transcript}
    };
  };
  return provider;
}
async function answerTwice(api) {
  const {record} = await setup(api);
  for (const transcript of [FIRST, SECOND]) {
    assert.equal((await api(`/records/${record.id}/attempts`, {transcript})).status, 200);
    const rated = await api(`/records/${record.id}/feedback`, {});
    assert.equal(rated.status, 200, JSON.stringify(rated.data));
  }
  return record.id;
}

test('a change whose second attempt is low-confidence is not comparable; a stable dimension is comparable', async t => {
  const {api} = await harness(t, scriptedProvider([{relevance: STABLE, support: STABLE}, {relevance: DISAGREEING, support: STABLE}]), {gradingRuns: 3});
  const id = await answerTwice(api);
  const comparison = await api(`/records/${id}/comparison`);
  assert.equal(comparison.status, 200);
  assert.equal(comparison.data.changes.relevance.comparable, false);
  assert.equal(comparison.data.changes.support.comparable, true);
  assert.equal(comparison.data.changes.structure.comparable, true);
  assert.equal(comparison.data.changes.englishExpression.comparable, true);
});

test('a change whose first attempt is low-confidence is not comparable either', async t => {
  const {api} = await harness(t, scriptedProvider([{relevance: DISAGREEING}, {relevance: STABLE}]), {gradingRuns: 3});
  const id = await answerTwice(api);
  const {changes} = (await api(`/records/${id}/comparison`)).data;
  assert.equal(changes.relevance.comparable, false);
  assert.equal(changes.support.comparable, true);
});

test('a comparison keeps its before and after ratings beside the comparable flag', async t => {
  const {api} = await harness(t, scriptedProvider([{}, {relevance: DISAGREEING}]), {gradingRuns: 3});
  const id = await answerTwice(api);
  const {attempts} = (await api(`/records/${id}`)).data;
  const {changes} = (await api(`/records/${id}/comparison`)).data;
  for (const d of DIMENSIONS) {
    assert.deepEqual(Object.keys(changes[d]).sort(), ['after', 'before', 'comparable'], d);
    assert.deepEqual(changes[d].before, attempts[0].feedback.ratings[d], d);
    assert.deepEqual(changes[d].after, attempts[1].feedback.ratings[d], d);
  }
});

test('when only one attempt has a consensus, the flag still follows that attempt', async t => {
  // The first attempt is rated with three runs, then the workspace is reopened with
  // one run, so the second attempt is stored without a consensus.
  const directory = await mkdtemp(join(tmpdir(), 'coach-comparison-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const open = async (languageModel, gradingRuns) => {
    const {server} = await createApplication({directory, languageModel, gradingRuns});
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const api = async (path, data) => { const res = await fetch(base + path, {method: data === undefined ? 'GET' : 'POST', headers: {'Content-Type': 'application/json'}, body: data === undefined ? undefined : JSON.stringify(data)}); return {status: res.status, data: await res.json()}; };
    return {api, close: () => new Promise(r => server.close(r))};
  };
  const first = await open(scriptedProvider([{relevance: DISAGREEING}]), 3);
  const {record} = await setup(first.api);
  assert.equal((await first.api(`/records/${record.id}/attempts`, {transcript: FIRST})).status, 200);
  assert.equal((await first.api(`/records/${record.id}/feedback`, {})).status, 200);
  await first.close();
  const second = await open(new FakeLanguageModel(), 1);
  t.after(second.close);
  assert.equal((await second.api(`/records/${record.id}/attempts`, {transcript: SECOND})).status, 200);
  const rated = await second.api(`/records/${record.id}/feedback`, {});
  assert.equal(rated.status, 200);
  assert.equal(Object.hasOwn(rated.data.attempts[1], 'consensus'), false);
  const {changes} = (await second.api(`/records/${record.id}/comparison`)).data;
  assert.equal(changes.relevance.comparable, false);
  assert.equal(changes.support.comparable, true);
});

test('a comparison of attempts without a consensus is returned exactly as before', async t => {
  const {api} = await harness(t);
  const id = await answerTwice(api);
  const {attempts} = (await api(`/records/${id}`)).data;
  assert.ok(attempts.every(attempt => !Object.hasOwn(attempt, 'consensus')));
  const comparison = await api(`/records/${id}/comparison`);
  assert.equal(comparison.status, 200);
  assert.deepEqual(comparison.data, {
    attemptIds: attempts.map(attempt => attempt.id),
    changes: Object.fromEntries(DIMENSIONS.map(d => [d, {before: attempts[0].feedback.ratings[d], after: attempts[1].feedback.ratings[d]}])),
    remainingPriority: attempts[1].feedback.priorityImprovement,
    attempts
  });
});

test('reading a record and its comparison leaves attempts, feedback and consensus unchanged', async t => {
  const {api} = await harness(t, scriptedProvider([{support: DISAGREEING}, {relevance: DISAGREEING}]), {gradingRuns: 3});
  const id = await answerTwice(api);
  const before = (await api(`/records/${id}`)).data;
  assert.ok(before.attempts.every(attempt => attempt.consensus));
  const firstRead = (await api(`/records/${id}/comparison`)).data;
  const secondRead = (await api(`/records/${id}/comparison`)).data;
  const after = (await api(`/records/${id}`)).data;
  assert.deepEqual(after, before);
  assert.deepEqual(firstRead, secondRead);
  assert.deepEqual(firstRead.attempts, before.attempts);
});
