import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {harness, setup} from './helpers.js';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {SKILL_TUNING, isWeak, ratedAttempts, categoryAttempts, skillModelView} from '../src/skill-model.js';

const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
const CATEGORIES = ['role-fit', 'experience-depth', 'behavioral', 'technical-communication'];
const ratings = levels => Object.fromEntries(DIMENSIONS.map((d, i) => [d, {level: Array.isArray(levels) ? levels[i] : levels, quote: 'q', reason: 'r'}]));
// One completed Practice Record holding one rated attempt. `day` orders attempts: a larger day is newer.
const record = (id, {category = 'role-fit', levels = 3, day = 1, independence, extra = {}} = {}) => ({
  id, status: 'completed', completedAt: `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`,
  question: {id: `q-${id}`, text: 'Question', category}, focusPoint: 'Focus',
  attempts: [{id: `a-${id}`, transcript: 'Answer', inputMode: 'text', submittedAt: `2026-10-${String(day).padStart(2, '0')}T10:00:00.000Z`, feedback: {ratings: ratings(levels)}, ...(independence === undefined ? {} : {independence})}],
  ...extra
});
// Records listed newest first: the first gets the latest day.
const workspace = (...specs) => ({version: 1, snapshots: {}, analyses: {}, records: Object.fromEntries(specs.map((spec, i) => [`r${i}`, record(`r${i}`, {day: 28 - i, ...spec})]))});
const cell = (view, category, dimension) => view.cells.find(c => c.category === category && c.dimension === dimension);
const values = c => ({estimate: c.estimate, previousEstimate: c.previousEstimate, change: c.change, trend: c.trend});

test('SKILL_TUNING holds the tunables exactly as the spec writes them', () => {
  assert.deepEqual(SKILL_TUNING, {recencyDecay: 0.8, promptedWeight: 0.5, lowConfidenceWeight: 0.5, minEvidence: 2, changeWindow: 2, changeThreshold: 0.5, seriesLimit: 12});
});

// A three-run consensus as src/grading.js stores it on an attempt; the named dimensions are low-confidence.
const consensus = (...lowDimensions) => ({configuredRuns: 3, validRuns: 3, method: 'median', dimensions: Object.fromEntries(DIMENSIONS.map(d => [d, lowDimensions.includes(d) ? {levels: [1, 3, 4], spread: 3, lowConfidence: true} : {levels: [3, 3, 3], spread: 0, lowConfidence: false}]))});

test('a low-confidence rating weighs half in its own dimension and full in the others', () => {
  const data = workspace({levels: 4}, {levels: 2});
  data.records.r0.attempts[0].consensus = consensus('relevance');
  const view = skillModelView(data);
  // relevance: weights 1*.5 = .5 and .8: (.5*4 + .8*2) / 1.3 = 2.7692
  assert.equal(cell(view, 'role-fit', 'relevance').estimate, 2.77);
  // other dimensions: weights 1 and .8: (4 + 1.6) / 1.8 = 3.1111
  for (const dimension of ['support', 'structure', 'englishExpression']) assert.equal(cell(view, 'role-fit', dimension).estimate, 3.11);
});

test('a low-confidence rating among the older ones keeps its half weight in the previous estimate', () => {
  const data = workspace({levels: 4}, {levels: 4}, {levels: 1}, {levels: 4});
  data.records.r2.attempts[0].consensus = consensus('relevance');
  const view = skillModelView(data);
  // relevance weights 1, .8, .64*.5 = .32, .512: estimate (4 + 3.2 + .32 + 2.048) / 2.632 = 3.6353;
  // previous (.32 + 2.048) / .832 = 2.8462; change .7891
  assert.deepEqual(values(cell(view, 'role-fit', 'relevance')), {estimate: 3.64, previousEstimate: 2.85, change: 0.79, trend: 'up'});
  // support at full weight: (4 + 3.2 + .64 + 2.048) / 2.952 = 3.3496; previous 2.688 / 1.152 = 2.3333; change 1.0163
  assert.deepEqual(values(cell(view, 'role-fit', 'support')), {estimate: 3.35, previousEstimate: 2.33, change: 1.02, trend: 'up'});
});

test('a consensus that marks no dimension low-confidence leaves every weight whole', () => {
  const plain = skillModelView(workspace({levels: 4}, {levels: 2}));
  const data = workspace({levels: 4}, {levels: 2});
  data.records.r0.attempts[0].consensus = consensus();
  data.records.r1.attempts[0].consensus = {configuredRuns: 3, validRuns: 2, method: 'median', dimensions: {relevance: {levels: [2, 2], spread: 0}}};
  assert.deepEqual(skillModelView(data).cells.map(values), plain.cells.map(values));
});

test('each cell counts the counted attempts that were low-confidence in its own dimension', () => {
  const data = workspace({levels: 3}, {levels: 3}, {levels: 3}, {category: 'behavioral', levels: 3});
  data.records.r0.attempts[0].consensus = consensus('relevance', 'support');
  data.records.r1.attempts[0].consensus = consensus('relevance');
  // r2's revision is low-confidence in structure, but a revision is never counted.
  data.records.r2.attempts.push({id: 'a-r2-revision', transcript: 'Revised', inputMode: 'text', submittedAt: '2026-10-26T11:00:00.000Z', feedback: {ratings: ratings(3)}, consensus: consensus('structure')});
  const counts = Object.fromEntries(skillModelView(data).cells.filter(c => c.attemptCount > 0).map(c => [`${c.category}/${c.dimension}`, c.lowConfidenceCount]));
  assert.deepEqual(counts, {
    'role-fit/relevance': 2, 'role-fit/support': 1, 'role-fit/structure': 0, 'role-fit/englishExpression': 0,
    'behavioral/relevance': 0, 'behavioral/support': 0, 'behavioral/structure': 0, 'behavioral/englishExpression': 0
  });
});

test('records without a consensus give a low-confidence count of 0 in every cell', () => {
  const view = skillModelView(workspace({levels: 4}, {levels: 2, independence: 'prompted'}, {category: 'behavioral', levels: 3}));
  assert.ok(view.cells.every(c => c.lowConfidenceCount === 0));
});

test('an attempt both prompted and low-confidence weighs 0.8^k × 0.5 × 0.5 in that dimension', () => {
  const data = workspace({levels: 4}, {levels: 1, independence: 'prompted'}, {levels: 4});
  data.records.r1.attempts[0].consensus = consensus('relevance');
  const view = skillModelView(data);
  // relevance weights 1, .8*.5*.5 = .2, .64: (4 + .2 + 2.56) / 1.84 = 3.6739
  assert.equal(cell(view, 'role-fit', 'relevance').estimate, 3.67);
  // support, prompted only: weights 1, .4, .64: (4 + .4 + 2.56) / 2.04 = 3.4118
  assert.equal(cell(view, 'role-fit', 'support').estimate, 3.41);
});

test('a weak attempt has any level of 1, or two or more levels of 2 or lower', () => {
  assert.equal(isWeak([1, 4, 4, 4]), true);
  assert.equal(isWeak([2, 2, 3, 3]), true);
  assert.equal(isWeak([2, 3, 3, 3]), false);
  assert.equal(isWeak([3, 3, 3, 3]), false);
});

test('one rated attempt counts but leaves every value null', () => {
  const view = skillModelView(workspace({levels: 3}));
  for (const dimension of DIMENSIONS) {
    const c = cell(view, 'role-fit', dimension);
    assert.equal(c.attemptCount, 1);
    assert.deepEqual(values(c), {estimate: null, previousEstimate: null, change: null, trend: null});
  }
});

test('two rated attempts give a recency-weighted estimate but no previous estimate, change or trend', () => {
  // Newest first 4, 2: (1*4 + 0.8*2) / (1 + 0.8) = 3.111 -> 3.11
  const view = skillModelView(workspace({levels: 4}, {levels: 2}));
  assert.deepEqual(values(cell(view, 'role-fit', 'relevance')), {estimate: 3.11, previousEstimate: null, change: null, trend: null});
  assert.equal(cell(view, 'role-fit', 'relevance').attemptCount, 2);
});

test('worked fixture: levels 4, 4, 2, 2 newest first give estimate 3.22, previous 2.00 and trend up', () => {
  const view = skillModelView(workspace({levels: 4}, {levels: 4}, {levels: 2}, {levels: 2}));
  for (const dimension of DIMENSIONS) {
    // (4 + 3.2 + 1.28 + 1.024) / 2.952 = 3.2195; previous (1.28 + 1.024) / 1.152 = 2; change 1.2195
    assert.deepEqual(values(cell(view, 'role-fit', dimension)), {estimate: 3.22, previousEstimate: 2, change: 1.22, trend: 'up'});
  }
});

test('six rated attempts weigh a prompted attempt at half and the trend uses the unrounded change', () => {
  const levels = [2, 2, 3, 3, 3, 4];
  const independent = skillModelView(workspace(...levels.map(l => ({levels: l}))));
  // Weights 1, .8, .64, .512, .4096, .32768: estimate 2.6009, previous 3.1734, change -0.5725
  assert.deepEqual(values(cell(independent, 'role-fit', 'support')), {estimate: 2.6, previousEstimate: 3.17, change: -0.57, trend: 'down'});
  const prompted = skillModelView(workspace(...levels.map((l, k) => ({levels: l, independence: k === 1 ? 'prompted' : undefined}))));
  // Rank 1 prompted weighs .4: estimate 2.6740, previous 3.1734, change -0.4994, so flat
  const c = cell(prompted, 'role-fit', 'support');
  assert.deepEqual(values(c), {estimate: 2.67, previousEstimate: 3.17, change: -0.5, trend: 'flat'});
  assert.equal(c.attemptCount, 6);
  assert.equal(c.promptedCount, 1);
});

test('a prompted attempt among the older ones keeps its half weight in the previous estimate', () => {
  const levels = [3, 3, 1, 2, 4, 4];
  const view = skillModelView(workspace(...levels.map((l, k) => ({levels: l, independence: k === 3 ? 'prompted' : undefined}))));
  // Weights 1, .8, .64, .256, .4096, .32768: estimate 2.7674; previous over ranks 2-5: 2.5110; change 0.2564
  assert.deepEqual(values(cell(view, 'role-fit', 'structure')), {estimate: 2.77, previousEstimate: 2.51, change: 0.26, trend: 'flat'});
});

test('regression: a workspace of one-attempt records with no consensus keeps its estimates, previous estimates, changes and trends', () => {
  // Fixed fixture, newest first. Role-fit weights: rank 0 1, rank 1 prompted .8*.5 = .4, rank 2 .64, rank 3 .512;
  // sum 2.552, previous over ranks 2-3: 1.152.
  const data = workspace(
    {levels: [4, 3, 2, 1]},
    {levels: [4, 3, 2, 2], independence: 'prompted'},
    {category: 'experience-depth', levels: 2},
    {levels: [2, 2, 2, 4]},
    {category: 'behavioral', levels: 3},
    {levels: [1, 3, 2, 4]},
    {category: 'experience-depth', levels: 4}
  );
  const expected = {
    // relevance 4, 4, 2, 1: (4 + 1.6 + 1.28 + .512) / 2.552 = 2.8966; previous 1.792 / 1.152 = 1.5556; change 1.3410
    'role-fit/relevance': {attemptCount: 4, promptedCount: 1, estimate: 2.9, previousEstimate: 1.56, change: 1.34, trend: 'up'},
    // support 3, 3, 2, 3: (3 + 1.2 + 1.28 + 1.536) / 2.552 = 2.7492; previous 2.816 / 1.152 = 2.4444; change .3048
    'role-fit/support': {attemptCount: 4, promptedCount: 1, estimate: 2.75, previousEstimate: 2.44, change: 0.3, trend: 'flat'},
    // structure 2, 2, 2, 2: every mean is 2; change 0
    'role-fit/structure': {attemptCount: 4, promptedCount: 1, estimate: 2, previousEstimate: 2, change: 0, trend: 'flat'},
    // englishExpression 1, 2, 4, 4: (1 + .8 + 2.56 + 2.048) / 2.552 = 2.5110; previous 4.608 / 1.152 = 4; change -1.4890
    'role-fit/englishExpression': {attemptCount: 4, promptedCount: 1, estimate: 2.51, previousEstimate: 4, change: -1.49, trend: 'down'}
  };
  // experience-depth 2, 4: (2 + 3.2) / 1.8 = 2.8889, two attempts give no previous estimate
  for (const d of DIMENSIONS) expected[`experience-depth/${d}`] = {attemptCount: 2, promptedCount: 0, estimate: 2.89, previousEstimate: null, change: null, trend: null};
  for (const d of DIMENSIONS) expected[`behavioral/${d}`] = {attemptCount: 1, promptedCount: 0, estimate: null, previousEstimate: null, change: null, trend: null};
  for (const d of DIMENSIONS) expected[`technical-communication/${d}`] = {attemptCount: 0, promptedCount: 0, estimate: null, previousEstimate: null, change: null, trend: null};
  const actual = Object.fromEntries(skillModelView(data).cells.map(c => [`${c.category}/${c.dimension}`, {attemptCount: c.attemptCount, promptedCount: c.promptedCount, ...values(c)}]));
  assert.deepEqual(actual, expected);
});

test('the four dimensions are estimated separately', () => {
  const view = skillModelView(workspace({levels: [4, 1, 3, 2]}, {levels: [2, 1, 3, 4]}));
  assert.equal(cell(view, 'role-fit', 'relevance').estimate, 3.11);
  assert.equal(cell(view, 'role-fit', 'support').estimate, 1);
  assert.equal(cell(view, 'role-fit', 'structure').estimate, 3);
  assert.equal(cell(view, 'role-fit', 'englishExpression').estimate, 2.89);
});

test('the view has only tuning and 16 cells in category-then-dimension order', () => {
  const view = skillModelView({version: 1, snapshots: {}, analyses: {}, records: {}});
  assert.deepEqual(Object.keys(view).sort(), ['cells', 'tuning']);
  assert.deepEqual(view.tuning, SKILL_TUNING);
  assert.deepEqual(view.cells.map(c => [c.category, c.dimension]), CATEGORIES.flatMap(category => DIMENSIONS.map(dimension => [category, dimension])));
  for (const c of view.cells) assert.deepEqual(c, {category: c.category, dimension: c.dimension, attemptCount: 0, promptedCount: 0, lowConfidenceCount: 0, estimate: null, previousEstimate: null, change: null, trend: null, series: []});
});

test('attempts are ordered newest first by submittedAt, falling back to completedAt', () => {
  const data = workspace({levels: 2}, {levels: 2});
  const older = record('old', {levels: 4, day: 2});
  const fallback = record('fallback', {levels: 4, day: 27});
  delete fallback.attempts[0].submittedAt;
  // The fallback record completed on day 27 at noon: newer than r1 (day 27, 10:00) but older than r0 (day 28).
  Object.assign(data.records, {old: older, fallback});
  assert.deepEqual(ratedAttempts(data).map(a => a.attemptId), ['a-r0', 'a-fallback', 'a-r1', 'a-old']);
});

test('between two records with the same submittedAt, the record stored later is the newer', () => {
  const data = {version: 1, snapshots: {}, analyses: {}, records: {}};
  data.records.first = record('first', {levels: 1, day: 5});
  data.records.second = record('second', {levels: 4, day: 5});
  assert.deepEqual(ratedAttempts(data).map(a => a.attemptId), ['a-second', 'a-first']);
  // Newest first 4, 1: (1*4 + 0.8*1) / (1 + 0.8) = 2.667 -> 2.67
  assert.equal(cell(skillModelView(data), 'role-fit', 'relevance').estimate, 2.67);
});

test('a revision that shares its first attempt\'s submittedAt is still not counted', () => {
  const data = {version: 1, snapshots: {}, analyses: {}, records: {}};
  const both = record('both', {levels: 1, day: 5});
  both.attempts.push({...both.attempts[0], id: 'a-revision', feedback: {ratings: ratings(4)}});
  data.records.both = both;
  assert.deepEqual(ratedAttempts(data).map(a => a.attemptId), ['a-both']);
  const c = cell(skillModelView(data), 'role-fit', 'relevance');
  assert.equal(c.attemptCount, 1);
  assert.equal(c.estimate, null);
});

test('only the first Answer Attempt of a completed record counts, never its revision', () => {
  const data = workspace({levels: 1}, {levels: 3});
  // r0's revision is newer than every other attempt and rated 4 in every dimension.
  data.records.r0.attempts.push({id: 'a-r0-revision', transcript: 'Revised', inputMode: 'text', submittedAt: '2026-10-28T11:00:00.000Z', feedback: {ratings: ratings(4)}});
  assert.deepEqual(ratedAttempts(data).map(a => a.attemptId), ['a-r0', 'a-r1']);
  const view = skillModelView(data);
  for (const dimension of DIMENSIONS) {
    const c = cell(view, 'role-fit', dimension);
    // Newest first 1, 3: (1*1 + .8*3) / 1.8 = 1.8889; with the revision counted it would be 4, 1, 3.
    assert.equal(c.attemptCount, 2);
    assert.equal(c.estimate, 1.89);
    assert.deepEqual(c.series.map(point => point.attemptId), ['a-r1', 'a-r0']);
  }
});

test('a record whose first attempt has no valid rating contributes nothing, even with a rated revision', () => {
  const data = workspace({levels: 3});
  data.records.r0.attempts[0].feedback = null;
  data.records.r0.attempts.push({id: 'a-r0-revision', transcript: 'Revised', inputMode: 'text', submittedAt: '2026-10-28T11:00:00.000Z', feedback: {ratings: ratings(4)}});
  const invalidLevel = record('invalidLevel', {levels: [3, 3, 3, 5], day: 20});
  invalidLevel.attempts.push({id: 'a-invalidLevel-revision', transcript: 'Revised', inputMode: 'text', submittedAt: '2026-10-20T11:00:00.000Z', feedback: {ratings: ratings(4)}});
  data.records.invalidLevel = invalidLevel;
  assert.deepEqual(ratedAttempts(data), []);
  assert.ok(skillModelView(data).cells.every(c => c.attemptCount === 0 && c.series.length === 0));
});

test('attempts with no usable time sort as oldest, the one stored later ranking newer among them', () => {
  const data = {version: 1, snapshots: {}, analyses: {}, records: {}};
  for (const id of ['undatedFirst', 'dated', 'undatedSecond']) data.records[id] = record(id, {day: 5});
  for (const id of ['undatedFirst', 'undatedSecond']) {
    delete data.records[id].completedAt;
    data.records[id].attempts[0].submittedAt = 'not a time';
  }
  assert.deepEqual(ratedAttempts(data).map(a => a.attemptId), ['a-dated', 'a-undatedSecond', 'a-undatedFirst']);
});

test('a rated attempt carries its record, category, times, independence and levels in dimension order', () => {
  const data = workspace({category: 'behavioral', levels: [1, 2, 3, 4], independence: 'prompted'});
  assert.deepEqual(ratedAttempts(data), [{recordId: 'r0', attemptId: 'a-r0', category: 'behavioral', submittedAt: '2026-10-28T10:00:00.000Z', completedAt: '2026-10-28T12:00:00.000Z', independence: 'prompted', levels: [1, 2, 3, 4]}]);
});

test('rank restarts in each category so one category does not age another', () => {
  const view = skillModelView(workspace({category: 'behavioral', levels: 1}, {levels: 4}, {category: 'behavioral', levels: 1}, {levels: 2}));
  assert.equal(cell(view, 'role-fit', 'relevance').estimate, 3.11);
  assert.equal(cell(view, 'behavioral', 'relevance').estimate, 1);
  assert.deepEqual(categoryAttempts(workspace({category: 'behavioral'}, {}, {category: 'behavioral'}), 'behavioral').map(a => a.attemptId), ['a-r0', 'a-r2']);
});

test('a missing or unknown independence reads as independent', () => {
  const absent = skillModelView(workspace({levels: 4}, {levels: 4}, {levels: 2}, {levels: 2}));
  const independent = skillModelView(workspace(...[4, 4, 2, 2].map(levels => ({levels, independence: 'independent'}))));
  const coached = skillModelView(workspace(...[4, 4, 2, 2].map(levels => ({levels, independence: 'coached'}))));
  assert.deepEqual(absent.cells, independent.cells);
  assert.deepEqual(coached.cells, independent.cells);
  assert.ok(independent.cells.every(c => c.promptedCount === 0));
});

test('follow-up answers, unfinished records and malformed attempts are never read', () => {
  const data = workspace({levels: 4}, {levels: 2});
  data.records.r0.followUps = [{id: 'f', status: 'completed', attempt: {id: 'fa', submittedAt: '2026-10-29T00:00:00.000Z', feedback: {ratings: ratings(1)}}}];
  data.records.open = {...record('open', {levels: 1, day: 29}), status: 'feedback'};
  data.records.noAttempts = record('noAttempts', {day: 29});
  delete data.records.noAttempts.attempts;
  data.records.zero = record('zero', {levels: [0, 3, 3, 3], day: 29});
  data.records.five = record('five', {levels: [3, 3, 3, 5], day: 29});
  data.records.half = record('half', {levels: [2.5, 3, 3, 3], day: 29});
  data.records.unrated = record('unrated', {day: 29});
  data.records.unrated.attempts[0].feedback = null;
  data.mockSessions = {s: {id: 's', entries: [{answer: {transcript: 'x'}, feedback: {ratings: ratings(1)}}]}};
  const view = skillModelView(data);
  assert.equal(view.cells.length, 16);
  assert.deepEqual(values(cell(view, 'role-fit', 'relevance')), {estimate: 3.11, previousEstimate: null, change: null, trend: null});
  assert.ok(view.cells.filter(c => c.category === 'role-fit').every(c => c.attemptCount === 2));
});

test('a Common Question counts in its own category', () => {
  const data = workspace({levels: 3}, {levels: 3});
  data.records.r0.question.source = 'common';
  data.records.r0.question.id = 'self-introduction';
  assert.equal(cell(skillModelView(data), 'role-fit', 'relevance').attemptCount, 2);
});

test('the series lists at most twelve of the newest attempts, oldest first', () => {
  const specs = Array.from({length: 13}, (_, k) => ({levels: (k % 4) + 1, independence: k === 0 ? 'prompted' : undefined}));
  const c = cell(skillModelView(workspace(...specs)), 'role-fit', 'support');
  assert.equal(c.attemptCount, 13);
  assert.equal(c.series.length, 12);
  // r0 is the newest and r12 the oldest; r12 falls outside the series.
  assert.deepEqual(c.series.map(point => point.recordId), Array.from({length: 12}, (_, i) => `r${11 - i}`));
  assert.deepEqual(c.series.at(-1), {attemptId: 'a-r0', recordId: 'r0', submittedAt: '2026-10-28T10:00:00.000Z', level: 1, independence: 'prompted'});
  assert.equal(c.series[0].independence, 'independent');
});

test('deleting a completed record removes its attempts from every cell', () => {
  const data = workspace({levels: 4}, {levels: 2}, {category: 'behavioral', levels: 3});
  delete data.records.r0;
  const view = skillModelView(data);
  assert.ok(view.cells.filter(c => c.category === 'role-fit').every(c => c.attemptCount === 1 && c.estimate === null && c.series.every(p => p.recordId !== 'r0')));
  assert.ok(view.cells.filter(c => c.category === 'behavioral').every(c => c.attemptCount === 1));
});

test('the view does not change the workspace data it reads', () => {
  const data = workspace({levels: 4}, {levels: 2, independence: 'prompted'});
  const before = structuredClone(data);
  skillModelView(data);
  assert.deepEqual(data, before);
});

// Through the HTTP API, on the real app with the fake provider (it rates every dimension 2).
const nullCell = c => c.estimate === null && c.previousEstimate === null && c.change === null && c.trend === null;
async function completeOnce(api, record, transcript = 'I built a prototype and compared two designs.') {
  await api(`/records/${record.id}/attempts`, {transcript});
  await api(`/records/${record.id}/feedback`, {});
  const completed = await api(`/records/${record.id}/complete`, {focusPoint: 'Explain trade-offs'});
  assert.equal(completed.status, 200, `complete failed: ${completed.data?.error}`);
  return completed.data;
}

test('a fresh workspace serves 16 null cells and only tuning and cells, with no overall field', async t => {
  const {base} = await harness(t);
  const response = await fetch(`${base}/api/skill-model`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const view = JSON.parse(text);
  assert.deepEqual(Object.keys(view).sort(), ['cells', 'tuning']);
  assert.equal(view.cells.length, 16);
  assert.deepEqual(view.cells.map(c => `${c.category}/${c.dimension}`), CATEGORIES.flatMap(category => DIMENSIONS.map(dimension => `${category}/${dimension}`)));
  assert.ok(view.cells.every(c => nullCell(c) && c.attemptCount === 0 && c.promptedCount === 0));
  assert.equal(text.match(/overall|average|readiness|score/gi), null);
});

test('one completed record counts once in its four cells and leaves estimates null', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  await completeOnce(api, record);
  const response = await api('/skill-model');
  assert.equal(response.status, 200);
  const cells = response.data.cells;
  assert.equal(cells.length, 16);
  const own = cells.filter(c => c.category === record.question.category);
  assert.equal(own.length, 4);
  assert.ok(own.every(c => c.attemptCount === 1 && c.promptedCount === 0 && nullCell(c)));
  assert.ok(cells.filter(c => c.category !== record.question.category).every(c => c.attemptCount === 0));
});

test('a completed record with a revision serves one rated attempt, its first, in every cell of its category', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  await api(`/records/${record.id}/attempts`, {transcript: 'I built a prototype and compared two designs.'});
  assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200);
  await api(`/records/${record.id}/attempts`, {transcript: 'I built a prototype, compared two designs and measured the latency of each.'});
  assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200);
  const completed = await api(`/records/${record.id}/complete`, {focusPoint: 'Explain trade-offs'});
  assert.equal(completed.status, 200, `complete failed: ${completed.data?.error}`);
  assert.equal(completed.data.attempts.length, 2, 'the record holds a first answer and a revision');
  const firstId = completed.data.attempts[0].id;
  const own = (await api('/skill-model')).data.cells.filter(c => c.category === record.question.category);
  assert.equal(own.length, 4);
  for (const c of own) {
    assert.equal(c.attemptCount, 1);
    assert.deepEqual(c.series.map(point => point.attemptId), [firstId]);
  }
});

test('an unfinished record and a follow-up answer add nothing to any cell', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  await api(`/records/${record.id}/attempts`, {transcript: 'I would validate requests and test failures.'});
  await api(`/records/${record.id}/feedback`, {});
  assert.ok((await api('/skill-model')).data.cells.every(c => c.attemptCount === 0), 'a record awaiting completion is not read');
  const followUp = (await api(`/records/${record.id}/follow-ups`, {})).data;
  await api(`/records/${record.id}/follow-ups/${followUp.id}/attempt`, {transcript: 'I would test authentication failures first.'});
  assert.equal((await api(`/records/${record.id}/follow-ups/${followUp.id}/feedback`, {})).data.status, 'completed');
  assert.equal((await api(`/records/${record.id}/complete`, {focusPoint: 'Explain trade-offs'})).status, 200);
  const own = (await api('/skill-model')).data.cells.filter(c => c.category === record.question.category);
  assert.ok(own.every(c => c.attemptCount === 1), 'the follow-up answer is not counted');
});

test('deleting a completed record removes its attempts from every cell', async t => {
  const {api} = await harness(t);
  const {snapshot, analysis, record} = await setup(api);
  await completeOnce(api, record);
  const sibling = analysis.questions.find(q => q.id !== record.question.id && q.category === record.question.category && q.source !== 'common');
  const second = (await api('/records', {snapshotId: snapshot.id, questionId: sibling.id})).data;
  await completeOnce(api, second);
  const before = (await api('/skill-model')).data.cells.filter(c => c.category === record.question.category);
  assert.ok(before.every(c => c.attemptCount === 2 && c.estimate === 2));
  assert.equal((await api(`/records/${record.id}`, undefined, 'DELETE')).status, 200);
  const after = (await api('/skill-model')).data.cells;
  assert.ok(after.every(c => c.series.every(point => point.recordId !== record.id)));
  assert.ok(after.filter(c => c.category === record.question.category).every(c => c.attemptCount === 1 && nullCell(c)));
});

test('stored records with missing attempts or levels out of range are skipped and the view still loads', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-skill-model-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const data = workspace({levels: 3}, {levels: 3});
  data.records.noAttempts = record('noAttempts', {day: 29});
  delete data.records.noAttempts.attempts;
  data.records.zero = record('zero', {levels: [0, 3, 3, 3], day: 29});
  data.records.five = record('five', {levels: [3, 5, 3, 3], day: 29});
  await writeFile(join(directory, 'workspace.json'), JSON.stringify(data));
  const {server} = await createApplication({directory});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/skill-model`);
  assert.equal(response.status, 200);
  const {cells} = await response.json();
  assert.equal(cells.length, 16);
  assert.ok(cells.filter(c => c.category === 'role-fit').every(c => c.attemptCount === 2 && c.estimate === 3));
});

test('reading the skill model calls no language model', async t => {
  let calls = 0;
  const counted = new Proxy(new FakeLanguageModel(), {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? (...args) => { calls++; return value.apply(target, args); } : value;
  }});
  const {api} = await harness(t, counted);
  const {record} = await setup(api);
  await completeOnce(api, record);
  assert.ok(calls > 0, 'the wrapper counts model calls');
  calls = 0;
  for (let i = 0; i < 3; i++) assert.equal((await api('/skill-model')).status, 200);
  assert.equal(calls, 0);
});

test('reading the skill model five times leaves the workspace file byte-identical and stores no estimate', async t => {
  const {api, directory} = await harness(t);
  const {record} = await setup(api);
  await completeOnce(api, record);
  const file = join(directory, 'workspace.json');
  const digest = async () => createHash('sha256').update(await readFile(file)).digest('hex');
  const before = await digest();
  for (let i = 0; i < 5; i++) assert.equal((await api('/skill-model')).status, 200);
  assert.equal(await digest(), before);
  assert.equal((await readFile(file, 'utf8')).includes('skillModel'), false);
});

test('the skill model has no write route', async t => {
  const {api} = await harness(t);
  assert.equal((await api('/skill-model', {})).status, 404);
  assert.equal((await api('/skill-model', undefined, 'DELETE')).status, 404);
});
