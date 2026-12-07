import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../src/server.js';
import {DemonstrationRatingModel} from '../src/demonstration-rating.js';
import {focusSimilarity} from '../src/focus-merging.js';

// These tests read the committed public-demo seed that `npm run demo:seed` writes.
const seedFile = join(dirname(dirname(fileURLToPath(import.meta.url))), 'demo', 'seed', 'workspace.json');
const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
// The one record the seed held before the demonstration records were added.
const ORIGINAL_TRANSCRIPT = 'I would begin by defining the reliability target, add an integration test for the riskiest request path, and deploy a small revision. I would compare errors and latency before expanding traffic.';
const words = text => text.trim().split(/\s+/).filter(Boolean).length;
const levels = record => DIMENSIONS.map(d => record.attempts[0].feedback.ratings[d].level);

async function seed() {
  const raw = await readFile(seedFile, 'utf8');
  const data = JSON.parse(raw);
  const records = Object.values(data.records);
  const original = records.filter(record => record.attempts[0]?.transcript === ORIGINAL_TRANSCRIPT);
  // Creation order is the order the seed script answered them.
  const added = records.filter(record => !original.includes(record)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return {raw, data, records, original, added};
}

test('the demo seed holds the original record plus five completed role-fit records', async () => {
  const {records, original, added} = await seed();
  assert.equal(original.length, 1);
  assert.equal(records.length, 1 + 5);
  assert.equal(added.length, 5);
  for (const record of added) {
    assert.equal(record.question.category, 'role-fit');
    assert.equal(record.status, 'completed');
    assert.equal(record.attempts.length, 1);
  }
});

test('the five added answers grow longer and are rated 2, 3, 3, 4 and 4 by word band', async () => {
  const {added} = await seed();
  const counts = added.map(record => words(record.attempts[0].transcript));
  for (let i = 1; i < counts.length; i += 1) assert.ok(counts[i] > counts[i - 1], `word counts ${counts.join(', ')} must strictly increase`);
  assert.deepEqual(added.map(record => record.attempts[0].feedback.ratings.relevance.level), [2, 3, 3, 4, 4]);
  for (const record of added) {
    const expected = await new DemonstrationRatingModel().feedback({question: record.question, transcript: record.attempts[0].transcript});
    assert.deepEqual(levels(record), DIMENSIONS.map(d => expected.ratings[d].level));
  }
});

test('only the shortest added answer, under 15 words, is rated 2 everywhere, and it was completed eight days before the seed was written', async () => {
  const {added, records} = await seed();
  const weak = added.filter(record => levels(record).every(level => level === 2));
  assert.equal(weak.length, 1);
  const shortest = [...added].sort((a, b) => words(a.attempts[0].transcript) - words(b.attempts[0].transcript))[0];
  assert.equal(weak[0], shortest);
  assert.ok(words(shortest.attempts[0].transcript) < 15);
  // Every other record was stamped "now" seconds before the file was written.
  const writtenAt = Math.max(...records.filter(record => record !== shortest).map(record => Date.parse(record.completedAt)));
  const age = writtenAt - Date.parse(shortest.completedAt);
  assert.ok(Math.abs(age - 8 * DAY) <= HOUR, `completed ${(age / DAY).toFixed(3)} days before the write`);
});

test('no seed answer is submitted after its record was completed', async () => {
  const {records} = await seed();
  for (const record of records) {
    assert.ok(Date.parse(record.createdAt) <= Date.parse(record.attempts[0].submittedAt));
    for (const attempt of record.attempts) assert.ok(Date.parse(attempt.submittedAt) <= Date.parse(record.completedAt));
  }
});

// The paraphrase pair the demo's merge suggestion names. Normalised with punctuation and
// spaces removed they read 先說結論再補充理由 and 先講結論再補充理由, eight bigrams each:
// {先說,說結,結論,論再,再補,補充,充理,理由} and {先講,講結,結論,論再,再補,補充,充理,理由}.
// Shared: 結論,論再,再補,補充,充理,理由 = 6; union 8 + 8 - 6 = 10; similarity 6/10 = 0.6.
const PAIR = ['先說結論，再補充理由', '先講結論，再補充理由'];

test('two added Focus Points are paraphrases kept exactly as written, so later merging has something to merge', async () => {
  const {added} = await seed();
  const focusPoints = added.map(record => record.focusPoint);
  assert.equal(new Set(focusPoints).size, 5);
  assert.ok(focusPoints.includes(PAIR[0]));
  assert.ok(focusPoints.includes(PAIR[1]));
});

test('the paraphrase pair scores 0.6 and every other pair of seed Focus Points in a shared category stays below 0.5', async () => {
  const {records} = await seed();
  assert.equal(focusSimilarity(PAIR[0], PAIR[1]), 0.6);
  const points = records.map(record => ({text: record.focusPoint, category: record.question.category}));
  let others = 0;
  for (let i = 0; i < points.length; i += 1) for (let j = i + 1; j < points.length; j += 1) {
    const [a, b] = [points[i], points[j]];
    if (a.category !== b.category) continue;
    if (PAIR.includes(a.text) && PAIR.includes(b.text)) continue;
    others += 1;
    assert.ok(focusSimilarity(a.text, b.text) < 0.5, `${a.text} / ${b.text} scores ${focusSimilarity(a.text, b.text)}`);
  }
  // Six role-fit Focus Points give 15 pairs; all but the paraphrase pair are checked.
  assert.equal(others, 14);
});

test('the demo seed holds no stored Focus Point merge and no stored merge proposal', async () => {
  const {data} = await seed();
  assert.equal(Object.hasOwn(data, 'focusMerges'), false);
  assert.equal(Object.hasOwn(data, 'focusMergeProposal'), false);
});

// The seed served as the public demo serves it: demonstration providers, demo deployment mode.
async function demoApp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-seed-merge-'));
  await copyFile(seedFile, join(directory, 'workspace.json'));
  const {server} = await createApplication({directory, languageModel: new DemonstrationRatingModel(), deployment: {mode: 'demo', temporary: true, expiresAfterSeconds: 3600}});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, {recursive: true, force: true}); });
  const url = `http://127.0.0.1:${server.address().port}/api`;
  return async (path, body) => {
    const response = await fetch(url + path, {method: body === undefined ? 'GET' : 'POST', headers: {'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
    const text = await response.text();
    return {status: response.status, text, data: JSON.parse(text)};
  };
}

test('before any merge the demo lists the two paraphrased Focus Points as separate items', async t => {
  const api = await demoApp(t);
  const items = (await api('/progress')).data;
  assert.equal(items.length, 6);
  assert.equal(items.filter(item => item.members).length, 0);
  const pair = PAIR.map(text => items.filter(item => item.focusPoint === text));
  assert.deepEqual(pair.map(found => found.length), [1, 1]);
  assert.notEqual(pair[0][0].id, pair[1][0].id);
});

test('the demo seed gives exactly one fallback merge suggestion, the paraphrase pair, on every run', async t => {
  const api = await demoApp(t);
  const items = (await api('/progress')).data;
  const pairIds = PAIR.map(text => items.find(item => item.focusPoint === text).id).sort();
  for (const run of [1, 2]) {
    const response = await api('/focus-merges/suggest', {});
    assert.equal(response.status, 200, `run ${run}`);
    assert.equal(response.data.source, 'fallback');
    assert.equal(response.data.suggestions.length, 1, `run ${run}`);
    assert.deepEqual([...response.data.suggestions[0].ids].sort(), pairIds, `run ${run}`);
  }
});

test('accepting the demo suggestion gives one recurring cluster of the two, and unmerge restores /api/progress exactly', async t => {
  const api = await demoApp(t);
  const before = await api('/progress');
  const pairIds = PAIR.map(text => before.data.find(item => item.focusPoint === text).id).sort();
  const [suggestion] = (await api('/focus-merges/suggest', {})).data.suggestions;
  const accepted = await api('/focus-merges/decide', {action: 'accept', suggestionId: suggestion.suggestionId});
  assert.equal(accepted.status, 200);
  const after = (await api('/progress')).data;
  const clusters = after.filter(item => item.members);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].recurring, true);
  assert.deepEqual(clusters[0].members.map(member => member.id).sort(), pairIds);
  assert.equal(after.length, 5);
  assert.equal((await api('/focus-merges/decide', {action: 'unmerge', clusterId: clusters[0].id})).status, 200);
  assert.equal((await api('/progress')).text, before.text);
});

test('the demo seed skill model shows role-fit at 6 attempts, estimate 3.4 from 2.83, change 0.57, trend up, and nothing else', async t => {
  const api = await demoApp(t);
  const {records, original, added} = await seed();
  const view = (await api('/skill-model')).data;
  const shown = view.cells.filter(cell => cell.estimate !== null);
  assert.deepEqual(shown.map(cell => cell.dimension), DIMENSIONS);
  // Series order is answer order: the weak answer moved eight days back, the original
  // record, then the other four added answers.
  const order = [added[0], original[0], ...added.slice(1)].map(record => record.id);
  assert.equal(order.length, records.length);
  for (const cell of shown) {
    assert.equal(cell.category, 'role-fit');
    assert.equal(cell.attemptCount, 6);
    assert.equal(cell.estimate, 3.4);
    assert.equal(cell.previousEstimate, 2.83);
    assert.equal(cell.change, 0.57);
    assert.equal(cell.trend, 'up');
    assert.deepEqual(cell.series.map(point => point.level), [2, 3, 3, 3, 4, 4]);
    assert.deepEqual(cell.series.map(point => point.recordId), order);
  }
});

test('the demo seed loaded into an app gives the skill model a non-null estimate and trend', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-seed-test-'));
  await copyFile(seedFile, join(directory, 'workspace.json'));
  const {server} = await createApplication({directory, languageModel: new DemonstrationRatingModel()});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, {recursive: true, force: true}); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/skill-model`);
  assert.equal(response.status, 200);
  const view = await response.json();
  const shown = view.cells.filter(cell => cell.estimate !== null && cell.trend !== null);
  assert.ok(shown.length >= 1);
  assert.ok(shown.every(cell => cell.category === 'role-fit'));
});

test('the demo seed holds no link or e-mail address', async () => {
  const {raw} = await seed();
  assert.equal(raw.split('\n').filter(line => /https?:\/\/|@/i.test(line)).length, 0);
});
