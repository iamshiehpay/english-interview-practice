import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FakeLanguageModel} from '../src/providers.js';
import {DemonstrationRatingModel} from '../src/demonstration-rating.js';
import {validateFeedback} from '../src/domain.js';

const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];
const question = {id: 'q1', text: 'Why does this responsibility interest you?', category: 'role-fit'};
// A synthetic answer of exactly `count` whitespace-separated words.
const answerOf = count => Array.from({length: count}, (_, i) => `word${i + 1}`).join(' ');
const levelsOf = feedback => DIMENSIONS.map(d => feedback.ratings[d].level);

test('the demonstration model rates 14, 15, 39 and 40 words as 2, 3, 3 and 4 in every dimension', async () => {
  const model = new DemonstrationRatingModel();
  for (const [words, level] of [[14, 2], [15, 3], [39, 3], [40, 4]]) {
    const feedback = await model.feedback({question, transcript: answerOf(words)});
    assert.deepEqual(levelsOf(feedback), [level, level, level, level], `${words} words`);
  }
});

test('the demonstration model counts words split by any whitespace, not characters', async () => {
  const model = new DemonstrationRatingModel();
  const spaced = `  ${answerOf(14).split(' ').join('\n\t ')}  `;
  assert.deepEqual(levelsOf(await model.feedback({question, transcript: spaced})), [2, 2, 2, 2]);
  const long = Array.from({length: 40}, () => 'a').join('  ');
  assert.deepEqual(levelsOf(await model.feedback({question, transcript: long})), [4, 4, 4, 4]);
});

test('the demonstration model returns byte-identical feedback for the same transcript, and validateFeedback accepts it', async () => {
  for (const words of [3, 20, 75]) {
    const transcript = answerOf(words);
    const first = await new DemonstrationRatingModel().feedback({question, transcript});
    const second = await new DemonstrationRatingModel().feedback({question, transcript});
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    assert.deepEqual(validateFeedback(first, transcript), first);
  }
});

test('the demonstration model quotes the first 160 characters of the transcript, as the fake does', async () => {
  const transcript = answerOf(60);
  const feedback = await new DemonstrationRatingModel().feedback({question, transcript});
  for (const d of DIMENSIONS) assert.equal(feedback.ratings[d].quote, transcript.slice(0, 160));
  assert.equal(feedback.priorityImprovement.quote, transcript.slice(0, 160));
});

test('every Chinese rating reason and priority improvement from the demonstration model says 示範', async () => {
  for (const words of [5, 25, 50]) {
    for (const approvedEvidence of [[], [{id: 'e1', text: 'Synthetic approved excerpt'}]]) {
      const feedback = await new DemonstrationRatingModel().feedback({question, transcript: answerOf(words), approvedEvidence});
      for (const d of DIMENSIONS) assert.match(feedback.ratings[d].reasonZh, /示範/);
      assert.match(feedback.priorityImprovement.textZh, /示範/);
    }
  }
});

test('the local fake still rates every dimension 2 however long the answer is', async () => {
  for (const words of [14, 15, 39, 40, 80]) {
    assert.deepEqual(levelsOf(await new FakeLanguageModel().feedback({question, transcript: answerOf(words)})), [2, 2, 2, 2]);
  }
});

test('the demonstration model asks the same follow-up questions as the fake', async () => {
  const primaryAnswer = {transcript: 'I would validate the change with a test before release.'};
  for (const previousFollowUps of [[], [{question: {text: 'Earlier follow-up'}}]]) {
    assert.deepEqual(await new DemonstrationRatingModel().followUp({primaryAnswer, previousFollowUps}), await new FakeLanguageModel().followUp({primaryAnswer, previousFollowUps}));
  }
  const untested = {transcript: 'I would explain the plan to the team.'};
  assert.deepEqual(await new DemonstrationRatingModel().followUp({primaryAnswer: untested}), await new FakeLanguageModel().followUp({primaryAnswer: untested}));
});
