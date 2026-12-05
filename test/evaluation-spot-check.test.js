import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {freeze, inputPaths} from '../evaluation/spot-check.js';

// Issue 0051: `node evaluation/spot-check.js freeze --run <id>` freezes the spot-check
// review set from the saved 3.3 run. Every test writes into its own temporary
// --output-root, never into the repository's .workspace/.
const project = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(project, 'test', 'fixtures', 'spot-check');

// The hand-built fixture stands in for the four saved evaluation files; the two source
// files (grading rule and contract anchors) are the real ones.
const fixtureInputs = {
  ...inputPaths,
  'evaluation/results/codex-v3-3.json': join(fixtures, 'codex-v3-3.json'),
  'evaluation/results/codex-v3-3-reviewed.json': join(fixtures, 'codex-v3-3-reviewed.json'),
  'evaluation/v3-3/human-labels.json': join(fixtures, 'human-labels.json'),
  'evaluation/v1/manifest.json': join(fixtures, 'manifest.json')
};

const withRoot = async fn => {
  const root = await mkdtemp(join(tmpdir(), 'coach-spot-check-'));
  try { return await fn(root); } finally { await rm(root, {recursive: true, force: true}); }
};

function capture() {
  const output = {stdout: '', stderr: ''};
  return {output, stdout: {write: text => { output.stdout += text; }}, stderr: {write: text => { output.stderr += text; }}};
}

const readReviewSet = (root, run) => readFile(join(root, run, 'review-set.json'), 'utf8').then(JSON.parse);

test('on the two-case fixture freeze writes eight cells and splits them into the hand-worked disagreeing and agreeing sets', () => withRoot(async root => {
  const io = capture();
  const code = await freeze(['--run', 'fixture', '--output-root', root], {inputs: fixtureInputs, ...io});
  assert.equal(code, 0, io.output.stderr);
  const reviewSet = await readReviewSet(root, 'fixture');

  assert.deepEqual(reviewSet.cells.map(cell => cell.id), [
    'alpha/relevance', 'alpha/support', 'alpha/structure', 'alpha/englishExpression',
    'beta/relevance', 'beta/support', 'beta/structure', 'beta/englishExpression'
  ]);
  // Worked out by hand from the fixture: a cell disagrees when any repeat falls outside
  // the AI range. alpha/support (2, 3, 3) sits inside its two-level range [2, 3];
  // alpha/structure (3, 2, 3) has one repeat below [3, 3] although its median is inside.
  const disagreeing = reviewSet.cells.filter(cell => cell.disagreement).map(cell => cell.id);
  const agreeing = reviewSet.cells.filter(cell => !cell.disagreement).map(cell => cell.id);
  assert.deepEqual(disagreeing, ['alpha/structure', 'alpha/englishExpression', 'beta/structure']);
  assert.deepEqual(agreeing, ['alpha/relevance', 'alpha/support', 'beta/relevance', 'beta/support', 'beta/englishExpression']);

  const cell = id => reviewSet.cells.find(item => item.id === id);
  assert.deepEqual(cell('alpha/structure'), {id: 'alpha/structure', caseId: 'alpha', dimension: 'structure', levels: [3, 2, 3], graderMedian: 3, aiRange: [3, 3], disagreement: true, group: 'disagreement'});
  assert.deepEqual(cell('alpha/support').levels, [2, 3, 3]);
  assert.equal(cell('alpha/support').graderMedian, 3);
  assert.deepEqual(cell('alpha/support').aiRange, [2, 3]);
  assert.deepEqual(cell('beta/structure').levels, [1, 1, 2]);
  assert.equal(cell('beta/structure').graderMedian, 1);
  assert.deepEqual(cell('alpha/englishExpression').levels, [4, 4, 4]);
  for (const id of disagreeing) assert.equal(cell(id).group, 'disagreement');
  assert.deepEqual(reviewSet.counts, {cells: 8, disagreeing: 3, agreeing: 5, reviewed: 8});
}));

test('on the saved 3.3 files freeze reports 80 cells, 28 disagreeing and 52 agreeing, and reviews 43 by default', () => withRoot(async root => {
  const io = capture();
  const code = await freeze(['--run', 'scratch-saved-3-3', '--output-root', root], io);
  assert.equal(code, 0, io.output.stderr);
  const reviewSet = await readReviewSet(root, 'scratch-saved-3-3');
  assert.deepEqual(reviewSet.counts, {cells: 80, disagreeing: 28, agreeing: 52, reviewed: 43});
  assert.equal(reviewSet.seed, 'sampled-calibration-v1');
  assert.equal(reviewSet.sampleSize, 15);
  // Every disagreeing cell is reviewed, plus 15 agreeing cells.
  assert.equal(reviewSet.cells.filter(cell => cell.group === 'disagreement').length, 28);
  assert.ok(reviewSet.cells.filter(cell => cell.disagreement).every(cell => cell.group === 'disagreement'));
  assert.equal(reviewSet.cells.filter(cell => cell.group === 'sample').length, 15);
  assert.ok(reviewSet.cells.filter(cell => cell.group === 'sample').every(cell => !cell.disagreement));
  assert.deepEqual(JSON.parse(io.output.stdout).counts, {cells: 80, disagreeing: 28, agreeing: 52, reviewed: 43});
}));
