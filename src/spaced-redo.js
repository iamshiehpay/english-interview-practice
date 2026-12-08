import {randomUUID} from 'node:crypto';
import {dimensions, nonempty, requireValue} from './domain.js';
import {isWeak} from './skill-model.js';
import {markComparable} from './grading.js';

// Spaced redo: which weakly answered job questions are due to be answered again.
// Which questions are due is derived on read from stored timestamps and ratings, never
// stored; only a started redo is written (startRedo adds the redo record and its
// redoStarts entry, unlinkRedo drops the start and the link), always to the data the
// caller passes in.
// No I/O, no model call and no clock; the caller passes `now` (epoch milliseconds).
// Local-first, so nothing notifies: a due redo is listed when the learner opens the job
// (ADR 0008).
export const REDO_TUNING = Object.freeze({delayDays: 7, lookbackDays: 30, maxListed: 3});

const DAY_MS = 24 * 60 * 60 * 1000;
const validLevel = level => Number.isInteger(level) && level >= 1 && level <= 4;

// The four levels of the record's LAST attempt, in `dimensions` order, or null when any
// is missing or out of range. src/skill-model.js counts only the first attempt; here a
// learner who revised a weak answer into a strong one has nothing left to redo.
function lastLevels(record) {
  if (!Array.isArray(record.attempts)) return null;
  const ratings = record.attempts.at(-1)?.feedback?.ratings;
  const levels = dimensions.map(dimension => ratings?.[dimension]?.level);
  return levels.every(validLevel) ? levels : null;
}

// A completed, rated, non-redo record of a job-grounded question in this job, with a
// parseable completion time. Anything else is skipped, never an error, and a skipped
// record never supersedes another.
function readable(record, snapshotId) {
  if (record?.snapshotId !== snapshotId || record.status !== 'completed' || record.redoOrigin != null) return null;
  const question = record.question;
  if (!question || typeof question.id !== 'string' || question.source === 'common') return null;
  const completed = typeof record.completedAt === 'string' ? Date.parse(record.completedAt) : NaN;
  if (Number.isNaN(completed)) return null;
  const levels = lastLevels(record);
  return levels && {record, completed, levels};
}

const isObject = value => value !== null && typeof value === 'object';
const ownEntry = (held, id) => isObject(held) && Object.hasOwn(held, id) ? held[id] : undefined;

// The redo record of a started original, or undefined when the start is missing or its
// redo record was deleted.
function startedRedo(data, recordId) {
  const start = ownEntry(data?.redoStarts, recordId);
  return isObject(start) ? ownEntry(data?.records, start.redoRecordId) : undefined;
}

const itemOf = (state, record, completed, levels, redoRecordId) => ({state, recordId: record.id, redoRecordId, questionId: record.question.id, questionText: record.question.text,
  completedAt: record.completedAt, dueAt: new Date(completed + REDO_TUNING.delayDays * DAY_MS).toISOString(), weakDimensions: dimensions.filter((dimension, index) => levels[index] <= 2)});

// Every RedoItem for one job at `now`, as {started, due}, each earliest due first (ties:
// storage order). Due: each question's most recent readable record (equal times: the
// one stored later) when its last attempt is weak and no redo was started for it, listed
// from completion + delayDays to completion + lookbackDays, both inclusive. Started: a
// readable original whose redo record exists and is not completed, with no end; a start
// whose redo record is gone lists nothing, and that original is never due again.
function redoItems(data, snapshotId, now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('dueRedos needs now as finite epoch milliseconds');
  const latest = new Map(), started = [], due = [];
  Object.values(data?.records || {}).forEach((record, order) => {
    const entry = readable(record, snapshotId);
    if (!entry) return;
    const redo = startedRedo(data, record.id);
    if (isObject(redo) && redo.status !== 'completed') started.push({order, dueAt: entry.completed + REDO_TUNING.delayDays * DAY_MS, item: itemOf('started', record, entry.completed, entry.levels, redo.id)});
    const current = latest.get(entry.record.question.id);
    if (!current || entry.completed >= current.completed) latest.set(entry.record.question.id, {...entry, order});
  });
  const starts = data?.redoStarts;
  const hasStart = id => isObject(starts) && Object.hasOwn(starts, id);
  for (const {record, completed, levels, order} of latest.values()) {
    if (!isWeak(levels) || hasStart(record.id)) continue;
    const dueAt = completed + REDO_TUNING.delayDays * DAY_MS;
    if (now < dueAt || now > completed + REDO_TUNING.lookbackDays * DAY_MS) continue;
    due.push({order, dueAt, item: itemOf('due', record, completed, levels, null)});
  }
  const sorted = entries => entries.sort((a, b) => a.dueAt - b.dueAt || a.order - b.order).map(entry => entry.item);
  return {started: sorted(started), due: sorted(due)};
}

// RedoItem[] for one job at `now`: every started item, never cut, then due items up to
// maxListed items in total (none when the started items alone reach it).
export function dueRedos(data, snapshotId, now) {
  const {started, due} = redoItems(data, snapshotId, now);
  return [...started, ...due.slice(0, Math.max(0, REDO_TUNING.maxListed - started.length))];
}

// Starts the redo of `recordId` inside a transaction on `d` and returns the redo record.
// A start whose redo record still exists returns that record unchanged, completed or not,
// so one original has at most one redo. Otherwise the original must be listed as due by
// dueRedos at `now`, in the visible list (a due question cut from it waits), and be
// completed with a Focus Point, and its job and analysis must still exist. The redo copies the original's stored question and nothing
// else; the original is never changed.
export function startRedo(d, recordId, now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('startRedo needs now as finite epoch milliseconds');
  const existing = startedRedo(d, recordId);
  if (isObject(existing)) return existing;
  const original = ownEntry(d.records, recordId);
  const due = isObject(original) && nonempty(original.focusPoint) && dueRedos(d, original.snapshotId, now).some(item => item.state === 'due' && item.recordId === recordId);
  requireValue(due, 'This practice is not due for a redo', 409);
  requireValue(ownEntry(d.snapshots, original.snapshotId) && ownEntry(d.analyses, original.snapshotId), 'Job Snapshot changed or was deleted', 409);
  const redo = {id: randomUUID(), snapshotId: original.snapshotId, question: structuredClone(original.question), attempts: [], followUps: [], status: 'answer',
    createdAt: new Date(now).toISOString(), focusPoint: null, redoOrigin: {recordId, attemptId: original.attempts.at(-1).id}};
  d.records[redo.id] = redo;
  if (!isObject(d.redoStarts) || Array.isArray(d.redoStarts)) d.redoStarts = {};
  d.redoStarts[recordId] = {redoRecordId: redo.id, startedAt: new Date(now).toISOString()};
  return redo;
}

// Called by removeRecord when record `recordId` is deleted. Deleting an original drops
// its start, and redoStarts itself once empty, and clears `redoOrigin` on its redo, which
// stays an ordinary Practice Record. Deleting a redo keeps its original's start, so the
// original is never due again.
export function unlinkRedo(data, recordId) {
  if (isObject(data.redoStarts) && Object.hasOwn(data.redoStarts, recordId)) {
    delete data.redoStarts[recordId];
    if (!Object.keys(data.redoStarts).length) delete data.redoStarts;
  }
  for (const record of Object.values(data.records || {})) if (isObject(record) && record.redoOrigin?.recordId === recordId) delete record.redoOrigin;
}

// The redo compared with its original, derived on read from the two stored ratings:
// `before` is the original's attempt named by redoOrigin (its last attempt at the start),
// `after` is the redo's FIRST attempt even once revised, since it measures recall, not
// revision. `changes` has the record.comparison shape; with a consensus on either attempt
// each change is marked comparable or not, as the in-record comparison is. Nothing is
// stored, and the result is a copy. 404 for an unknown id; 409, naming no content, for a
// record that is not a redo, an original or original attempt that is gone, or a redo
// whose first attempt has no feedback yet: this route shows nothing of the original
// before that; the original stays readable through its own record.
export function redoComparison(data, redoRecordId) {
  const redo = ownEntry(data?.records, redoRecordId);
  requireValue(isObject(redo), 'Not found', 404);
  requireValue(isObject(redo.redoOrigin), 'This practice is not a redo', 409);
  const original = ownEntry(data.records, redo.redoOrigin.recordId);
  const before = isObject(original) && Array.isArray(original.attempts) ? original.attempts.find(attempt => isObject(attempt) && attempt.id === redo.redoOrigin.attemptId) : undefined;
  requireValue(isObject(before?.feedback?.ratings), 'The original practice is no longer available', 409);
  const after = Array.isArray(redo.attempts) ? redo.attempts[0] : undefined;
  requireValue(isObject(after?.feedback?.ratings), 'Get feedback on the redo before comparing', 409);
  const changes = Object.fromEntries(dimensions.map(dimension => [dimension, {before: before.feedback.ratings[dimension], after: after.feedback.ratings[dimension]}]));
  const hasConsensus = [before, after].some(attempt => attempt.consensus);
  return structuredClone({before, after, changes: hasConsensus ? markComparable(changes, [before, after]) : changes});
}
