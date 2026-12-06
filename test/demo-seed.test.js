import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../src/server.js';
import {DemonstrationRatingModel} from '../src/demonstration-rating.js';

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

test('two added Focus Points are paraphrases kept exactly as written, so later merging has something to merge', async () => {
  const {added} = await seed();
  const focusPoints = added.map(record => record.focusPoint);
  assert.equal(new Set(focusPoints).size, 5);
  assert.ok(focusPoints.includes('先說結論，再補充理由'));
  assert.ok(focusPoints.includes('回答時先講重點，接著才說明原因'));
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
