import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {freeze, inputPaths} from '../evaluation/spot-check.js';
import {FakeLanguageModel} from '../src/providers.js';
import {ClaudeLanguageModel, OpenAILanguageModel} from '../src/cloud.js';
import {CodexLanguageModel} from '../src/codex-language.js';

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

// The sample rule as the issue states it: the first K agreeing cell IDs after sorting by
// the SHA-256 of `<seed>:<cellId>`.
const expectedSample = (agreeingIds, seed, k) => agreeingIds
  .map(id => ({id, key: createHash('sha256').update(`${seed}:${id}`).digest('hex')}))
  .sort((a, b) => a.key.localeCompare(b.key)).slice(0, k).map(item => item.id).sort();
const ids = (reviewSet, predicate) => reviewSet.cells.filter(predicate).map(cell => cell.id).sort();

test('two freezes with the same seed and K produce identical cell IDs, groups and samples', () => withRoot(async root => {
  const args = ['--sample-size', '2', '--seed', 'repeatable-seed', '--output-root', root];
  assert.equal(await freeze(['--run', 'first', ...args], {inputs: fixtureInputs, ...capture()}), 0);
  assert.equal(await freeze(['--run', 'second', ...args], {inputs: fixtureInputs, ...capture()}), 0);
  const first = await readReviewSet(root, 'first'), second = await readReviewSet(root, 'second');
  assert.deepEqual(second.cells, first.cells);
  const agreeing = ['alpha/relevance', 'alpha/support', 'beta/relevance', 'beta/support', 'beta/englishExpression'];
  assert.deepEqual(ids(first, cell => cell.group === 'sample'), expectedSample(agreeing, 'repeatable-seed', 2));
  assert.deepEqual(first.counts, {cells: 8, disagreeing: 3, agreeing: 5, reviewed: 5});
}));

test('a different seed changes only the sample, never the disagreeing set', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'default-seed', '--output-root', root], capture()), 0);
  assert.equal(await freeze(['--run', 'other-seed', '--seed', 'another-seed', '--output-root', root], capture()), 0);
  const base = await readReviewSet(root, 'default-seed'), other = await readReviewSet(root, 'other-seed');
  assert.equal(other.seed, 'another-seed');
  assert.deepEqual(other.cells.map(cell => cell.id), base.cells.map(cell => cell.id));
  assert.deepEqual(ids(other, cell => cell.group === 'disagreement'), ids(base, cell => cell.group === 'disagreement'));
  assert.deepEqual(ids(other, cell => cell.disagreement), ids(base, cell => cell.disagreement));
  const agreeing = ids(base, cell => !cell.disagreement);
  assert.deepEqual(ids(base, cell => cell.group === 'sample'), expectedSample(agreeing, 'sampled-calibration-v1', 15));
  assert.deepEqual(ids(other, cell => cell.group === 'sample'), expectedSample(agreeing, 'another-seed', 15));
  assert.notDeepEqual(ids(other, cell => cell.group === 'sample'), ids(base, cell => cell.group === 'sample'));
  assert.deepEqual(other.counts, base.counts);
}));

for (const k of ['0', '21', '2.5', 'abc']) {
  test(`a sample size of ${k} is refused and nothing is written`, () => withRoot(async root => {
    const io = capture();
    const code = await freeze(['--run', 'refused', '--sample-size', k, '--output-root', root], {inputs: fixtureInputs, ...io});
    assert.notEqual(code, 0);
    assert.match(io.output.stderr, /--sample-size/);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('a sample size of 1 is accepted and samples one agreeing cell', () => withRoot(async root => {
  const io = capture();
  assert.equal(await freeze(['--run', 'one', '--sample-size', '1', '--output-root', root], {inputs: fixtureInputs, ...io}), 0, io.output.stderr);
  const reviewSet = await readReviewSet(root, 'one');
  assert.equal(reviewSet.sampleSize, 1);
  assert.deepEqual(reviewSet.counts, {cells: 8, disagreeing: 3, agreeing: 5, reviewed: 4});
}));

test('a sample size of 20 is accepted and samples 20 agreeing cells of the saved run', () => withRoot(async root => {
  const io = capture();
  assert.equal(await freeze(['--run', 'twenty', '--sample-size', '20', '--output-root', root], io), 0, io.output.stderr);
  const reviewSet = await readReviewSet(root, 'twenty');
  assert.equal(reviewSet.sampleSize, 20);
  assert.equal(reviewSet.cells.filter(cell => cell.group === 'sample').length, 20);
  assert.deepEqual(reviewSet.counts, {cells: 80, disagreeing: 28, agreeing: 52, reviewed: 48});
}));

const fileChecksum = path => readFile(path).then(data => createHash('sha256').update(data).digest('hex'));

test('freezing an existing run id is refused and the existing review set is unchanged', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'taken', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  const file = join(root, 'taken', 'review-set.json');
  const before = await fileChecksum(file);
  const io = capture();
  const code = await freeze(['--run', 'taken', '--seed', 'a-new-seed', '--sample-size', '1', '--output-root', root], {inputs: fixtureInputs, ...io});
  assert.notEqual(code, 0);
  assert.match(io.output.stderr, /already exists/);
  assert.equal(await fileChecksum(file), before);
  assert.deepEqual(await readdir(join(root, 'taken')), ['review-set.json']);
}));

test('freezing into an existing run directory holding other files is refused and those files are unchanged', () => withRoot(async root => {
  await mkdir(join(root, 'kept'));
  await writeFile(join(root, 'kept', 'owner-verdicts.json'), '{"reviewerType":"human"}\n');
  const before = await fileChecksum(join(root, 'kept', 'owner-verdicts.json'));
  const io = capture();
  assert.notEqual(await freeze(['--run', 'kept', '--output-root', root], {inputs: fixtureInputs, ...io}), 0);
  assert.match(io.output.stderr, /already exists/);
  assert.deepEqual(await readdir(join(root, 'kept')), ['owner-verdicts.json']);
  assert.equal(await fileChecksum(join(root, 'kept', 'owner-verdicts.json')), before);
}));

for (const run of ['../outside', 'nested/run', '.', '..']) {
  test(`a run id of ${JSON.stringify(run)} is refused and nothing is written`, () => withRoot(async root => {
    const output = join(root, 'output');
    const io = capture();
    assert.notEqual(await freeze(['--run', run, '--output-root', output], {inputs: fixtureInputs, ...io}), 0);
    assert.match(io.output.stderr, /--run/);
    assert.deepEqual(await readdir(root), []);
  }));
}

// Counts every method call on every language-model class and every fetch while `fn` runs.
async function countingProviders(fn) {
  const counter = {calls: 0, fetches: 0}, restore = [];
  for (const Model of [FakeLanguageModel, OpenAILanguageModel, ClaudeLanguageModel, CodexLanguageModel]) {
    for (const name of Object.getOwnPropertyNames(Model.prototype)) {
      const original = Model.prototype[name];
      if (name === 'constructor' || typeof original !== 'function') continue;
      Model.prototype[name] = function (...args) { counter.calls++; return original.apply(this, args); };
      restore.push(() => { Model.prototype[name] = original; });
    }
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (...args) => { counter.fetches++; return originalFetch(...args); };
  try { await fn(); return counter; } finally { globalThis.fetch = originalFetch; for (const undo of restore) undo(); }
}

const listTree = async directory => (await readdir(directory, {recursive: true})).sort();

test('freeze makes no model call and creates no ledger file', () => withRoot(async root => {
  const checkpointsBefore = await listTree(join(project, 'evaluation', 'checkpoints'));
  let code;
  const counter = await countingProviders(async () => { code = await freeze(['--run', 'no-model', '--output-root', root], capture()); });
  assert.equal(code, 0);
  assert.deepEqual(counter, {calls: 0, fetches: 0});
  assert.deepEqual(await listTree(root), ['no-model', join('no-model', 'review-set.json')]);
  assert.ok(!(await listTree(root)).some(path => path.endsWith('.attempts.json')));
  assert.deepEqual(await listTree(join(project, 'evaluation', 'checkpoints')), checkpointsBefore);
}));

const sixInputs = [
  'evaluation/results/codex-v3-3.json',
  'evaluation/results/codex-v3-3-reviewed.json',
  'evaluation/v3-3/human-labels.json',
  'evaluation/v1/manifest.json',
  'src/grading.js',
  'src/model-contracts.js'
];

test('the review set records the SHA-256 of the six inputs it was frozen from, with its schema version and freeze time', () => withRoot(async root => {
  const frozenAt = new Date('2026-12-05T08:00:00.000Z');
  assert.equal(await freeze(['--run', 'checksums', '--output-root', root], {inputs: fixtureInputs, now: () => frozenAt, ...capture()}), 0);
  const reviewSet = await readReviewSet(root, 'checksums');
  assert.deepEqual(Object.keys(reviewSet.inputChecksums).sort(), [...sixInputs].sort());
  const files = {
    'evaluation/results/codex-v3-3.json': join(fixtures, 'codex-v3-3.json'),
    'evaluation/results/codex-v3-3-reviewed.json': join(fixtures, 'codex-v3-3-reviewed.json'),
    'evaluation/v3-3/human-labels.json': join(fixtures, 'human-labels.json'),
    'evaluation/v1/manifest.json': join(fixtures, 'manifest.json'),
    'src/grading.js': join(project, 'src', 'grading.js'),
    'src/model-contracts.js': join(project, 'src', 'model-contracts.js')
  };
  for (const name of sixInputs) assert.equal(reviewSet.inputChecksums[name], await fileChecksum(files[name]), name);
  assert.equal(reviewSet.schemaVersion, 1);
  assert.equal(reviewSet.frozenAt, '2026-12-05T08:00:00.000Z');
  assert.equal(reviewSet.run, 'checksums');
}));

test('on the saved 3.3 files the recorded checksums match the six repository files', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'saved-checksums', '--output-root', root], capture()), 0);
  const reviewSet = await readReviewSet(root, 'saved-checksums');
  for (const name of sixInputs) assert.equal(reviewSet.inputChecksums[name], await fileChecksum(join(project, name)), name);
}));

// Checksums of every file under the paths this module must never change.
async function protectedChecksums() {
  const checksums = {};
  for (const directory of ['src', 'evaluation/results', 'evaluation/v1', 'evaluation/v3-3', 'evaluation/checkpoints'])
    for (const entry of await readdir(join(project, directory), {recursive: true, withFileTypes: true}))
      if (entry.isFile()) { const path = join(entry.parentPath, entry.name); checksums[path] = await fileChecksum(path); }
  for (const file of ['evaluation/checks.js', 'evaluation/run.js', 'evaluation/review-report.js']) checksums[file] = await fileChecksum(join(project, file));
  return checksums;
}

test('a freeze of the saved 3.3 files leaves src/, the saved results, labels, fixtures, checkpoints and gate code unchanged', () => withRoot(async root => {
  const before = await protectedChecksums();
  assert.ok(Object.keys(before).length > 6);
  assert.equal(await freeze(['--run', 'isolation', '--output-root', root], capture()), 0);
  assert.deepEqual(await protectedChecksums(), before);
}));

// Writes changed copies of the fixture's results and labels to a separate directory and
// returns inputs that use them, so the output root stays a directory of its own.
async function changedInputs(change) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-inputs-'));
  const results = JSON.parse(await readFile(join(fixtures, 'codex-v3-3.json'), 'utf8'));
  const labels = JSON.parse(await readFile(join(fixtures, 'human-labels.json'), 'utf8'));
  change({results, labels});
  await writeFile(join(directory, 'codex-v3-3.json'), JSON.stringify(results));
  await writeFile(join(directory, 'human-labels.json'), JSON.stringify(labels));
  return {directory, inputs: {...fixtureInputs, 'evaluation/results/codex-v3-3.json': join(directory, 'codex-v3-3.json'), 'evaluation/v3-3/human-labels.json': join(directory, 'human-labels.json')}};
}

const invalidInputs = [
  {name: 'a manifest case missing from the results', caseId: 'beta', change: ({results}) => { results.results = results.results.filter(result => result.caseId !== 'beta'); }},
  {name: 'a case with only two repeats', caseId: 'alpha', change: ({results}) => { results.results = results.results.filter(result => !(result.caseId === 'alpha' && result.repeat === 3)); }},
  {name: 'a case with a duplicate repeat', caseId: 'alpha', change: ({results}) => { results.results.find(result => result.caseId === 'alpha' && result.repeat === 3).repeat = 2; }},
  {name: 'a case with a fourth repeat', caseId: 'beta', change: ({results}) => { results.results.push({...structuredClone(results.results.find(result => result.caseId === 'beta')), repeat: 4}); }},
  ...[0, 5, 2.5, '3', null].map(level => ({name: `a level of ${JSON.stringify(level)}`, caseId: 'beta', change: ({results}) => { results.results.find(result => result.caseId === 'beta' && result.repeat === 2).feedback.ratings.support.level = level; }})),
  {name: 'a result missing a dimension', caseId: 'alpha', change: ({results}) => { delete results.results.find(result => result.caseId === 'alpha' && result.repeat === 1).feedback.ratings.englishExpression; }},
  {name: 'a case missing from the labels', caseId: 'beta', change: ({labels}) => { labels.labels = labels.labels.filter(label => label.caseId !== 'beta'); }},
  {name: 'a case with two labels', caseId: 'alpha', change: ({labels}) => { labels.labels.push(structuredClone(labels.labels[0])); }},
  {name: 'a label that is not approved', caseId: 'alpha', change: ({labels}) => { labels.labels[0].status = 'draft'; }},
  ...[[3, 2], [0, 1], [1, 5], [2], [2.5, 3], ['2', '3'], null].map(range => ({name: `a label range of ${JSON.stringify(range)}`, caseId: 'beta', change: ({labels}) => { labels.labels[1].ranges.structure = range; }})),
  {name: 'a label missing a dimension range', caseId: 'alpha', change: ({labels}) => { delete labels.labels[0].ranges.support; }}
];

for (const {name, caseId, change} of invalidInputs) {
  test(`freeze refuses ${name}, naming the case, and writes nothing`, () => withRoot(async root => {
    const {directory, inputs} = await changedInputs(change);
    try {
      const io = capture();
      const code = await freeze(['--run', 'invalid', '--output-root', join(root, 'output')], {inputs, ...io});
      assert.equal(code, 1);
      assert.match(io.output.stderr, new RegExp(`\\b${caseId}\\b`));
      assert.doesNotMatch(io.output.stderr, /reliable APIs|slow report job|TypeError/);
      assert.deepEqual(await readdir(root), []);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}
