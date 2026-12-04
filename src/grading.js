import {dimensions} from './domain.js';
// Grader stability: one Feedback Report can be rated by several independent rating
// runs, and each dimension keeps the median of their levels. This makes a rating more
// repeatable; it does not make it more accurate, since every run shares the same bias.
// A spread at or above LOW_CONFIDENCE_SPREAD marks the dimension low-confidence. The
// threshold is a starting value, not a validated one; changing it is Ask-first.
export const LOW_CONFIDENCE_SPREAD = 2;
// Sorted ascending, the middle level; with an even count, the lower of the two middles.
export function median(levels) {
  const sorted = [...levels].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}
export const spread = levels => Math.max(...levels) - Math.min(...levels);
export const lowConfidence = levels => spread(levels) >= LOW_CONFIDENCE_SPREAD;
// The rating-run counts a server may be configured with (COACH_GRADING_RUNS).
export const GRADING_RUN_COUNTS = [1, 3, 5];
// Combines valid Feedback Report rating runs (each already accepted by validateFeedback)
// into one report and its consensus. A dimension's quote, reason and reasonZh are taken
// together from the first run rated at the stored level, so a bilingual pair never
// mixes runs and the quote always supports the stored level; strength and priority
// improvement come from the first run. `feedback` keeps its exact contract shape.
export function aggregateFeedback(runs, configuredRuns = runs.length) {
  const ratings = {}, consensus = {};
  for (const name of dimensions) {
    const levels = runs.map(run => run.ratings[name].level), level = median(levels);
    ratings[name] = structuredClone(runs.find(run => run.ratings[name].level === level).ratings[name]);
    consensus[name] = {levels, spread: spread(levels), lowConfidence: lowConfidence(levels)};
  }
  return {
    feedback: {ratings, strength: structuredClone(runs[0].strength), priorityImprovement: structuredClone(runs[0].priorityImprovement)},
    consensus: {configuredRuns, validRuns: runs.length, method: 'median', dimensions: consensus}
  };
}
