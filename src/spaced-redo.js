import {dimensions} from './domain.js';
import {isWeak} from './skill-model.js';

// Spaced redo: which weakly answered job questions are due to be answered again.
// Derived on read from stored timestamps and ratings, never stored. Pure: no I/O, no
// model call and no clock; the caller passes `now` (epoch milliseconds). Local-first,
// so nothing notifies: a due redo is listed when the learner opens the job (ADR 0008).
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

// RedoItem[] for one job at `now`: each question's most recent readable record (equal
// times: the one stored later) when its last attempt is weak and no redo was started
// for it, listed from completion + delayDays to completion + lookbackDays, both
// inclusive. Earliest due first (ties: storage order), at most maxListed.
export function dueRedos(data, snapshotId, now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('dueRedos needs now as finite epoch milliseconds');
  const latest = new Map();
  Object.values(data?.records || {}).forEach((record, order) => {
    const entry = readable(record, snapshotId);
    if (!entry) return;
    const current = latest.get(entry.record.question.id);
    if (!current || entry.completed >= current.completed) latest.set(entry.record.question.id, {...entry, order});
  });
  const starts = data?.redoStarts;
  const started = id => starts !== null && typeof starts === 'object' && Object.hasOwn(starts, id);
  const items = [];
  for (const {record, completed, levels, order} of latest.values()) {
    if (!isWeak(levels) || started(record.id)) continue;
    const dueAt = completed + REDO_TUNING.delayDays * DAY_MS;
    if (now < dueAt || now > completed + REDO_TUNING.lookbackDays * DAY_MS) continue;
    items.push({order, dueAt, item: {state: 'due', recordId: record.id, redoRecordId: null, questionId: record.question.id, questionText: record.question.text,
      completedAt: record.completedAt, dueAt: new Date(dueAt).toISOString(), weakDimensions: dimensions.filter((dimension, index) => levels[index] <= 2)}});
  }
  return items.sort((a, b) => a.dueAt - b.dueAt || a.order - b.order).slice(0, REDO_TUNING.maxListed).map(entry => entry.item);
}
