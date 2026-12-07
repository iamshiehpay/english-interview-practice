// Spaced redo: which weakly answered job questions are due to be answered again.
// Derived on read from stored timestamps and ratings, never stored. Pure: no I/O, no
// model call and no clock; the caller passes `now` (epoch milliseconds). Local-first,
// so nothing notifies: a due redo is listed when the learner opens the job (ADR 0008).
export const REDO_TUNING = Object.freeze({delayDays: 7, lookbackDays: 30, maxListed: 3});

export function dueRedos(data, snapshotId, now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('dueRedos needs now as finite epoch milliseconds');
  return [];
}
