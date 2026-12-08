import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {harness, setup} from './helpers.js';
import {FakeLanguageModel} from '../src/providers.js';
import {DemonstrationRatingModel} from '../src/demonstration-rating.js';
import {REDO_TUNING, dueRedos, startRedo, unlinkRedo, redoComparison} from '../src/spaced-redo.js';
import {markComparable} from '../src/grading.js';

test('the redo tuning is a 7-day delay, a 30-day window and three listed items, and cannot be changed', () => {
  assert.equal(JSON.stringify(REDO_TUNING), '{"delayDays":7,"lookbackDays":30,"maxListed":3}');
  assert.throws(() => { 'use strict'; REDO_TUNING.delayDays = 1; }, TypeError);
  try { REDO_TUNING.maxListed = 10; } catch {}
  assert.deepEqual({...REDO_TUNING}, {delayDays: 7, lookbackDays: 30, maxListed: 3});
});

test('dueRedos refuses a missing or non-finite now instead of reading the clock', () => {
  const data = {records: {}};
  assert.throws(() => dueRedos(data, 'x'), TypeError);
  assert.throws(() => dueRedos(data, 'x', NaN), TypeError);
  assert.throws(() => dueRedos(data, 'x', Infinity), TypeError);
  assert.throws(() => dueRedos(data, 'x', '1700000000000'), TypeError);
  assert.deepEqual(dueRedos(data, 'x', 0), []);
});

// Fixtures are built by hand; `now` is chosen by argument, never read from the clock.
const DAY = 24 * 60 * 60 * 1000;
const T = Date.parse('2026-10-01T09:30:00.000Z');
const iso = ms => new Date(ms).toISOString();
const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
const attempt = (levels, extra = {}) => ({id: `a-${levels.join('')}`, transcript: 'I compared two designs.', inputMode: 'text', submittedAt: '2026-10-01T09:00:00.000Z',
  feedback: {ratings: Object.fromEntries(DIMENSIONS.map((d, i) => [d, {level: levels[i], quote: 'I compared two designs.', reason: 'r', reasonZh: 'r'}]))}, ...extra});
function record(id, {snapshotId = 'job1', questionId = 'q1', source = 'generated', levels = [2, 2, 3, 3], attempts, completedAt = iso(T), status = 'completed', ...extra} = {}) {
  return {id, snapshotId, status, completedAt, focusPoint: 'Explain trade-offs',
    question: {id: questionId, text: `Question ${questionId}?`, category: 'experience', capabilityIds: [], source},
    attempts: attempts ?? [attempt(levels)], ...extra};
}
const workspace = (...records) => ({records: Object.fromEntries(records.map(r => [r.id, r]))});
const listed = (data, now, snapshotId = 'job1') => dueRedos(data, snapshotId, now).map(item => item.recordId);

test('a job question whose last attempt is weak is listed eight days later; a strong one is not', () => {
  const now = T + 8 * DAY;
  assert.deepEqual(listed(workspace(record('r1', {levels: [2, 2, 3, 3]})), now), ['r1']);
  assert.deepEqual(listed(workspace(record('r1', {levels: [2, 3, 3, 3]})), now), []);
  assert.deepEqual(listed(workspace(record('r1', {levels: [3, 3, 3, 3]})), now), []);
  assert.deepEqual(listed(workspace(record('r1', {levels: [1, 4, 4, 4]})), now), ['r1']);
});

// Weakness reads the LAST attempt (spec New Behaviour §1), unlike src/skill-model.js:30,
// which counts only the FIRST attempt because a revision follows the feedback. A learner
// who revised a weak answer into a strong one has nothing left to redo.
test('the last attempt decides weakness, and its ratings give the weak dimensions', () => {
  const now = T + 8 * DAY;
  const revisedStrong = record('r1', {attempts: [attempt([2, 2, 2, 2]), attempt([3, 3, 3, 3])]});
  assert.deepEqual(listed(workspace(revisedStrong), now), []);
  const revisedWeak = record('r1', {attempts: [attempt([3, 3, 3, 3]), attempt([2, 2, 2, 2])]});
  const [item] = dueRedos(workspace(revisedWeak), 'job1', now);
  assert.equal(item.recordId, 'r1');
  assert.deepEqual(item.weakDimensions, ['relevance', 'support', 'structure', 'englishExpression']);
});

test('the newest completed record of a question in the job decides, and other jobs are never compared', () => {
  const now = T + 9 * DAY;
  const olderWeak = record('old', {levels: [2, 2, 2, 2], completedAt: iso(T)});
  const newerStrong = record('new', {levels: [3, 3, 3, 3], completedAt: iso(T + DAY)});
  assert.deepEqual(listed(workspace(olderWeak, newerStrong), now), []);
  assert.deepEqual(listed(workspace(newerStrong, olderWeak), now), [], 'storage order does not override completion time');
  const olderStrong = record('old', {levels: [3, 3, 3, 3], completedAt: iso(T)});
  const newerWeak = record('new', {levels: [2, 2, 2, 2], completedAt: iso(T + DAY)});
  assert.deepEqual(listed(workspace(olderStrong, newerWeak), now), ['new']);
  const otherJobStrong = record('other', {snapshotId: 'job2', levels: [3, 3, 3, 3], completedAt: iso(T + DAY)});
  assert.deepEqual(listed(workspace(olderWeak, otherJobStrong), now), ['old']);
  assert.deepEqual(listed(workspace(olderWeak, otherJobStrong), now, 'job2'), []);
});

test('equal completion times let the record stored later decide', () => {
  const now = T + 8 * DAY;
  assert.deepEqual(listed(workspace(record('a', {levels: [3, 3, 3, 3]}), record('b', {levels: [2, 2, 2, 2]})), now), ['b']);
  assert.deepEqual(listed(workspace(record('a', {levels: [2, 2, 2, 2]}), record('b', {levels: [3, 3, 3, 3]})), now), []);
});

test('a newer record that is malformed, unrated or unfinished does not supersede an older weak one', () => {
  const now = T + 9 * DAY;
  const olderWeak = record('old', {levels: [2, 2, 2, 2]});
  const later = iso(T + DAY);
  for (const newer of [
    record('new', {levels: [3, 3, 3, 0], completedAt: later}),
    record('new', {levels: [3, 3, 3, 5], completedAt: later}),
    record('new', {attempts: [{id: 'x', transcript: 'unrated'}], completedAt: later}),
    record('new', {attempts: [], completedAt: later}),
    (r => { delete r.attempts; return r; })(record('new', {completedAt: later, levels: [3, 3, 3, 3]})),
    record('new', {levels: [3, 3, 3, 3], completedAt: 'not a time'}),
    record('new', {levels: [3, 3, 3, 3], completedAt: later, status: 'answer'})
  ]) {
    assert.deepEqual(listed(workspace(olderWeak, newer), now), ['old']);
  }
});

test('a weak record is due from completion plus 7 days until completion plus 30 days, both inclusive', () => {
  const data = workspace(record('r1', {levels: [2, 2, 2, 2], completedAt: iso(T)}));
  assert.deepEqual(dueRedos(data, 'job1', T + 6 * DAY), []);
  assert.deepEqual(dueRedos(data, 'job1', T + 7 * DAY - 1), []);
  const atSeven = dueRedos(data, 'job1', T + 7 * DAY);
  assert.equal(atSeven.length, 1);
  assert.equal(atSeven[0].dueAt, new Date(T + 7 * DAY).toISOString());
  assert.equal(atSeven[0].dueAt, '2026-10-08T09:30:00.000Z');
  assert.equal(dueRedos(data, 'job1', T + 30 * DAY).length, 1);
  assert.deepEqual(dueRedos(data, 'job1', T + 30 * DAY + 1), []);
  assert.deepEqual(dueRedos(data, 'job1', T + 31 * DAY), []);
});

test('at most three items are listed, earliest due first, with equal due times kept in storage order', () => {
  const now = T + 20 * DAY;
  const data = workspace(
    record('r3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('r1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)}),
    record('r4', {questionId: 'q4', completedAt: iso(T + 4 * DAY)}),
    record('r2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}));
  assert.deepEqual(listed(data, now), ['r1', 'r2', 'r3']);
  const tied = workspace(
    record('z', {questionId: 'q1', completedAt: iso(T)}),
    record('a', {questionId: 'q2', completedAt: iso(T)}),
    record('m', {questionId: 'q3', completedAt: iso(T)}));
  assert.deepEqual(listed(tied, now), ['z', 'a', 'm']);
});

test('a Common Question is never listed, however weak and old', () => {
  const data = workspace(record('common', {questionId: 'self-introduction', source: 'common', levels: [1, 1, 1, 1]}));
  assert.deepEqual(listed(data, T + 8 * DAY), []);
  assert.deepEqual(listed(data, T + 20 * DAY), []);
});

test('a redo record and a record with a redo start are never listed as due; inherited keys change nothing', () => {
  const now = T + 8 * DAY;
  const redo = record('redo', {questionId: 'q2', redoOrigin: {recordId: 'r1', attemptId: 'a'}});
  assert.deepEqual(listed(workspace(redo), now), []);
  const started = {...workspace(record('r1'), record('r2', {questionId: 'q2'})), redoStarts: {r1: {redoRecordId: 'redo', startedAt: iso(T + 7 * DAY)}}};
  assert.deepEqual(listed(started, now), ['r2']);
  const hostile = {...workspace(record('r1')), redoStarts: JSON.parse('{"__proto__": {"redoRecordId": "x"}, "constructor": {"redoRecordId": "y"}}')};
  assert.deepEqual(listed(hostile, now), ['r1']);
  const inheritedNames = {...workspace(record('constructor'), record('__proto__', {questionId: 'q2'}), record('toString', {questionId: 'q3'})), redoStarts: {}};
  assert.deepEqual(listed(inheritedNames, now), ['constructor', '__proto__', 'toString']);
});

test('each item has exactly the RedoItem keys, is due, and lists only dimensions at level 2 or lower in order', () => {
  const completedAt = iso(T);
  const [item] = dueRedos(workspace(record('r1', {questionId: 'q7', levels: [2, 3, 1, 4], completedAt})), 'job1', T + 8 * DAY);
  assert.deepEqual(Object.keys(item).sort(), ['completedAt', 'dueAt', 'questionId', 'questionText', 'recordId', 'redoRecordId', 'state', 'weakDimensions']);
  assert.deepEqual(item, {state: 'due', recordId: 'r1', redoRecordId: null, questionId: 'q7', questionText: 'Question q7?', completedAt, dueAt: '2026-10-08T09:30:00.000Z', weakDimensions: ['relevance', 'structure']});
  const [allTwo] = dueRedos(workspace(record('r1', {levels: [2, 2, 2, 2]})), 'job1', T + 8 * DAY);
  assert.deepEqual(allTwo.weakDimensions, ['relevance', 'support', 'structure', 'englishExpression']);
  const [oneWeak] = dueRedos(workspace(record('r1', {levels: [1, 4, 4, 4]})), 'job1', T + 8 * DAY);
  assert.deepEqual(oneWeak.weakDimensions, ['relevance']);
});

test('the stored completedAt string is returned unchanged', () => {
  const completedAt = '2026-10-01T17:30:00+08:00';
  const [item] = dueRedos(workspace(record('r1', {completedAt})), 'job1', T + 8 * DAY);
  assert.equal(item.completedAt, completedAt);
  assert.equal(item.dueAt, '2026-10-08T09:30:00.000Z');
});

test('typed and voice answers that are otherwise equal give equal items', () => {
  const now = T + 8 * DAY;
  const typed = record('r1', {attempts: [attempt([2, 2, 3, 3], {inputMode: 'text'})]});
  const voice = record('r1', {attempts: [attempt([2, 2, 3, 3], {inputMode: 'voice', recordingId: 'rec1', transcriptEdited: false})]});
  const items = dueRedos(workspace(typed), 'job1', now);
  assert.equal(items.length, 1);
  assert.deepEqual(dueRedos(workspace(voice), 'job1', now), items);
});

test('damaged records never make dueRedos throw and leave the other items intact', () => {
  const now = T + 8 * DAY;
  const good = record('good', {questionId: 'q1'});
  const damaged = [
    (r => { delete r.attempts; return r; })(record('d1', {questionId: 'q2'})),
    record('d2', {questionId: 'q3', attempts: []}),
    record('d3', {questionId: 'q4', levels: [0, 2, 2, 2]}),
    record('d4', {questionId: 'q5', levels: [5, 2, 2, 2]}),
    (r => { delete r.completedAt; return r; })(record('d5', {questionId: 'q6'})),
    record('d6', {questionId: 'q7', completedAt: 'yesterday-ish'}),
    record('d7', {questionId: 'q8', completedAt: null}),
    (r => { delete r.question; return r; })(record('d8')),
    record('d9', {questionId: 'q9', attempts: [null]}),
    record('d10', {questionId: 'q10', attempts: [attempt([2, 2, 2, 2], {feedback: null})]}),
    record('d11', {questionId: 'q11', levels: [1.5, 2, 2, 2]}),
    record('d12', {questionId: 'q12', completedAt: '+275760-09-13T00:00:00.000Z'}),
    null
  ];
  const expected = dueRedos(workspace(good), 'job1', now);
  assert.equal(expected.length, 1);
  const data = {records: {good, ...Object.fromEntries(damaged.map((r, i) => [r?.id ?? `null${i}`, r]))}};
  assert.deepEqual(dueRedos(data, 'job1', now), expected);
  assert.deepEqual(dueRedos({}, 'job1', now), []);
});

// Route tests cannot inject a clock, so they move a stored completedAt into the past
// through store.transact. The local fake rates every dimension 2, so a loop completed
// through the routes is weak.
const daysAgo = days => new Date(Date.now() - days * DAY).toISOString();
async function completeLoop(api, record, transcript = 'I built a prototype and compared two designs.') {
  assert.equal((await api(`/records/${record.id}/attempts`, {transcript})).status, 200);
  assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200);
  const completed = await api(`/records/${record.id}/complete`, {focusPoint: 'Explain trade-offs'});
  assert.equal(completed.status, 200, `complete failed: ${completed.data?.error}`);
  return completed.data;
}
const backdate = (store, recordId, days) => store.transact(d => { d.records[recordId].completedAt = daysAgo(days); });
const analysisOf = (api, snapshot) => api(`/snapshots/${snapshot.id}/analysis`);
async function twoDueLoops(api, store) {
  const {snapshot, analysis, record} = await setup(api);
  const other = analysis.questions.find(question => question.source !== 'common' && question.id !== record.question.id);
  const second = (await api('/records', {snapshotId: snapshot.id, questionId: other.id})).data;
  for (const r of [record, second]) { await completeLoop(api, r); await backdate(store, r.id, 8); }
  return {snapshot, record, second};
}

test('the job analysis lists a weak loop only once eight days have passed since it was completed', async t => {
  const {api, store} = await harness(t);
  const {snapshot, record} = await setup(api);
  let served = await analysisOf(api, snapshot);
  assert.equal(served.status, 200);
  assert.deepEqual(served.data.dueRedos, []);
  await completeLoop(api, record);
  assert.deepEqual((await analysisOf(api, snapshot)).data.dueRedos, [], 'completed seconds ago is not yet due');
  await backdate(store, record.id, 8);
  served = await analysisOf(api, snapshot);
  assert.equal(served.status, 200);
  assert.equal(served.data.dueRedos.length, 1);
  const [item] = served.data.dueRedos;
  assert.equal(item.recordId, record.id);
  assert.equal(item.state, 'due');
  assert.equal(item.redoRecordId, null);
  assert.equal(item.questionId, record.question.id);
  assert.equal(item.questionText, record.question.text);
  assert.deepEqual(item.weakDimensions, ['relevance', 'support', 'structure', 'englishExpression']);
  assert.equal(item.dueAt, new Date(Date.parse(item.completedAt) + 7 * DAY).toISOString());
  await backdate(store, record.id, 6);
  assert.deepEqual((await analysisOf(api, snapshot)).data.dueRedos, []);
});

test('a successful POST to the job analysis also carries the due redos', async t => {
  const {api, store} = await harness(t);
  const {snapshot, record} = await setup(api);
  await completeLoop(api, record);
  await backdate(store, record.id, 8);
  const posted = await api(`/snapshots/${snapshot.id}/analysis`, {});
  assert.equal(posted.status, 200);
  assert.ok(Array.isArray(posted.data.dueRedos));
  assert.deepEqual(posted.data.dueRedos.map(item => item.recordId), [record.id]);
  const fresh = (await api('/snapshots', {text: 'Run a reliable data platform.'})).data;
  const generated = await api(`/snapshots/${fresh.id}/analysis`, {});
  assert.equal(generated.status, 200);
  assert.deepEqual(generated.data.dueRedos, []);
});

test('reading due redos five times leaves the workspace file byte-identical and stores no redo state', async t => {
  const {api, store, directory} = await harness(t);
  const {snapshot, record} = await setup(api);
  await completeLoop(api, record);
  await backdate(store, record.id, 8);
  const file = join(directory, 'workspace.json');
  const digest = async () => createHash('sha256').update(await readFile(file)).digest('hex');
  const before = await digest();
  for (let i = 0; i < 5; i++) assert.equal((await analysisOf(api, snapshot)).data.dueRedos.length, 1);
  assert.equal(await digest(), before);
  assert.equal(((await readFile(file, 'utf8')).match(/redoStarts|redoOrigin/g) || []).length, 0);
});

test('a completed Mock Session never adds a due redo', async t => {
  const {api, store} = await harness(t);
  const {snapshot} = await setup(api);
  const session = (await api('/mock-sessions', {snapshotId: snapshot.id})).data;
  for (const entry of session.entries) assert.equal((await api(`/mock-sessions/${session.id}/answer`, {entryId: entry.id, transcript: 'I would clarify the goal before deciding.'})).status, 200);
  const completed = await api(`/mock-sessions/${session.id}/summary`, {});
  assert.equal(completed.status, 200);
  assert.equal(completed.data.status, 'completed');
  await store.transact(d => {
    const stored = d.mockSessions[session.id];
    stored.completedAt = daysAgo(8);
    for (const entry of stored.entries) if (entry.answer) entry.answer.submittedAt = daysAgo(8);
  });
  const served = await analysisOf(api, snapshot);
  assert.equal(served.status, 200);
  assert.deepEqual(served.data.dueRedos, []);
});

test('a damaged level or completion time in one record keeps the analysis at 200 with the other item intact', async t => {
  const {api, store} = await harness(t);
  const {snapshot, record, second} = await twoDueLoops(api, store);
  const both = (await analysisOf(api, snapshot)).data.dueRedos;
  assert.deepEqual(both.map(item => item.recordId).sort(), [record.id, second.id].sort());
  const intact = both.find(item => item.recordId === second.id);
  const original = structuredClone(store.data.records[record.id]);
  for (const damage of [
    r => { r.attempts.at(-1).feedback.ratings.relevance.level = 0; },
    r => { r.attempts.at(-1).feedback.ratings.support.level = 5; },
    r => { delete r.completedAt; },
    r => { r.completedAt = 'sometime last week'; }
  ]) {
    await store.transact(d => { d.records[record.id] = structuredClone(original); damage(d.records[record.id]); });
    const served = await analysisOf(api, snapshot);
    assert.equal(served.status, 200);
    assert.deepEqual(served.data.dueRedos, [intact]);
  }
});

test('reading due redos from the job analysis calls no language model', async t => {
  let calls = 0;
  const counted = new Proxy(new FakeLanguageModel(), {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? (...args) => { calls++; return value.apply(target, args); } : value;
  }});
  const {api, store} = await harness(t, counted);
  const {snapshot} = await twoDueLoops(api, store);
  assert.ok(calls > 0, 'the wrapper counts model calls');
  calls = 0;
  for (let i = 0; i < 3; i++) assert.equal((await analysisOf(api, snapshot)).data.dueRedos.length, 2);
  assert.equal(calls, 0);
});

// Starting a redo (0072). Unit tests pass `now`; the fixture job has a snapshot and an
// analysis, as the from-redo route requires.
const withJob = (...records) => ({...workspace(...records), snapshots: {job1: {id: 'job1'}}, analyses: {job1: {questions: []}}});
const REDO_KEYS = ['attempts', 'createdAt', 'focusPoint', 'followUps', 'id', 'question', 'redoOrigin', 'snapshotId', 'status'];

test('startRedo creates an empty record for the same question and job and remembers the start', () => {
  const original = record('r1', {attempts: [attempt([3, 3, 3, 3]), attempt([2, 2, 2, 2], {id: 'last'})]});
  const data = withJob(original);
  const before = structuredClone(original);
  const now = T + 8 * DAY;
  const redo = startRedo(data, 'r1', now);
  assert.deepEqual(Object.keys(redo).sort(), REDO_KEYS);
  assert.equal(typeof redo.id, 'string');
  assert.notEqual(redo.id, 'r1');
  assert.equal(redo.snapshotId, 'job1');
  assert.deepEqual(redo.question, before.question);
  assert.notEqual(redo.question, data.records.r1.question, 'the question is a copy');
  assert.deepEqual(redo.attempts, []);
  assert.deepEqual(redo.followUps, []);
  assert.equal(redo.status, 'answer');
  assert.equal(redo.focusPoint, null);
  assert.equal(redo.createdAt, iso(now));
  assert.deepEqual(redo.redoOrigin, {recordId: 'r1', attemptId: 'last'});
  assert.equal(data.records[redo.id], redo);
  assert.deepEqual(data.redoStarts, {r1: {redoRecordId: redo.id, startedAt: iso(now)}});
  assert.deepEqual(data.records.r1, before, 'the original is not changed');
});

test('a second startRedo returns the same redo record, started or completed, and keeps the first start time', () => {
  const data = withJob(record('r1'));
  const first = startRedo(data, 'r1', T + 8 * DAY);
  const again = startRedo(data, 'r1', T + 9 * DAY);
  assert.equal(again.id, first.id);
  assert.equal(Object.keys(data.records).length, 2);
  assert.equal(data.redoStarts.r1.startedAt, iso(T + 8 * DAY));
  data.records[first.id].status = 'completed';
  data.records[first.id].completedAt = iso(T + 9 * DAY);
  const completed = startRedo(data, 'r1', T + 50 * DAY);
  assert.equal(completed.id, first.id);
  assert.deepEqual(completed, data.records[first.id], 'returned unchanged');
  assert.equal(Object.keys(data.records).length, 2);
});

test('startRedo refuses with 409 anything that is not listed as due now, naming no content, and changes nothing', () => {
  const now = T + 8 * DAY;
  const cases = {
    strong: [withJob(record('r1', {levels: [3, 3, 3, 3]})), now],
    sixDays: [withJob(record('r1')), T + 6 * DAY],
    beforeSeven: [withJob(record('r1')), T + 7 * DAY - 1],
    thirtyOneDays: [withJob(record('r1')), T + 31 * DAY],
    notCompleted: [withJob(record('r1', {status: 'feedback'})), now],
    superseded: [withJob(record('r1'), record('newer', {levels: [3, 3, 3, 3], completedAt: iso(T + DAY)})), T + 9 * DAY],
    itselfARedo: [withJob(record('r1', {redoOrigin: {recordId: 'gone', attemptId: 'a'}})), now],
    common: [withJob(record('r1', {questionId: 'self-introduction', source: 'common', levels: [1, 1, 1, 1]})), now],
    noFocusPoint: [withJob(record('r1', {focusPoint: null})), now],
    blankFocusPoint: [withJob(record('r1', {focusPoint: '   '})), now],
    unknown: [withJob(record('other')), now]
  };
  for (const [name, [data, at]] of Object.entries(cases)) {
    const before = structuredClone(data);
    assert.throws(() => startRedo(data, 'r1', at), error => error.status === 409 && !/Question q1|self-introduction|designs/.test(error.message), name);
    assert.deepEqual(data, before, `${name} changed nothing`);
  }
});

test('startRedo is allowed on day 7 and day 30 exactly', () => {
  for (const at of [T + 7 * DAY, T + 30 * DAY]) {
    const data = withJob(record('r1'));
    assert.equal(startRedo(data, 'r1', at).redoOrigin.recordId, 'r1');
  }
});

test('startRedo refuses with 409 when the job snapshot or its analysis is gone', () => {
  for (const damage of [d => { delete d.snapshots.job1; }, d => { delete d.analyses.job1; }]) {
    const data = withJob(record('r1'));
    damage(data);
    const before = structuredClone(data);
    assert.throws(() => startRedo(data, 'r1', T + 8 * DAY), {status: 409, message: 'Job Snapshot changed or was deleted'});
    assert.deepEqual(data, before);
  }
});

test('startRedo refuses a missing or non-finite now instead of reading the clock', () => {
  const data = withJob(record('r1'));
  for (const now of [undefined, NaN, Infinity, String(T + 8 * DAY)]) assert.throws(() => startRedo(data, 'r1', now), TypeError);
  assert.equal(data.redoStarts, undefined);
});

test('a started redo is listed as started until it completes, past the 30-day end, with the original due time', () => {
  const data = withJob(record('r1', {levels: [2, 3, 1, 4]}));
  const redo = startRedo(data, 'r1', T + 8 * DAY);
  for (const now of [T + 8 * DAY, T + 40 * DAY]) {
    assert.deepEqual(dueRedos(data, 'job1', now), [{state: 'started', recordId: 'r1', redoRecordId: redo.id, questionId: 'q1', questionText: 'Question q1?',
      completedAt: iso(T), dueAt: '2026-10-08T09:30:00.000Z', weakDimensions: ['relevance', 'structure']}]);
  }
  assert.deepEqual(dueRedos(data, 'job2', T + 8 * DAY), [], 'another job lists nothing');
  data.records[redo.id].status = 'completed';
  assert.deepEqual(dueRedos(data, 'job1', T + 9 * DAY), [], 'a completed redo ends the item');
});

test('a start whose redo record is missing lists nothing and the original is not due again', () => {
  const data = withJob(record('r1'));
  const redo = startRedo(data, 'r1', T + 8 * DAY);
  delete data.records[redo.id];
  assert.deepEqual(dueRedos(data, 'job1', T + 9 * DAY), []);
  assert.throws(() => startRedo(data, 'r1', T + 9 * DAY), {status: 409});
});

test('started items come first, then due items fill the list up to three, each by due time', () => {
  const data = withJob(
    record('r4', {questionId: 'q4', completedAt: iso(T + 4 * DAY)}),
    record('r1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)}),
    record('r3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('r2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}));
  const redo = startRedo(data, 'r3', T + 12 * DAY);
  const items = dueRedos(data, 'job1', T + 12 * DAY);
  assert.deepEqual(items.map(item => [item.recordId, item.state]), [['r3', 'started'], ['r1', 'due'], ['r2', 'due']]);
  assert.equal(items[0].redoRecordId, redo.id);
  const later = dueRedos(data, 'job1', T + 33 * DAY);
  assert.deepEqual(later.map(item => [item.recordId, item.state]), [['r3', 'started'], ['r4', 'due']], 'r1 and r2 left the window; the started item stays');
});

// A started redo built by hand: an incomplete redo record and its start entry.
function startedByHand(data, originalId, redoId) {
  const original = data.records[originalId];
  data.records[redoId] = {id: redoId, snapshotId: original.snapshotId, question: structuredClone(original.question), attempts: [], followUps: [], status: 'answer',
    createdAt: iso(T + 8 * DAY), focusPoint: null, redoOrigin: {recordId: originalId, attemptId: original.attempts.at(-1).id}};
  data.redoStarts ??= {};
  data.redoStarts[originalId] = {redoRecordId: redoId, startedAt: iso(T + 8 * DAY)};
}
const statesOf = items => items.map(item => [item.recordId, item.state]);

test('a started item stays listed when an earlier-due item appears', () => {
  const data = withJob(
    record('r2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}),
    record('r3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('r4', {questionId: 'q4', completedAt: iso(T + 4 * DAY)}));
  startedByHand(data, 'r4', 'redo4');
  assert.deepEqual(statesOf(dueRedos(data, 'job1', T + 12 * DAY)), [['r4', 'started'], ['r2', 'due'], ['r3', 'due']]);
  data.records.r1 = record('r1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)});
  assert.deepEqual(statesOf(dueRedos(data, 'job1', T + 12 * DAY)), [['r4', 'started'], ['r1', 'due'], ['r2', 'due']]);
});

test('three started items list no due item, and started items are never cut, even four of them', () => {
  const data = withJob(
    record('r4', {questionId: 'q4', completedAt: iso(T + 4 * DAY)}),
    record('r1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)}),
    record('r3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('r2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}),
    record('r5', {questionId: 'q5', completedAt: iso(T)}));
  for (const id of ['r3', 'r1', 'r2']) startedByHand(data, id, `redo-${id}`);
  assert.deepEqual(statesOf(dueRedos(data, 'job1', T + 12 * DAY)), [['r1', 'started'], ['r2', 'started'], ['r3', 'started']]);
  startedByHand(data, 'r4', 'redo-r4');
  const items = dueRedos(data, 'job1', T + 12 * DAY);
  assert.deepEqual(statesOf(items), [['r1', 'started'], ['r2', 'started'], ['r3', 'started'], ['r4', 'started']]);
  assert.deepEqual(items.map(item => item.redoRecordId), ['redo-r1', 'redo-r2', 'redo-r3', 'redo-r4']);
});

test('started items with equal due times keep storage order', () => {
  const data = withJob(record('z', {questionId: 'q1'}), record('a', {questionId: 'q2'}), record('m', {questionId: 'q3'}));
  for (const id of ['m', 'a', 'z']) startedByHand(data, id, `redo-${id}`);
  assert.deepEqual(statesOf(dueRedos(data, 'job1', T + 9 * DAY)), [['z', 'started'], ['a', 'started'], ['m', 'started']]);
});

test('only a due item that is listed can be started: a fourth due question waits until a started redo completes', () => {
  const now = T + 12 * DAY;
  const data = withJob(
    record('r4', {questionId: 'q4', completedAt: iso(T + 4 * DAY)}),
    record('r1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)}),
    record('r3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('r2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}));
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['r1', 'due'], ['r2', 'due'], ['r3', 'due']]);
  let before = structuredClone(data);
  assert.throws(() => startRedo(data, 'r4', now), {status: 409, message: 'This practice is not due for a redo'});
  assert.deepEqual(data, before, 'nothing created');
  const redo = startRedo(data, 'r2', now);
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['r2', 'started'], ['r1', 'due'], ['r3', 'due']]);
  before = structuredClone(data);
  assert.throws(() => startRedo(data, 'r4', now), {status: 409});
  assert.deepEqual(data, before, 'still nothing created');
  data.records[redo.id].status = 'completed';
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['r1', 'due'], ['r3', 'due'], ['r4', 'due']]);
  assert.equal(startRedo(data, 'r4', now).redoOrigin.recordId, 'r4');
});

test('the list is per job: three started redos in one job neither hide nor block a due question in another', () => {
  const now = T + 12 * DAY;
  const data = withJob(
    record('a1', {questionId: 'q1', completedAt: iso(T + 1 * DAY)}),
    record('a2', {questionId: 'q2', completedAt: iso(T + 2 * DAY)}),
    record('a3', {questionId: 'q3', completedAt: iso(T + 3 * DAY)}),
    record('b1', {snapshotId: 'job2', questionId: 'q9', completedAt: iso(T + 4 * DAY)}));
  data.snapshots.job2 = {id: 'job2'};
  data.analyses.job2 = {questions: []};
  for (const id of ['a1', 'a2', 'a3']) startedByHand(data, id, `redo-${id}`);
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['a1', 'started'], ['a2', 'started'], ['a3', 'started']]);
  assert.deepEqual(statesOf(dueRedos(data, 'job2', now)), [['b1', 'due']]);
  const redo = startRedo(data, 'b1', now);
  assert.deepEqual(redo.redoOrigin, {recordId: 'b1', attemptId: data.records.b1.attempts.at(-1).id});
  assert.equal(redo.snapshotId, 'job2');
  assert.deepEqual(statesOf(dueRedos(data, 'job2', now)), [['b1', 'started']]);
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['a1', 'started'], ['a2', 'started'], ['a3', 'started']]);
});

// POST /api/records/from-redo (0072). Route tests backdate completedAt with store.transact.
const workspaceOf = async api => (await api('/workspace')).data;
const redosOf = (data, originalId) => Object.values(data.records).filter(r => r.redoOrigin?.recordId === originalId);
const makeStrong = (store, recordId) => store.transact(d => { for (const rating of Object.values(d.records[recordId].attempts.at(-1).feedback.ratings)) rating.level = 3; });
async function dueOriginal(t, provider) {
  const {api, store} = await harness(t, provider);
  const {snapshot, analysis, record} = await setup(api);
  const original = await completeLoop(api, record);
  await backdate(store, record.id, 8);
  return {api, store, snapshot, analysis, record: store.data.records[record.id] && structuredClone(store.data.records[record.id]), original};
}

test('from-redo starts an empty redo of a weak loop completed eight days ago and records the start', async t => {
  const {api, record} = await dueOriginal(t);
  const startedFrom = Date.now();
  const res = await api('/records/from-redo', {recordId: record.id});
  const startedTo = Date.now();
  assert.equal(res.status, 200, res.data?.error);
  const redo = res.data;
  assert.deepEqual(Object.keys(redo).sort(), ['attempts', 'createdAt', 'focusPoint', 'followUps', 'id', 'question', 'redoOrigin', 'snapshotId', 'status']);
  assert.equal(redo.status, 'answer');
  assert.deepEqual(redo.attempts, []);
  assert.deepEqual(redo.followUps, []);
  assert.equal(redo.focusPoint, null);
  assert.equal(redo.snapshotId, record.snapshotId);
  assert.deepEqual(redo.question, record.question);
  assert.deepEqual(redo.redoOrigin, {recordId: record.id, attemptId: record.attempts.at(-1).id});
  const data = await workspaceOf(api);
  assert.deepEqual(Object.keys(data.redoStarts[record.id]).sort(), ['redoRecordId', 'startedAt']);
  assert.equal(data.redoStarts[record.id].redoRecordId, redo.id);
  const startedAt = data.redoStarts[record.id].startedAt;
  assert.equal(new Date(Date.parse(startedAt)).toISOString(), startedAt);
  assert.ok(Date.parse(startedAt) >= startedFrom && Date.parse(startedAt) <= startedTo, 'startedAt is the time of the request');
});

test('from-redo is idempotent: repeated and concurrent starts give one redo and keep the first start time', async t => {
  const {api, record} = await dueOriginal(t);
  const first = (await api('/records/from-redo', {recordId: record.id})).data;
  const startedAt = (await workspaceOf(api)).redoStarts[record.id].startedAt;
  const second = await api('/records/from-redo', {recordId: record.id});
  assert.equal(second.status, 200);
  assert.equal(second.data.id, first.id);
  const both = await Promise.all([api('/records/from-redo', {recordId: record.id}), api('/records/from-redo', {recordId: record.id})]);
  assert.deepEqual(both.map(res => [res.status, res.data.id]), [[200, first.id], [200, first.id]]);
  let data = await workspaceOf(api);
  assert.equal(redosOf(data, record.id).length, 1);
  assert.equal(data.redoStarts[record.id].startedAt, startedAt);
  await completeLoop(api, first);
  const afterCompletion = await api('/records/from-redo', {recordId: record.id});
  assert.equal(afterCompletion.status, 200);
  assert.equal(afterCompletion.data.id, first.id);
  assert.equal(afterCompletion.data.status, 'completed');
  data = await workspaceOf(api);
  assert.equal(redosOf(data, record.id).length, 1);
  assert.equal(data.redoStarts[record.id].startedAt, startedAt);
});

test('two from-redo requests sent together on a fresh original create one redo', async t => {
  const {api, record} = await dueOriginal(t);
  const both = await Promise.all([api('/records/from-redo', {recordId: record.id}), api('/records/from-redo', {recordId: record.id})]);
  assert.deepEqual(both.map(res => res.status), [200, 200]);
  assert.equal(both[0].data.id, both[1].data.id);
  const data = await workspaceOf(api);
  assert.equal(redosOf(data, record.id).length, 1);
  assert.equal(Object.keys(data.redoStarts).length, 1);
});

test('from-redo refuses a non-candidate with 409 and creates nothing', async t => {
  const cases = {
    'a strong original': async ({store, record}) => { await makeStrong(store, record.id); return record.id; },
    'a weak original completed six days ago': async ({store, record}) => { await backdate(store, record.id, 6); return record.id; },
    'a weak original completed 31 days ago': async ({store, record}) => { await backdate(store, record.id, 31); return record.id; },
    'a record that is not completed': async ({api, snapshot, record}) => {
      const open = (await api('/records', {snapshotId: snapshot.id, questionId: record.question.id})).data;
      assert.equal((await api(`/records/${open.id}/attempts`, {transcript: 'I compared two designs.'})).status, 200);
      assert.equal((await api(`/records/${open.id}/feedback`, {})).status, 200);
      return open.id;
    },
    'a weak original superseded by a newer strong record': async ({api, store, snapshot, record}) => {
      await backdate(store, record.id, 9);
      const newer = (await api('/records', {snapshotId: snapshot.id, questionId: record.question.id})).data;
      await completeLoop(api, newer);
      await makeStrong(store, newer.id);
      await backdate(store, newer.id, 8);
      return record.id;
    },
    'a record that is itself a redo': async ({api, store, record}) => {
      const redo = (await api('/records/from-redo', {recordId: record.id})).data;
      await completeLoop(api, redo);
      await backdate(store, redo.id, 8);
      return redo.id;
    },
    'a Common Question record': async ({api, store, snapshot}) => {
      const common = (await api('/records', {snapshotId: snapshot.id, questionId: 'self-introduction'})).data;
      assert.equal(common.question.source, 'common');
      await completeLoop(api, common);
      await backdate(store, common.id, 8);
      return common.id;
    }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const fixture = await dueOriginal(t);
    const target = await arrange(fixture);
    const before = await workspaceOf(fixture.api);
    const res = await fixture.api('/records/from-redo', {recordId: target});
    assert.equal(res.status, 409, name);
    assert.ok(!res.data.error.includes(before.records[target].question.text), `${name}: the error names no content`);
    const after = await workspaceOf(fixture.api);
    assert.equal(Object.keys(after.records).length, Object.keys(before.records).length, `${name}: no record created`);
    assert.deepEqual(after.redoStarts, before.redoStarts, `${name}: redoStarts unchanged`);
  }
});

test('from-redo answers 404 Not found for an unknown, missing or non-string recordId', async t => {
  const {api} = await dueOriginal(t);
  const before = await workspaceOf(api);
  for (const input of [{recordId: 'no-such-record'}, {}, {recordId: 42}, {recordId: ['x']}, {recordId: null}]) {
    const res = await api('/records/from-redo', input);
    assert.equal(res.status, 404, JSON.stringify(input));
    assert.equal(res.data.error, 'Not found');
  }
  assert.deepEqual(await workspaceOf(api), before);
});

test('starting a redo leaves the original and every other record unchanged', async t => {
  const {api, store, snapshot, analysis, record} = await dueOriginal(t);
  const other = analysis.questions.find(q => q.source !== 'common' && q.id !== record.question.id);
  const open = (await api('/records', {snapshotId: snapshot.id, questionId: other.id})).data;
  const second = (await api('/records', {snapshotId: snapshot.id, questionId: other.id})).data;
  await completeLoop(api, second);
  await backdate(store, second.id, 3);
  const before = (await workspaceOf(api)).records;
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  const after = (await workspaceOf(api)).records;
  assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before), redo.id].sort());
  for (const id of [record.id, open.id, second.id]) assert.deepEqual(after[id], before[id]);
});

test('from-redo is routed ahead of the record matcher, beside from-focus, and the redo is readable', async t => {
  const {api, record} = await dueOriginal(t);
  const redo = await api('/records/from-redo', {recordId: record.id});
  assert.equal(redo.status, 200);
  assert.equal(redo.data.redoOrigin.recordId, record.id);
  const focus = await api('/records/from-focus', {recordId: record.id});
  assert.equal(focus.status, 200, focus.data?.error);
  assert.equal(focus.data.focusOrigin.recordId, record.id);
  const read = await api(`/records/${redo.data.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.data, redo.data);
});

test('the redo first attempt is rated without previousAttempt, and its revision only with the redo first attempt', async t => {
  const calls = [];
  const fake = new FakeLanguageModel();
  const scripted = new Proxy(fake, {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (property === 'feedback') return input => { calls.push(structuredClone({previousAttempt: input.previousAttempt})); return value.call(target, input); };
    return typeof value === 'function' ? value.bind(target) : value;
  }});
  const {api, record} = await dueOriginal(t, scripted);
  const originalAttemptIds = record.attempts.map(a => a.id);
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  calls.length = 0;
  assert.equal((await api(`/records/${redo.id}/attempts`, {transcript: 'I compared two designs and chose the simpler one.'})).status, 200);
  assert.equal((await api(`/records/${redo.id}/feedback`, {})).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].previousAttempt, undefined);
  const first = (await api(`/records/${redo.id}`)).data.attempts[0];
  calls.length = 0;
  assert.equal((await api(`/records/${redo.id}/attempts`, {transcript: 'I compared two designs, measured latency and chose the simpler one.'})).status, 200);
  assert.equal((await api(`/records/${redo.id}/feedback`, {})).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].previousAttempt.id, first.id);
  assert.ok(!originalAttemptIds.includes(calls[0].previousAttempt.id));
});

test('the job analysis lists a started redo as started, past 30 days, until the redo is completed', async t => {
  const {api, store, snapshot, record} = await dueOriginal(t);
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  let items = (await analysisOf(api, snapshot)).data.dueRedos;
  assert.deepEqual(items.map(item => [item.recordId, item.state, item.redoRecordId]), [[record.id, 'started', redo.id]]);
  await backdate(store, record.id, 40);
  items = (await analysisOf(api, snapshot)).data.dueRedos;
  assert.deepEqual(items.map(item => [item.recordId, item.state, item.redoRecordId]), [[record.id, 'started', redo.id]]);
  await completeLoop(api, redo);
  assert.deepEqual((await analysisOf(api, snapshot)).data.dueRedos, []);
});

test('a completed redo never becomes a candidate, and a second start of its original returns the same redo', async t => {
  const {api, store, snapshot, record} = await dueOriginal(t);
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  await completeLoop(api, redo);
  await backdate(store, redo.id, 8);
  assert.deepEqual((await analysisOf(api, snapshot)).data.dueRedos, []);
  assert.equal((await api('/records/from-redo', {recordId: redo.id})).status, 409);
  const again = await api('/records/from-redo', {recordId: record.id});
  assert.equal(again.status, 200);
  assert.equal(again.data.id, redo.id);
  assert.equal(redosOf(await workspaceOf(api), record.id).length, 1);
});

test('starting a redo calls no language model', async t => {
  let calls = 0;
  const counted = new Proxy(new FakeLanguageModel(), {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? (...args) => { calls++; return value.apply(target, args); } : value;
  }});
  const {api, record} = await dueOriginal(t, counted);
  assert.ok(calls > 0, 'the wrapper counts model calls');
  calls = 0;
  for (let i = 0; i < 3; i++) assert.equal((await api('/records/from-redo', {recordId: record.id})).status, 200);
  assert.equal((await api('/records/from-redo', {recordId: 'missing'})).status, 404);
  assert.equal(calls, 0);
});

// Deletion (0072): removeRecord calls unlinkRedo for the deleted record id.
test('unlinkRedo forgets a deleted original: its start goes, an empty redoStarts goes, and its redo loses redoOrigin only', () => {
  const data = withJob(record('r1'), record('r2', {questionId: 'q2'}));
  const redo1 = startRedo(data, 'r1', T + 8 * DAY);
  const redo2 = startRedo(data, 'r2', T + 8 * DAY);
  const keep = structuredClone(data.redoStarts.r2);
  delete data.records.r1;
  unlinkRedo(data, 'r1');
  assert.deepEqual(data.redoStarts, {r2: keep});
  assert.equal(Object.hasOwn(data.records[redo1.id], 'redoOrigin'), false);
  const {redoOrigin, ...rest} = redo1;
  assert.deepEqual(data.records[redo1.id], rest);
  assert.deepEqual(data.records[redo2.id].redoOrigin.recordId, 'r2');
  delete data.records.r2;
  unlinkRedo(data, 'r2');
  assert.equal(Object.hasOwn(data, 'redoStarts'), false);
});

test('unlinkRedo for a deleted redo keeps its original start, and a workspace without redos gains no field', () => {
  const data = withJob(record('r1'));
  const redo = startRedo(data, 'r1', T + 8 * DAY);
  const starts = structuredClone(data.redoStarts);
  delete data.records[redo.id];
  unlinkRedo(data, redo.id);
  assert.deepEqual(data.redoStarts, starts);
  const plain = withJob(record('r1'), record('r2', {questionId: 'q2'}));
  const before = structuredClone(plain);
  delete plain.records.r2; delete before.records.r2;
  unlinkRedo(plain, 'r2');
  assert.deepEqual(plain, before);
});

test('deleting a redo keeps its start, so the original is neither listed nor startable again', async t => {
  const {api, snapshot, record} = await dueOriginal(t);
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  const deleted = await api(`/records/${redo.id}`, undefined, 'DELETE');
  assert.equal(deleted.status, 200);
  const data = await workspaceOf(api);
  assert.equal(data.redoStarts[record.id].redoRecordId, redo.id);
  assert.deepEqual((await analysisOf(api, snapshot)).data.dueRedos, []);
  assert.equal((await api('/records/from-redo', {recordId: record.id})).status, 409);
  assert.equal(Object.keys((await workspaceOf(api)).records).length, Object.keys(data.records).length);
});

test('deleting the original removes its start and leaves the redo an ordinary, readable, deletable record', async t => {
  const {api, record} = await dueOriginal(t);
  const redo = (await api('/records/from-redo', {recordId: record.id})).data;
  await api(`/records/${redo.id}/attempts`, {transcript: 'I compared two designs again.'});
  const before = (await workspaceOf(api)).records[redo.id];
  assert.equal((await api(`/records/${record.id}`, undefined, 'DELETE')).status, 200);
  const data = await workspaceOf(api);
  assert.equal(Object.hasOwn(data, 'redoStarts'), false);
  const after = data.records[redo.id];
  assert.equal(Object.hasOwn(after, 'redoOrigin'), false);
  const {redoOrigin, ...rest} = before;
  assert.deepEqual(after, rest);
  const read = await api(`/records/${redo.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.data, after);
  assert.equal((await api(`/records/${redo.id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await api(`/records/${redo.id}`)).status, 404);
});

test('deleting the job, or all local data, leaves no redoStarts and no redoOrigin', async t => {
  for (const remove of [
    ({api, snapshot}) => api(`/snapshots/${snapshot.id}`, undefined, 'DELETE'),
    ({api}) => api('/workspace/delete', {confirmation: 'DELETE ALL LOCAL DATA'})
  ]) {
    const fixture = await dueOriginal(t);
    const redo = (await fixture.api('/records/from-redo', {recordId: fixture.record.id})).data;
    assert.equal(redo.redoOrigin.recordId, fixture.record.id);
    assert.equal((await remove(fixture)).status, 200);
    const data = await workspaceOf(fixture.api);
    assert.equal(Object.hasOwn(data, 'redoStarts'), false);
    assert.ok(Object.values(data.records).every(r => !Object.hasOwn(r, 'redoOrigin')));
  }
});

test('after its original is deleted, a weak completed former redo is an ordinary candidate', () => {
  const data = withJob(record('r1'));
  const redo = startRedo(data, 'r1', T + 8 * DAY);
  Object.assign(data.records[redo.id], {status: 'completed', completedAt: iso(T + 9 * DAY), focusPoint: 'Explain trade-offs', attempts: [attempt([2, 2, 3, 3], {id: 'redo-a'})]});
  assert.deepEqual(dueRedos(data, 'job1', T + 17 * DAY), [], 'while redoOrigin is present it is never a candidate');
  delete data.records.r1;
  unlinkRedo(data, 'r1');
  assert.deepEqual(dueRedos(data, 'job1', T + 17 * DAY).map(item => [item.recordId, item.state]), [[redo.id, 'due']]);
});

test('a full Mock Session creates no record and no redo start, and an ordinary practice stores no redo fields', async t => {
  const {api} = await harness(t);
  const {snapshot, record} = await setup(api);
  const before = await workspaceOf(api);
  const session = (await api('/mock-sessions', {snapshotId: snapshot.id})).data;
  for (const entry of session.entries) assert.equal((await api(`/mock-sessions/${session.id}/answer`, {entryId: entry.id, transcript: 'I would clarify the goal before deciding.'})).status, 200);
  const summary = await api(`/mock-sessions/${session.id}/summary`, {});
  assert.equal(summary.data.status, 'completed');
  let data = await workspaceOf(api);
  assert.deepEqual(Object.keys(data.records).sort(), Object.keys(before.records).sort());
  assert.equal(Object.hasOwn(data, 'redoStarts'), false);
  await completeLoop(api, record);
  data = await workspaceOf(api);
  assert.equal(Object.hasOwn(data, 'redoStarts'), false);
  assert.ok(Object.values(data.records).every(r => !Object.hasOwn(r, 'redoOrigin')));
  assert.equal(JSON.stringify(data).match(/redoStarts|redoOrigin/g), null);
});

test('from-redo refuses a fourth due question that the analysis does not list, and creates nothing', async t => {
  const {api, store} = await harness(t);
  const {snapshot, analysis, record} = await setup(api);
  const others = analysis.questions.filter(q => q.source !== 'common' && q.id !== record.question.id).slice(0, 3);
  assert.equal(others.length, 3);
  const records = [record];
  for (const question of others) records.push((await api('/records', {snapshotId: snapshot.id, questionId: question.id})).data);
  for (const [index, r] of records.entries()) { await completeLoop(api, r); await backdate(store, r.id, 12 - index); }
  const listed = (await analysisOf(api, snapshot)).data.dueRedos.map(item => item.recordId);
  assert.deepEqual(listed, records.slice(0, 3).map(r => r.id));
  const before = await workspaceOf(api);
  const res = await api('/records/from-redo', {recordId: records[3].id});
  assert.equal(res.status, 409);
  const after = await workspaceOf(api);
  assert.equal(Object.keys(after.records).length, Object.keys(before.records).length);
  assert.equal(Object.hasOwn(after, 'redoStarts'), false);
});

// Comparing the redo with the original (0073). Fixtures by hand: each rating carries its
// own quote and reasons so a swapped or mixed-up attempt cannot deep-equal by accident.
const rated = (id, levels, transcript) => ({id, transcript, inputMode: 'text', submittedAt: '2026-10-01T09:00:00.000Z',
  feedback: {ratings: Object.fromEntries(DIMENSIONS.map((d, i) => [d, {level: levels[i], quote: transcript, reason: `${id} ${d}`, reasonZh: `${id} ${d} 中`}])),
    strength: {text: `${id} strength`, textZh: '優點', quote: transcript}, priorityImprovement: {text: `${id} priority`, textZh: '改進', quote: transcript}}});
function comparedPair({redoAttempts} = {}) {
  const data = withJob(record('orig', {attempts: [rated('o1', [3, 3, 3, 3], 'First original answer.'), rated('o2', [2, 2, 2, 2], 'Second original answer.')]}));
  data.records.redo = {id: 'redo', snapshotId: 'job1', question: structuredClone(data.records.orig.question), followUps: [], status: 'revise', createdAt: iso(T + 8 * DAY), focusPoint: null,
    redoOrigin: {recordId: 'orig', attemptId: 'o2'}, attempts: redoAttempts ?? [rated('n1', [3, 2, 4, 1], 'The redo answer, recalled a week later.')]};
  data.redoStarts = {orig: {redoRecordId: 'redo', startedAt: iso(T + 8 * DAY)}};
  return data;
}

test('redoComparison returns the original last attempt, the redo first attempt and per-dimension before and after ratings', () => {
  const data = comparedPair();
  const stored = structuredClone(data);
  const result = redoComparison(data, 'redo');
  assert.deepEqual(Object.keys(result).sort(), ['after', 'before', 'changes']);
  assert.deepEqual(result.before, stored.records.orig.attempts[1]);
  assert.deepEqual(result.after, stored.records.redo.attempts[0]);
  assert.deepEqual(Object.keys(result.changes), ['relevance', 'support', 'structure', 'englishExpression']);
  for (const d of DIMENSIONS) {
    assert.deepEqual(Object.keys(result.changes[d]), ['before', 'after']);
    assert.deepEqual(result.changes[d].before, stored.records.orig.attempts[1].feedback.ratings[d]);
    assert.deepEqual(result.changes[d].after, stored.records.redo.attempts[0].feedback.ratings[d]);
  }
  assert.deepEqual(DIMENSIONS.map(d => [result.changes[d].before.level, result.changes[d].after.level]), [[2, 3], [2, 2], [2, 4], [2, 1]]);
  assert.deepEqual(data, stored, 'nothing is stored or changed');
  result.before.transcript = 'changed';
  result.changes.relevance.after.level = 4;
  assert.deepEqual(data, stored, 'the result is a copy');
});

test('redoComparison keeps the redo first attempt as after when the redo was revised', () => {
  const first = rated('n1', [3, 3, 3, 3], 'The redo answer, recalled a week later.');
  const unrevised = redoComparison(comparedPair({redoAttempts: [first]}), 'redo');
  const revised = redoComparison(comparedPair({redoAttempts: [first, rated('n2', [4, 4, 4, 4], 'The redo revised.')]}), 'redo');
  assert.equal(revised.after.id, 'n1');
  assert.deepEqual(revised, unrevised);
});

test('redoComparison returns the same for a completed redo', () => {
  const data = comparedPair();
  const open = redoComparison(data, 'redo');
  Object.assign(data.records.redo, {status: 'completed', completedAt: iso(T + 9 * DAY), focusPoint: 'Explain trade-offs'});
  assert.deepEqual(redoComparison(data, 'redo'), open);
});

test('redoComparison answers 404 for an unknown or inherited id', () => {
  for (const id of ['missing', '__proto__', 'constructor', 'toString']) assert.throws(() => redoComparison(comparedPair(), id), {status: 404});
  assert.throws(() => redoComparison({}, 'redo'), {status: 404});
});

test('redoComparison refuses with 409, naming no answer content, until the redo first attempt has feedback or when the original is gone', () => {
  const cases = {
    'not a redo': data => data.records.orig,
    'no attempt yet': data => { data.records.redo.attempts = []; return data.records.redo; },
    'first attempt not rated': data => { data.records.redo.attempts[0].feedback = null; return data.records.redo; },
    'redoOrigin cleared': data => { delete data.records.orig; delete data.records.redo.redoOrigin; return data.records.redo; },
    'original missing': data => { delete data.records.orig; return data.records.redo; },
    'original attempt missing': data => { data.records.redo.redoOrigin.attemptId = 'gone'; return data.records.redo; }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const data = comparedPair();
    const content = [...data.records.orig.attempts, ...data.records.redo.attempts].flatMap(a => [a.transcript, ...Object.values(a.feedback.ratings).flatMap(r => [r.quote, r.reason, r.reasonZh])]);
    const target = arrange(data);
    const stored = structuredClone(data);
    let thrown;
    try { redoComparison(data, target.id); } catch (error) { thrown = error; }
    assert.equal(thrown?.status, 409, name);
    for (const text of content) assert.ok(!thrown.message.includes(text) && !thrown.reason.includes(text), `${name}: names no content`);
    assert.deepEqual(data, stored, `${name}: nothing changed`);
  }
});

test('redoComparison marks each change comparable when either attempt has a consensus, as the in-record comparison does', () => {
  const consensus = lowDimension => ({configuredRuns: 3, validRuns: 3, method: 'median',
    dimensions: Object.fromEntries(DIMENSIONS.map(d => [d, d === lowDimension ? {levels: [1, 2, 3], spread: 2, lowConfidence: true} : {levels: [2, 2, 2], spread: 0, lowConfidence: false}]))});
  const plain = redoComparison(comparedPair(), 'redo');
  for (const d of DIMENSIONS) assert.equal(Object.hasOwn(plain.changes[d], 'comparable'), false);
  for (const side of ['before', 'after']) {
    const data = comparedPair();
    (side === 'before' ? data.records.orig.attempts[1] : data.records.redo.attempts[0]).consensus = consensus('structure');
    const result = redoComparison(data, 'redo');
    assert.deepEqual(DIMENSIONS.map(d => result.changes[d].comparable), [true, true, false, true], side);
    assert.deepEqual(result.changes, markComparable(plain.changes, [result.before, result.after]), side);
    assert.deepEqual(side === 'before' ? result.before.consensus : result.after.consensus, consensus('structure'));
  }
  const both = comparedPair();
  both.records.orig.attempts[1].consensus = consensus('relevance');
  both.records.redo.attempts[0].consensus = consensus('englishExpression');
  assert.deepEqual(DIMENSIONS.map(d => redoComparison(both, 'redo').changes[d].comparable), [false, true, true, false]);
});

// GET /api/records/:id/redo-comparison (0073). The demonstration rating model rates every
// dimension from answer length: under 15 words is 2, 15 to 39 words is 3.
const SHORT = 'I built a prototype and compared two designs.';
const SHORT_REVISED = 'I built a prototype, compared two designs and chose one.';
const LONG = 'I built a small prototype, measured latency for both designs, compared the costs and chose the simpler design for the team.';
const LONGER_REVISION = 'I built a small prototype, measured latency and memory for both designs, compared the running costs, and chose the simpler design because the team could operate it.';
async function redoOfTwoAttemptOriginal(t, provider = new DemonstrationRatingModel()) {
  const {api, store, directory} = await harness(t, provider);
  const {snapshot, record} = await setup(api);
  for (const transcript of [SHORT, SHORT_REVISED]) {
    assert.equal((await api(`/records/${record.id}/attempts`, {transcript})).status, 200);
    assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200);
  }
  assert.equal((await api(`/records/${record.id}/complete`, {focusPoint: 'Explain trade-offs'})).status, 200);
  await backdate(store, record.id, 8);
  const started = await api('/records/from-redo', {recordId: record.id});
  assert.equal(started.status, 200, started.data?.error);
  return {api, store, directory, snapshot, original: (await api(`/records/${record.id}`)).data, redo: started.data};
}
async function answerRedo(api, redo, transcript = LONG) {
  assert.equal((await api(`/records/${redo.id}/attempts`, {transcript})).status, 200);
  assert.equal((await api(`/records/${redo.id}/feedback`, {})).status, 200);
  return (await api(`/records/${redo.id}`)).data;
}
const redoComparisonOf = (api, id) => api(`/records/${id}/redo-comparison`);
const keysAtEveryLevel = (value, keys = new Set()) => {
  if (Array.isArray(value)) value.forEach(entry => keysAtEveryLevel(entry, keys));
  else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) { keys.add(key); keysAtEveryLevel(entry, keys); }
  return keys;
};

test('the redo comparison returns the original last attempt, the redo first attempt and each dimension from level 2 to 3', async t => {
  const {api, original, redo} = await redoOfTwoAttemptOriginal(t);
  const answered = await answerRedo(api, redo);
  const res = await redoComparisonOf(api, redo.id);
  assert.equal(res.status, 200, res.data?.error);
  assert.deepEqual(Object.keys(res.data).sort(), ['after', 'before', 'changes']);
  assert.equal(original.attempts.length, 2);
  assert.deepEqual(res.data.before, original.attempts[1]);
  assert.equal(res.data.before.transcript, SHORT_REVISED);
  assert.deepEqual(res.data.after, answered.attempts[0]);
  assert.equal(res.data.after.transcript, LONG);
  assert.deepEqual(Object.keys(res.data.changes), ['relevance', 'support', 'structure', 'englishExpression']);
  for (const d of DIMENSIONS) {
    assert.deepEqual(Object.keys(res.data.changes[d]), ['before', 'after']);
    assert.deepEqual(Object.keys(res.data.changes[d]).sort(), Object.keys(original.comparison.changes[d]).sort(), 'same keys as the in-record comparison');
    assert.deepEqual(res.data.changes[d].before, original.attempts[1].feedback.ratings[d]);
    assert.deepEqual(res.data.changes[d].after, answered.attempts[0].feedback.ratings[d]);
    assert.deepEqual(Object.keys(res.data.changes[d].before).sort(), ['level', 'quote', 'reason', 'reasonZh']);
    assert.equal(res.data.changes[d].before.level, 2);
    assert.equal(res.data.changes[d].after.level, 3);
  }
});

test('the redo comparison is 409, naming nothing of the original, until the redo first attempt has feedback', async t => {
  const {api, original, redo} = await redoOfTwoAttemptOriginal(t);
  const content = [...new Set(original.attempts.flatMap(a => [a.transcript, ...Object.values(a.feedback.ratings).map(r => r.quote)]))];
  assert.deepEqual(content, [SHORT, SHORT_REVISED]);
  const refusals = [await redoComparisonOf(api, redo.id)];
  assert.equal((await api(`/records/${redo.id}/attempts`, {transcript: LONG})).status, 200);
  assert.equal((await api(`/records/${redo.id}`)).data.attempts[0].feedback, null);
  refusals.push(await redoComparisonOf(api, redo.id));
  for (const refusal of refusals) {
    assert.equal(refusal.status, 409);
    for (const text of content) assert.ok(!JSON.stringify(refusal.data).includes(text));
  }
  assert.equal((await api(`/records/${redo.id}/feedback`, {})).status, 200);
  assert.equal((await redoComparisonOf(api, redo.id)).status, 200);
});

test('a revised redo still compares its first attempt, and a completed redo returns the same body', async t => {
  const {api, redo} = await redoOfTwoAttemptOriginal(t);
  const first = (await answerRedo(api, redo)).attempts[0];
  const unrevised = (await redoComparisonOf(api, redo.id)).data;
  const revised = await answerRedo(api, redo, LONGER_REVISION);
  assert.equal(revised.attempts.length, 2);
  assert.notDeepEqual(revised.attempts[1].feedback.ratings, first.feedback.ratings);
  const afterRevision = await redoComparisonOf(api, redo.id);
  assert.equal(afterRevision.status, 200);
  assert.equal(afterRevision.data.after.id, first.id);
  assert.deepEqual(afterRevision.data, unrevised);
  const completed = await api(`/records/${redo.id}/complete`, {focusPoint: 'Explain trade-offs'});
  assert.equal(completed.data.status, 'completed');
  const afterCompletion = await redoComparisonOf(api, redo.id);
  assert.equal(afterCompletion.status, 200);
  assert.deepEqual(afterCompletion.data, unrevised);
});

test('the redo comparison is 409 for an ordinary record, a lost original attempt or a deleted original, and 404 for an unknown id', async t => {
  const {api, store, snapshot, original, redo} = await redoOfTwoAttemptOriginal(t);
  await answerRedo(api, redo);
  assert.equal((await redoComparisonOf(api, original.id)).status, 409);
  const open = (await api('/records', {snapshotId: snapshot.id, questionId: original.question.id})).data;
  assert.equal((await redoComparisonOf(api, open.id)).status, 409);
  assert.equal((await redoComparisonOf(api, 'missing')).status, 404);
  await store.transact(d => { d.records[redo.id].redoOrigin.attemptId = 'no-such-attempt'; });
  assert.equal((await redoComparisonOf(api, redo.id)).status, 409);
  await store.transact(d => { d.records[redo.id].redoOrigin.attemptId = original.attempts[1].id; });
  assert.equal((await redoComparisonOf(api, redo.id)).status, 200);
  assert.equal((await api(`/records/${original.id}`, undefined, 'DELETE')).status, 200);
  assert.equal(Object.hasOwn((await api(`/records/${redo.id}`)).data, 'redoOrigin'), false);
  assert.equal((await redoComparisonOf(api, redo.id)).status, 409);
});

test('a stored consensus marks each redo change comparable exactly as markComparable does', async t => {
  const {api, store, original, redo} = await redoOfTwoAttemptOriginal(t);
  await answerRedo(api, redo);
  const plain = (await redoComparisonOf(api, redo.id)).data;
  for (const d of DIMENSIONS) assert.equal(Object.hasOwn(plain.changes[d], 'comparable'), false);
  const consensus = {configuredRuns: 3, validRuns: 3, method: 'median',
    dimensions: Object.fromEntries(DIMENSIONS.map(d => [d, d === 'support' ? {levels: [1, 2, 3], spread: 2, lowConfidence: true} : {levels: [2, 2, 2], spread: 0, lowConfidence: false}]))};
  await store.transact(d => { d.records[original.id].attempts[1].consensus = consensus; });
  const marked = await redoComparisonOf(api, redo.id);
  assert.equal(marked.status, 200);
  assert.deepEqual(DIMENSIONS.map(d => marked.data.changes[d].comparable), [true, false, true, true]);
  assert.deepEqual(marked.data.changes, markComparable(plain.changes, [marked.data.before, marked.data.after]));
  assert.deepEqual(marked.data.before.consensus, consensus);
  const banned = ['overall', 'average', 'readiness', 'score', 'total', 'delta', 'change'];
  for (const body of [plain, marked.data]) {
    const keys = keysAtEveryLevel(body);
    assert.ok(keys.has('level') && keys.has('quote'), 'the walk reaches the ratings');
    for (const key of banned) assert.equal(keys.has(key), false, `no ${key} key`);
  }
});

test('reading the redo comparison five times changes no byte of the workspace and calls no language model', async t => {
  let calls = 0;
  const counted = new Proxy(new DemonstrationRatingModel(), {get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? (...args) => { calls++; return value.apply(target, args); } : value;
  }});
  const {api, directory, original, redo} = await redoOfTwoAttemptOriginal(t, counted);
  await answerRedo(api, redo);
  assert.ok(calls > 0, 'the wrapper counts model calls');
  calls = 0;
  const file = join(directory, 'workspace.json');
  const digest = async () => createHash('sha256').update(await readFile(file)).digest('hex');
  const before = await digest();
  for (let i = 0; i < 5; i++) assert.equal((await redoComparisonOf(api, redo.id)).status, 200);
  assert.equal((await redoComparisonOf(api, original.id)).status, 409);
  assert.equal((await redoComparisonOf(api, 'missing')).status, 404);
  assert.equal(await digest(), before);
  assert.deepEqual((await api(`/records/${original.id}`)).data, original);
  assert.equal(calls, 0);
});

test('only GET reads the redo comparison: POST and DELETE give 404 and delete nothing, and the in-record comparison is unchanged', async t => {
  const {api, original, redo} = await redoOfTwoAttemptOriginal(t);
  await answerRedo(api, redo);
  const comparison = await api(`/records/${original.id}/comparison`);
  assert.equal(comparison.status, 200);
  assert.deepEqual(comparison.data, {...original.comparison, attempts: original.attempts});
  const records = (await workspaceOf(api)).records;
  assert.equal((await api(`/records/${redo.id}/redo-comparison`, {})).status, 404);
  assert.equal((await api(`/records/${redo.id}/redo-comparison`, undefined, 'DELETE')).status, 404);
  assert.equal((await api(`/records/${original.id}/redo-comparison`, undefined, 'DELETE')).status, 404);
  assert.deepEqual((await workspaceOf(api)).records, records);
  assert.equal((await redoComparisonOf(api, redo.id)).status, 200);
  assert.deepEqual((await api(`/records/${original.id}/comparison`)).data, comparison.data);
});

test('the redo comparison reads the original named by redoOrigin, not an older record of the same question', () => {
  const now = T + 10 * DAY;
  const data = withJob(
    record('older', {questionId: 'q1', completedAt: iso(T), attempts: [rated('older-a', [2, 2, 2, 2], 'The older answer to the same question.')]}),
    record('newer', {questionId: 'q1', completedAt: iso(T + DAY), attempts: [rated('newer-a1', [3, 3, 3, 3], 'The newer first answer.'), rated('newer-a2', [2, 2, 2, 2], 'The newer revised answer.')]}));
  assert.deepEqual(statesOf(dueRedos(data, 'job1', now)), [['newer', 'due']]);
  const redo = startRedo(data, 'newer', now);
  data.records[redo.id].attempts = [rated('redo-a', [3, 3, 3, 3], 'The redo answer, recalled later.')];
  const result = redoComparison(data, redo.id);
  assert.deepEqual(result.before, data.records.newer.attempts[1]);
  assert.equal(result.before.transcript, 'The newer revised answer.');
  assert.notEqual(result.before.transcript, data.records.older.attempts[0].transcript);
});
