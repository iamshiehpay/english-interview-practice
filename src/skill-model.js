import {categories, dimensions} from './domain.js';

// Derived on read from completed Practice Records, never stored: a stored estimate
// would outlive deleted evidence. Each cell keeps one category and one dimension
// apart; there is no overall, averaged or readiness score (ADR 0006).
export const SKILL_TUNING = Object.freeze({recencyDecay: 0.8, promptedWeight: 0.5, lowConfidenceWeight: 0.5, minEvidence: 2, changeWindow: 2, changeThreshold: 0.5, seriesLimit: 12});

const validLevel = level => Number.isInteger(level) && level >= 1 && level <= 4;
const round2 = value => Math.round(value * 100) / 100 || 0; // `|| 0` turns -0 into 0
const timeOf = attempt => {
  const time = Date.parse(attempt.submittedAt || attempt.completedAt);
  return Number.isNaN(time) ? -Infinity : time;
};

export function isWeak(levels) {
  return levels.some(level => level === 1) || levels.filter(level => level <= 2).length >= 2;
}

// A rated attempt is the first Answer Attempt of a completed record, with four valid
// levels. A revision is written after the learner read the feedback, so it is not an
// independent answer and is never read, even when the first attempt is unrated.
// Follow-up answers, Mock Session entries and unfinished records are never read.
// Newest first; among equal times the record stored later is the newer, and attempts
// with no usable time sort as oldest. Internally each also carries `lowConfidence`, one
// flag per dimension in `dimensions` order, from the consensus src/grading.js stores.
function countedAttempts(data) {
  const rated = [];
  for (const record of Object.values(data?.records || {})) {
    if (record?.status !== 'completed' || !Array.isArray(record.attempts) || !categories.includes(record.question?.category)) continue;
    const attempt = record.attempts[0];
    const levels = dimensions.map(dimension => attempt?.feedback?.ratings?.[dimension]?.level);
    if (!levels.every(validLevel)) continue;
    rated.push({recordId: record.id, attemptId: attempt.id, category: record.question.category, submittedAt: attempt.submittedAt ?? null, completedAt: record.completedAt ?? null, independence: attempt.independence === 'prompted' ? 'prompted' : 'independent', levels, lowConfidence: dimensions.map(dimension => attempt.consensus?.dimensions?.[dimension]?.lowConfidence === true)});
  }
  // Reversed storage order plus a stable sort that treats equal times as ties.
  return rated.reverse().sort((a, b) => timeOf(a) === timeOf(b) ? 0 : timeOf(b) > timeOf(a) ? 1 : -1);
}

export function ratedAttempts(data) {
  return countedAttempts(data).map(({lowConfidence, ...attempt}) => attempt);
}

export function categoryAttempts(data, category) {
  return ratedAttempts(data).filter(attempt => attempt.category === category);
}

function weightedMean(entries) {
  if (entries.length < SKILL_TUNING.minEvidence) return null;
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  return entries.reduce((sum, entry) => sum + entry.weight * entry.level, 0) / total;
}

function cellView(category, dimension, attempts) {
  const index = dimensions.indexOf(dimension);
  const entries = attempts.map((attempt, rank) => ({attempt, level: attempt.levels[index], weight: SKILL_TUNING.recencyDecay ** rank * (attempt.independence === 'prompted' ? SKILL_TUNING.promptedWeight : 1) * (attempt.lowConfidence[index] ? SKILL_TUNING.lowConfidenceWeight : 1)}));
  const estimate = weightedMean(entries);
  const previousEstimate = weightedMean(entries.slice(SKILL_TUNING.changeWindow));
  const change = estimate === null || previousEstimate === null ? null : estimate - previousEstimate;
  const trend = change === null ? null : change >= SKILL_TUNING.changeThreshold ? 'up' : change <= -SKILL_TUNING.changeThreshold ? 'down' : 'flat';
  const series = entries.slice(0, SKILL_TUNING.seriesLimit).reverse().map(({attempt, level}) => ({attemptId: attempt.attemptId, recordId: attempt.recordId, submittedAt: attempt.submittedAt, level, independence: attempt.independence}));
  return {category, dimension, attemptCount: attempts.length, promptedCount: attempts.filter(attempt => attempt.independence === 'prompted').length, lowConfidenceCount: attempts.filter(attempt => attempt.lowConfidence[index]).length, estimate: estimate === null ? null : round2(estimate), previousEstimate: previousEstimate === null ? null : round2(previousEstimate), change: change === null ? null : round2(change), trend, series};
}

export function skillModelView(data) {
  const attempts = countedAttempts(data);
  return {tuning: SKILL_TUNING, cells: categories.flatMap(category => {
    const inCategory = attempts.filter(attempt => attempt.category === category);
    return dimensions.map(dimension => cellView(category, dimension, inCategory));
  })};
}
