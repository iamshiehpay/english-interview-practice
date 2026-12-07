import {test} from 'node:test';
import assert from 'node:assert/strict';
import {REDO_TUNING, dueRedos} from '../src/spaced-redo.js';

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
