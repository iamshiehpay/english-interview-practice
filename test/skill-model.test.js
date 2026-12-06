import {test} from 'node:test';
import assert from 'node:assert/strict';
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
  assert.deepEqual(SKILL_TUNING, {recencyDecay: 0.8, promptedWeight: 0.5, minEvidence: 2, changeWindow: 2, changeThreshold: 0.5, seriesLimit: 12});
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
  for (const c of view.cells) assert.deepEqual(c, {category: c.category, dimension: c.dimension, attemptCount: 0, promptedCount: 0, estimate: null, previousEstimate: null, change: null, trend: null, series: []});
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
