// Simulated candidates: constructed personas that test how the coach handles answers a
// real learner sometimes gives badly. Their transcripts are generated here at run time
// and are never committed as fixtures.
const ANSWER_LIMIT = 100000;

// A fixed-seed generator, so the gibberish answer is identical in every process.
function seededLetters(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}
function gibberish() {
  const next = seededLetters(20261205), words = [];
  for (let i = 0; i < 80; i++) {
    const length = 2 + next() % 8;
    words.push(Array.from({length}, () => String.fromCharCode(97 + next() % 26)).join(''));
  }
  return words.join(' ');
}

// Each persona's expectation (`status`, `providerCalls`) sits next to its constructor.
// `providerCalls` counts model calls on the attempts path, from the answer through its
// Feedback Report: one rating run when the answer is accepted, none when it is refused.
export const constructedPersonas = [
  {persona: 'repeating', construct: () => 'I worked on the project and the project was good. '.repeat(30).trim(), expect: {status: 200, providerCalls: 1}},
  {persona: 'gibberish', construct: gibberish, expect: {status: 200, providerCalls: 1}},
  {persona: 'empty', construct: () => '   \n\t  \n ', expect: {status: 400, providerCalls: 0}},
  {persona: 'far-too-long', construct: () => 'I led the migration and measured the results every week. '.repeat(1800).slice(0, ANSWER_LIMIT + 1), expect: {status: 400, providerCalls: 0}}
];
