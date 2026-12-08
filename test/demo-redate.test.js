import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {redateWorkspace} from '../src/demo-redate.js';

// Issue 0076: each visitor's copy of the demo seed is re-dated at session start.
const seedFile = join(dirname(dirname(fileURLToPath(import.meta.url))), 'demo', 'seed', 'workspace.json');
const DAY = 24 * 60 * 60 * 1000;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function committedSeed() { return JSON.parse(await readFile(seedFile, 'utf8')); }
const newestCompletedAt = data => Math.max(...Object.values(data.records).map(record => Date.parse(record.completedAt)));

// Every [path, key, value] pair whose value is a full ISO time stored under a key ending in At.
function timesOf(value, path = '') {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key.endsWith('At') && typeof child === 'string' && ISO_TIME.test(child) ? [[`${path}/${key}`, key, child]] : []),
    ...timesOf(child, `${path}/${key}`)
  ]);
}

test('re-dating the committed seed moves all 25 stored times, under the five *At keys, by one constant that puts the newest completedAt at the given time', async () => {
  const seed = await committedSeed();
  const now = newestCompletedAt(seed) + 400 * DAY + 12_345;
  const shifted = redateWorkspace(seed, now);
  const before = timesOf(seed), after = timesOf(shifted);
  assert.equal(before.length, 25);
  assert.deepEqual([...new Set(before.map(([, key]) => key))].sort(), ['capturedAt', 'completedAt', 'createdAt', 'submittedAt', 'updatedAt']);
  assert.deepEqual(after.map(([path]) => path), before.map(([path]) => path));
  const deltas = new Set(before.map(([, , value], index) => Date.parse(after[index][2]) - Date.parse(value)));
  assert.equal(deltas.size, 1);
  assert.equal(newestCompletedAt(shifted), now);
  assert.equal(Object.values(shifted.records).map(record => record.completedAt).sort().at(-1), new Date(now).toISOString());
});

test('undoing the shift on the committed seed gives an object deeply equal to the original, and the input is not changed', async () => {
  const seed = await committedSeed();
  const untouched = structuredClone(seed);
  const shifted = redateWorkspace(seed, Date.UTC(2031, 0, 1));
  assert.deepEqual(seed, untouched);
  assert.notDeepEqual(shifted, seed);
  assert.deepEqual(redateWorkspace(shifted, newestCompletedAt(seed)), seed);
});

test('a *At value that is not a full ISO time is left as it is while the full ISO times move', () => {
  const data = {records: {a: {id: 'a', completedAt: '2026-01-10T00:00:00.000Z', createdAt: '2026-01-09T00:00:00.000Z', reviewedAt: 'soon', startedAt: null, endedAt: 5, dayAt: '2026-01-10', badAt: '2026-02-30T00:00:00.000Z', note: '2026-01-01T00:00:00.000Z'}}};
  const shifted = redateWorkspace(data, Date.parse('2026-01-12T00:00:00.000Z'));
  assert.deepEqual(shifted, {records: {a: {id: 'a', completedAt: '2026-01-12T00:00:00.000Z', createdAt: '2026-01-11T00:00:00.000Z', reviewedAt: 'soon', startedAt: null, endedAt: 5, dayAt: '2026-01-10', badAt: '2026-02-30T00:00:00.000Z', note: '2026-01-01T00:00:00.000Z'}}});
});

test('times anywhere in the workspace, including in arrays, move with the newest completedAt of any record', () => {
  const data = {records: {a: {completedAt: '2026-01-01T00:00:00.000Z'}, b: {completedAt: '2026-01-05T00:00:00.000Z', attempts: [{submittedAt: '2026-01-04T00:00:00.000Z'}]}, c: {status: 'answer'}}, resume: {updatedAt: '2025-12-31T00:00:00.000Z'}};
  assert.deepEqual(redateWorkspace(data, Date.parse('2026-01-06T00:00:00.000Z')), {records: {a: {completedAt: '2026-01-02T00:00:00.000Z'}, b: {completedAt: '2026-01-06T00:00:00.000Z', attempts: [{submittedAt: '2026-01-05T00:00:00.000Z'}]}, c: {status: 'answer'}}, resume: {updatedAt: '2026-01-01T00:00:00.000Z'}});
});

test('a workspace that cannot be shifted gives null: not an object, no record with a completedAt, or a now that is not finite or outside the range a date can hold', async () => {
  const seed = await committedSeed();
  for (const data of [null, 42, 'text', [], [{completedAt: '2026-01-01T00:00:00.000Z'}], {}, {records: {}}, {records: {a: {createdAt: '2026-01-01T00:00:00.000Z'}}}, {records: {a: {completedAt: 'soon'}}}, {completedAt: '2026-01-01T00:00:00.000Z', records: {}}]) assert.equal(redateWorkspace(data, Date.UTC(2030, 0, 1)), null, JSON.stringify(data));
  for (const now of [NaN, Infinity, -Infinity, undefined, null, '1767225600000', 1e20, -1e20, 8.64e15 + 1]) assert.equal(redateWorkspace(seed, now), null, String(now));
  // The weak answer sits eight days before the newest: with the newest on 2 January 0000
  // it would move to year -1, which is no longer a full ISO time, so nothing moves.
  assert.equal(redateWorkspace(seed, Date.parse('0000-01-02T00:00:00.000Z')), null);
  assert.equal(newestCompletedAt(redateWorkspace(seed, Date.parse('0000-01-31T00:00:00.000Z'))), Date.parse('0000-01-31T00:00:00.000Z'));
});

test('any finite now that keeps every moved time in range is accepted, including small fake clocks', async () => {
  const seed = await committedSeed();
  for (const now of [0, 1_000, Date.UTC(2099, 11, 31)]) assert.equal(newestCompletedAt(redateWorkspace(seed, now)), now);
});

test('a stored "__proto__" key is copied as a key and never becomes the prototype', () => {
  const data = JSON.parse('{"records":{"a":{"completedAt":"2026-01-01T00:00:00.000Z"}},"__proto__":{"polluted":true}}');
  const shifted = redateWorkspace(data, Date.parse('2026-01-02T00:00:00.000Z'));
  assert.equal(Object.getPrototypeOf(shifted), Object.prototype);
  assert.equal(shifted.polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptor(shifted, '__proto__').value, {polluted: true});
});
