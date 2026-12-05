import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {freeze, inputPaths, record, score, sheet} from '../evaluation/spot-check.js';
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
  assert.equal(reviewSet.cells.filter(cell => cell.group === 'agreement').length, 15);
  assert.ok(reviewSet.cells.filter(cell => cell.group === 'agreement').every(cell => !cell.disagreement));
  // CONTEXT.md lists "Sample" under Avoid for a Spot-Check Cell, so no cell's group is named that.
  assert.deepEqual([...new Set(reviewSet.cells.map(cell => cell.group))].sort(), ['agreement', 'disagreement', null]);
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
  assert.deepEqual(ids(first, cell => cell.group === 'agreement'), expectedSample(agreeing, 'repeatable-seed', 2));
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
  assert.deepEqual(ids(base, cell => cell.group === 'agreement'), expectedSample(agreeing, 'sampled-calibration-v1', 15));
  assert.deepEqual(ids(other, cell => cell.group === 'agreement'), expectedSample(agreeing, 'another-seed', 15));
  assert.notDeepEqual(ids(other, cell => cell.group === 'agreement'), ids(base, cell => cell.group === 'agreement'));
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

// A sample size is plain decimal digits; other spellings of a number in range are refused.
for (const k of ['1e1', '0x0f', '5.0', '+5', ' 5 ']) {
  test(`a sample size written as ${JSON.stringify(k)} is refused and nothing is written`, () => withRoot(async root => {
    const io = capture();
    const code = await freeze(['--run', 'refused', '--sample-size', k, '--output-root', root], {inputs: fixtureInputs, ...io});
    assert.equal(code, 1);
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
  assert.equal(reviewSet.cells.filter(cell => cell.group === 'agreement').length, 20);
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
  assert.deepEqual((await readdir(join(root, 'taken'))).sort(), ['review-set.json', 'review-set.sha256']);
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
  assert.deepEqual(await listTree(root), ['no-model', join('no-model', 'review-set.json'), join('no-model', 'review-set.sha256')]);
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
  {name: 'a label missing a dimension range', caseId: 'alpha', change: ({labels}) => { delete labels.labels[0].ranges.support; }},
  // Issue 0052: the sheet shows each case's question, so the three repeats must share one.
  {name: 'repeats with different question texts', caseId: 'beta', change: ({results}) => { results.results.find(result => result.caseId === 'beta' && result.repeat === 3).question.text = 'A different question?'; }},
  {name: 'a question with no Chinese meaning', caseId: 'alpha', change: ({results}) => { for (const result of results.results.filter(item => item.caseId === 'alpha')) delete result.question.meaningZh; }},
  {name: 'a repeat with no question', caseId: 'alpha', change: ({results}) => { delete results.results.find(result => result.caseId === 'alpha' && result.repeat === 1).question; }}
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

// Issue 0052: `node evaluation/spot-check.js sheet --run <id>` renders the blind sheet and
// the verdict template from a frozen review set. Every test writes into its own temporary
// --output-root, never into the repository's .workspace/.
const sha256Hex = text => createHash('sha256').update(text).digest('hex');
// Rewrites review-set.json together with its pin, review-set.sha256, as someone who edits
// both files would; the pin alone would refuse the edit before any later check is reached.
async function rewriteReviewSet(directory, bytes) {
  await writeFile(join(directory, 'review-set.json'), bytes);
  await writeFile(join(directory, 'review-set.sha256'), `${sha256Hex(bytes)}  review-set.json\n`);
}
const expectedItemId = (seed, cellId) => sha256Hex(`${seed}:item:${cellId}`).slice(0, 8);
const readSheet = (root, run) => readFile(join(root, run, 'sheet.md'), 'utf8');
const readTemplate = (root, run) => readFile(join(root, run, 'verdict-template.json'), 'utf8').then(JSON.parse);

// The four level anchors per dimension, copied from the feedback contract
// (src/model-contracts.js:3).
const contractAnchors = {
  structure: ['4 develops a coherent answer with clear connections', '3 has an understandable progression with minor gaps', '2 is fragmented or repetitive enough to impede the line of thought', '1 has no discernible organization'],
  relevance: ['4 addresses the requested parts directly', '3 answers the core request but misses a part', '2 is partly on topic or indirect', '1 does not address the question'],
  support: ['4 gives specific, defensible reasoning, evidence or trade-offs appropriate to the question', '3 gives a concrete reason or example with some gaps', '2 asserts a relevant point with little explanation', '1 supplies no meaningful support'],
  englishExpression: ['4 is clear, natural spoken English without a meaningful language barrier', '3 is understandable despite minor grammar or wording problems or a brief untranslated phrase', '2 has language problems or substantial untranslated content that interfere with a key meaning', '1 is largely unintelligible']
};
const sectionTitles = {structure: 'Structure', relevance: 'Relevance', support: 'Support', englishExpression: 'English expression'};

// Splits the sheet into its `## <dimension>` sections and their `### Item <id>` blocks.
function sheetSections(text) {
  return text.split(/^## /m).slice(1).map(section => {
    const [title, ...items] = section.split(/^### Item /m);
    return {title: title.trim(), items: items.map(block => ({id: block.slice(0, block.indexOf('\n')).trim(), text: block}))};
  });
}

const fixtureQuestions = {
  alpha: {text: 'Why do you want this role?', meaningZh: '你為什麼想要這個職位？', transcript: 'I want this role because I enjoy building reliable APIs for real users.'},
  beta: {text: 'Tell me about a project you improved.', meaningZh: '請談談你改善過的一個專案。', transcript: 'I moved a slow report job to a queue and it finished in half the time.'}
};

async function freezeAndRender(root, run, freezeArgs = []) {
  const frozen = capture();
  assert.equal(await freeze(['--run', run, '--output-root', root, ...freezeArgs], {inputs: fixtureInputs, ...frozen}), 0, frozen.output.stderr);
  const io = capture();
  const code = await sheet(['--run', run, '--output-root', root], {inputs: fixtureInputs, ...io});
  return {code, io};
}

test('each sheet item shows its question, Chinese meaning, transcript and the four contract anchors of its dimension', () => withRoot(async root => {
  const {code, io} = await freezeAndRender(root, 'content', ['--sample-size', '20']);
  assert.equal(code, 0, io.output.stderr);
  const sections = sheetSections(await readSheet(root, 'content'));
  const items = sections.flatMap(section => section.items.map(item => ({...item, section: section.title})));
  // With K = 20 every one of the fixture's eight cells is reviewed.
  assert.equal(items.length, 8);
  for (const caseId of ['alpha', 'beta']) for (const dimension of Object.keys(contractAnchors)) {
    const item = items.find(entry => entry.id === expectedItemId('sampled-calibration-v1', `${caseId}/${dimension}`));
    assert.ok(item, `${caseId}/${dimension}`);
    assert.equal(item.section, sectionTitles[dimension]);
    const {text, meaningZh, transcript} = fixtureQuestions[caseId];
    for (const expected of [text, meaningZh, transcript, ...contractAnchors[dimension]]) assert.ok(item.text.includes(expected), `${caseId}/${dimension}: ${expected}`);
    for (const other of Object.keys(contractAnchors).filter(name => name !== dimension))
      assert.ok(!item.text.includes(contractAnchors[other][0]), `${caseId}/${dimension} shows the ${other} anchors`);
  }
  // Each dimension's opening anchor words, as the issue names them.
  const opening = {structure: '4 develops', relevance: '4 addresses', support: '4 gives specific', englishExpression: '4 is clear'};
  for (const [dimension, words] of Object.entries(opening))
    assert.ok(items.filter(item => item.section === sectionTitles[dimension]).every(item => item.text.includes(words)), dimension);
}));

test('the sheet does not show the question rationale or evidence', () => withRoot(async root => {
  const {directory, inputs} = await changedInputs(({results}) => {
    for (const result of results.results) Object.assign(result.question, {rationale: 'SENTINEL-RATIONALE', rationaleZh: 'SENTINEL-RATIONALE-ZH', evidence: 'SENTINEL-EVIDENCE'});
  });
  try {
    assert.equal(await freeze(['--run', 'rationale', '--output-root', root], {inputs, ...capture()}), 0);
    const io = capture();
    assert.equal(await sheet(['--run', 'rationale', '--output-root', root], {inputs, ...io}), 0, io.output.stderr);
    assert.doesNotMatch(await readSheet(root, 'rationale'), /SENTINEL/);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

test('on the saved 3.3 files the sheet has one item per reviewed cell, 43 by default', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'saved-sheet', '--output-root', root], capture()), 0);
  const io = capture();
  assert.equal(await sheet(['--run', 'saved-sheet', '--output-root', root], io), 0, io.output.stderr);
  const reviewSet = await readReviewSet(root, 'saved-sheet');
  const reviewed = reviewSet.cells.filter(cell => cell.group === 'disagreement' || cell.group === 'agreement');
  const items = sheetSections(await readSheet(root, 'saved-sheet')).flatMap(section => section.items);
  assert.equal(items.length, 43);
  assert.deepEqual(items.map(item => item.id).sort(), reviewed.map(cell => expectedItemId('sampled-calibration-v1', cell.id)).sort());
}));

test('no grader level, reason or quote, AI range, group label or count planted in the frozen file reaches the sheet or the template', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'sentinels', '--sample-size', '2', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  const file = join(root, 'sentinels', 'review-set.json');
  const reviewSet = JSON.parse(await readFile(file, 'utf8'));
  reviewSet.cells = reviewSet.cells.map(cell => ({
    ...cell,
    levels: ['SENTINEL-LEVEL-1', 'SENTINEL-LEVEL-2', 'SENTINEL-LEVEL-3'],
    graderMedian: 'SENTINEL-GRADER-MEDIAN',
    aiRange: ['SENTINEL-AI-MIN', 'SENTINEL-AI-MAX'],
    disagreement: 'SENTINEL-DISAGREEMENT-FLAG',
    reason: 'SENTINEL-GRADER-REASON',
    reasonZh: 'SENTINEL-GRADER-REASON-ZH',
    quote: 'SENTINEL-GRADER-QUOTE'
  }));
  reviewSet.counts = {cells: 'SENTINEL-COUNT-CELLS', disagreeing: 'SENTINEL-COUNT-DISAGREEING', agreeing: 'SENTINEL-COUNT-AGREEING', reviewed: 'SENTINEL-COUNT-REVIEWED'};
  // sampleSize is not planted: one that is not an integer from 1 to 20 is refused before the
  // sheet is rendered (see malformedReviewSets).
  await rewriteReviewSet(join(root, 'sentinels'), JSON.stringify(reviewSet, null, 2));

  const io = capture();
  assert.equal(await sheet(['--run', 'sentinels', '--output-root', root], {inputs: fixtureInputs, ...io}), 0, io.output.stderr);
  const sheetText = await readSheet(root, 'sentinels');
  const templateText = await readFile(join(root, 'sentinels', 'verdict-template.json'), 'utf8');
  // The planted review set still selects reviewed cells, so the sheet is not empty.
  assert.equal(sheetSections(sheetText).flatMap(section => section.items).length, 5);
  for (const [name, text] of [['sheet', sheetText], ['template', templateText], ['stdout', io.output.stdout]]) {
    assert.doesNotMatch(text, /SENTINEL/, name);
    // No group label, and no word that says whether a cell disagrees or was sampled.
    assert.doesNotMatch(text, /disagree|agree|sample|group|reviewed/i, name);
  }
}));

test('two renders from the same freeze are byte-identical', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'saved-twice', '--output-root', root], capture()), 0);
  const render = async () => {
    const io = capture();
    assert.equal(await sheet(['--run', 'saved-twice', '--output-root', root], io), 0, io.output.stderr);
    return Promise.all(['sheet.md', 'verdict-template.json'].map(name => readFile(join(root, 'saved-twice', name))));
  };
  const [firstSheet, firstTemplate] = await render();
  const [secondSheet, secondTemplate] = await render();
  assert.ok(firstSheet.equals(secondSheet));
  assert.ok(firstTemplate.equals(secondTemplate));
}));

test('sections run structure, relevance, support, English expression, and items within a section follow their IDs', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'order', '--output-root', root], capture()), 0);
  const io = capture();
  assert.equal(await sheet(['--run', 'order', '--output-root', root], io), 0, io.output.stderr);
  const sections = sheetSections(await readSheet(root, 'order'));
  assert.deepEqual(sections.map(section => section.title), ['Structure', 'Relevance', 'Support', 'English expression']);
  const reviewSet = await readReviewSet(root, 'order');
  const titles = {structure: 'Structure', relevance: 'Relevance', support: 'Support', englishExpression: 'English expression'};
  for (const section of sections) {
    const ids = section.items.map(item => item.id);
    assert.ok(ids.length > 0, section.title);
    assert.deepEqual(ids, [...ids].sort(), section.title);
    // Each section holds exactly the reviewed cells of its own dimension.
    const expected = reviewSet.cells.filter(cell => cell.group && titles[cell.dimension] === section.title)
      .map(cell => expectedItemId('sampled-calibration-v1', cell.id)).sort();
    assert.deepEqual(ids, expected, section.title);
  }
}));

test('a different seed gives every item a different ID derived from that seed', () => withRoot(async root => {
  const {code, io} = await freezeAndRender(root, 'seeded', ['--seed', 'another-seed', '--sample-size', '20']);
  assert.equal(code, 0, io.output.stderr);
  const ids = sheetSections(await readSheet(root, 'seeded')).flatMap(section => section.items.map(item => item.id)).sort();
  const cells = ['alpha', 'beta'].flatMap(caseId => Object.keys(contractAnchors).map(dimension => `${caseId}/${dimension}`));
  assert.deepEqual(ids, cells.map(cell => expectedItemId('another-seed', cell)).sort());
  assert.equal(ids.filter(id => cells.some(cell => expectedItemId('sampled-calibration-v1', cell) === id)).length, 0);
}));

test('the verdict template holds one blank entry per reviewed cell, in sheet order, bound to the freeze checksum', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'template', '--output-root', root], capture()), 0);
  const io = capture();
  assert.equal(await sheet(['--run', 'template', '--output-root', root], io), 0, io.output.stderr);
  const template = await readTemplate(root, 'template');
  const reviewSet = await readReviewSet(root, 'template');
  const reviewed = reviewSet.cells.filter(cell => cell.group === 'disagreement' || cell.group === 'agreement');
  assert.deepEqual(Object.keys(template), ['run', 'freezeChecksum', 'recordedAt', 'verdicts']);
  assert.equal(template.run, 'template');
  assert.equal(template.freezeChecksum, await fileChecksum(join(root, 'template', 'review-set.json')));
  assert.equal(template.recordedAt, null);
  assert.equal(template.verdicts.length, 43);
  assert.equal(template.verdicts.length, reviewed.length);
  for (const entry of template.verdicts) assert.deepEqual(entry, {itemId: entry.itemId, level: null});
  assert.deepEqual(template.verdicts.map(entry => entry.itemId).sort(), reviewed.map(cell => expectedItemId('sampled-calibration-v1', cell.id)).sort());
  const sheetOrder = sheetSections(await readSheet(root, 'template')).flatMap(section => section.items.map(item => item.id));
  assert.deepEqual(template.verdicts.map(entry => entry.itemId), sheetOrder);
}));

test('with a sample size of 1 the fixture template has four entries: three disagreeing cells and one sampled cell', () => withRoot(async root => {
  const {code, io} = await freezeAndRender(root, 'small', ['--sample-size', '1']);
  assert.equal(code, 0, io.output.stderr);
  const template = await readTemplate(root, 'small');
  assert.equal(template.verdicts.length, 4);
  assert.ok(template.verdicts.every(entry => entry.level === null));
}));

test('rendering the sheet makes no model call and creates no ledger file', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'no-model-sheet', '--output-root', root], capture()), 0);
  const checkpointsBefore = await listTree(join(project, 'evaluation', 'checkpoints'));
  let code;
  const counter = await countingProviders(async () => { code = await sheet(['--run', 'no-model-sheet', '--output-root', root], capture()); });
  assert.equal(code, 0);
  assert.deepEqual(counter, {calls: 0, fetches: 0});
  assert.deepEqual(await listTree(root), ['no-model-sheet', join('no-model-sheet', 'review-set.json'), join('no-model-sheet', 'review-set.sha256'), join('no-model-sheet', 'sheet.md'), join('no-model-sheet', 'verdict-template.json')]);
  assert.deepEqual(await listTree(join(project, 'evaluation', 'checkpoints')), checkpointsBefore);
}));

test('sheet refuses when owner verdicts exist for the run and leaves every file in the run unchanged', () => withRoot(async root => {
  const {code} = await freezeAndRender(root, 'verdicts', ['--sample-size', '2']);
  assert.equal(code, 0);
  const directory = join(root, 'verdicts');
  await writeFile(join(directory, 'owner-verdicts.json'), '{"reviewerType":"human"}\n');
  const names = ['owner-verdicts.json', 'review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json'];
  const before = await Promise.all(names.map(name => fileChecksum(join(directory, name))));
  const io = capture();
  assert.equal(await sheet(['--run', 'verdicts', '--output-root', root], {inputs: fixtureInputs, ...io}), 1);
  assert.match(io.output.stderr, /owner-verdicts\.json/);
  assert.deepEqual((await readdir(directory)).sort(), names);
  assert.deepEqual(await Promise.all(names.map(name => fileChecksum(join(directory, name)))), before);
}));

test('sheet refuses when owner verdicts exist even before any sheet was rendered, and writes no sheet', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'early', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  await writeFile(join(root, 'early', 'owner-verdicts.json'), '{}\n');
  const io = capture();
  assert.equal(await sheet(['--run', 'early', '--output-root', root], {inputs: fixtureInputs, ...io}), 1);
  assert.deepEqual((await readdir(join(root, 'early'))).sort(), ['owner-verdicts.json', 'review-set.json', 'review-set.sha256']);
}));

// The sheet must show the transcripts and anchors the freeze saw, so a manifest or contract
// that no longer matches its frozen checksum is refused.
for (const [name, source] of [['evaluation/v1/manifest.json', join(fixtures, 'manifest.json')], ['src/model-contracts.js', join(project, 'src', 'model-contracts.js')]]) {
  test(`sheet refuses when ${name} has changed since the freeze and writes no sheet`, () => withRoot(async root => {
    assert.equal(await freeze(['--run', 'changed', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-changed-'));
    try {
      const copy = join(directory, 'changed-input');
      await writeFile(copy, `${await readFile(source, 'utf8')}\n`);
      const io = capture();
      assert.equal(await sheet(['--run', 'changed', '--output-root', root], {inputs: {...fixtureInputs, [name]: copy}, ...io}), 1);
      assert.match(io.output.stderr, new RegExp(name.replaceAll('.', '\\.')));
      assert.deepEqual((await readdir(join(root, 'changed'))).sort(), ['review-set.json', 'review-set.sha256']);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

test('sheet refuses a run that has not been frozen and writes nothing', () => withRoot(async root => {
  const io = capture();
  assert.equal(await sheet(['--run', 'missing', '--output-root', root], {inputs: fixtureInputs, ...io}), 1);
  assert.match(io.output.stderr, /freeze/);
  assert.deepEqual(await readdir(root), []);
}));

for (const args of [[], ['--run', '../outside'], ['--run', 'ok', '--seed', 'x']]) {
  test(`sheet refuses the arguments ${JSON.stringify(args)} and writes nothing`, () => withRoot(async root => {
    const io = capture();
    assert.equal(await sheet([...args, '--output-root', join(root, 'output')], {inputs: fixtureInputs, ...io}), 1);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('rendering a sheet of the saved 3.3 files leaves src/, the saved results, labels, fixtures, checkpoints and gate code unchanged', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'sheet-isolation', '--output-root', root], capture()), 0);
  const before = await protectedChecksums();
  assert.ok(Object.keys(before).length > 6);
  assert.equal(await sheet(['--run', 'sheet-isolation', '--output-root', root], capture()), 0);
  assert.deepEqual(await protectedChecksums(), before);
}));

// A seed found by search for which two fixture cells, beta/relevance and beta/support,
// share the item ID 22d91d6d. Both agree, so they collide only when both are sampled.
const collidingSeed = 'collision-357345726';

test('freeze refuses a seed that gives two reviewed cells the same item ID, and writes nothing', () => withRoot(async root => {
  assert.equal(expectedItemId(collidingSeed, 'beta/relevance'), expectedItemId(collidingSeed, 'beta/support'));
  const agreeing = ['alpha/relevance', 'alpha/support', 'beta/relevance', 'beta/support', 'beta/englishExpression'];
  assert.ok(['beta/relevance', 'beta/support'].every(id => expectedSample(agreeing, collidingSeed, 3).includes(id)));
  const io = capture();
  const code = await freeze(['--run', 'colliding', '--seed', collidingSeed, '--sample-size', '3', '--output-root', join(root, 'output')], {inputs: fixtureInputs, ...io});
  assert.equal(code, 1);
  assert.match(io.output.stderr, /item ID/);
  assert.match(io.output.stderr, /--seed/);
  assert.deepEqual(await readdir(root), []);
}));

test('freeze accepts that seed when only one of the two colliding cells is reviewed', () => withRoot(async root => {
  const agreeing = ['alpha/relevance', 'alpha/support', 'beta/relevance', 'beta/support', 'beta/englishExpression'];
  assert.equal(expectedSample(agreeing, collidingSeed, 2).filter(id => id === 'beta/relevance' || id === 'beta/support').length, 1);
  const {code, io} = await freezeAndRender(root, 'one-of-two', ['--seed', collidingSeed, '--sample-size', '2']);
  assert.equal(code, 0, io.output.stderr);
  const ids = (await readTemplate(root, 'one-of-two')).verdicts.map(entry => entry.itemId);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5);
}));

// Issue 0053: `node evaluation/spot-check.js record --run <id> --verdicts <path>` stores the
// owner's filled verdict file as `owner-verdicts.json`, a human-attributed artifact kept
// apart from the AI label file. Every test writes into its own temporary --output-root and
// keeps the owner's filled file in a separate temporary directory.
const fixedFreezeTime = new Date('2026-12-05T08:00:00.000Z');
const laterTime = '2026-12-05T09:30:00.000Z';

// Freezes the fixture at a fixed time, renders its sheet and returns the blank template.
async function freezeForRecord(root, run, freezeArgs = []) {
  const frozen = capture();
  assert.equal(await freeze(['--run', run, '--output-root', root, ...freezeArgs], {inputs: fixtureInputs, now: () => fixedFreezeTime, ...frozen}), 0, frozen.output.stderr);
  const rendered = capture();
  assert.equal(await sheet(['--run', run, '--output-root', root], {inputs: fixtureInputs, ...rendered}), 0, rendered.output.stderr);
  return readTemplate(root, run);
}

// The template as the owner fills it in: every level set, cycling 1, 2, 3, 4, and the time
// recorded.
const fillTemplate = template => ({...template, recordedAt: laterTime, verdicts: template.verdicts.map((entry, index) => ({itemId: entry.itemId, level: index % 4 + 1}))});

// Writes the owner's file to its own temporary directory and runs `record` on it.
async function recordVerdicts(root, run, verdicts, {raw} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-verdicts-'));
  const path = join(directory, 'filled-verdicts.json');
  await writeFile(path, raw ?? `${JSON.stringify(verdicts, null, 2)}\n`);
  const io = capture();
  try {
    const code = await record(['--run', run, '--verdicts', path, '--output-root', root], io);
    return {code, io, output: io.output};
  } finally { await rm(directory, {recursive: true, force: true}); }
}

const readOwnerVerdicts = (root, run) => readFile(join(root, run, 'owner-verdicts.json'), 'utf8').then(JSON.parse);

test('a complete verdict file for the fixture is stored as a human, owner-attributed artifact bound to the freeze checksum', () => withRoot(async root => {
  const template = await freezeForRecord(root, 'complete');
  const filled = fillTemplate(template);
  // The fixture's default freeze reviews all eight cells.
  assert.equal(filled.verdicts.length, 8);
  const {code, output} = await recordVerdicts(root, 'complete', filled);
  assert.equal(code, 0, output.stderr);
  const stored = await readOwnerVerdicts(root, 'complete');
  assert.equal(stored.reviewerType, 'human');
  assert.equal(stored.reviewer, 'owner');
  assert.equal(stored.freezeChecksum, await fileChecksum(join(root, 'complete', 'review-set.json')));
  assert.equal(stored.recordedAt, laterTime);
  assert.deepEqual(stored.verdicts, filled.verdicts);
  const cells = ['alpha', 'beta'].flatMap(caseId => Object.keys(contractAnchors).map(dimension => `${caseId}/${dimension}`));
  assert.deepEqual(stored.verdicts.map(entry => entry.itemId).sort(), cells.map(cell => expectedItemId('sampled-calibration-v1', cell)).sort());
}));

test('record prints only the run, the written path and the SHA-256 of owner-verdicts.json', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'printed'));
  const {code, output} = await recordVerdicts(root, 'printed', filled);
  assert.equal(code, 0, output.stderr);
  const file = join(root, 'printed', 'owner-verdicts.json');
  const printed = JSON.parse(output.stdout);
  assert.deepEqual(Object.keys(printed).sort(), ['ownerVerdicts', 'run', 'sha256']);
  assert.equal(printed.run, 'printed');
  assert.equal(printed.ownerVerdicts, file);
  assert.equal(printed.sha256, await fileChecksum(file));
}));

test('with a sample size of 1 a four-entry verdict file is accepted', () => withRoot(async root => {
  const template = await freezeForRecord(root, 'four', ['--sample-size', '1']);
  assert.equal(template.verdicts.length, 4);
  const {code, output} = await recordVerdicts(root, 'four', fillTemplate(template));
  assert.equal(code, 0, output.stderr);
  assert.equal((await readOwnerVerdicts(root, 'four')).verdicts.length, 4);
}));

// A refusal names the item and the check, never a level, a case or any question or
// transcript text, and writes no owner-verdicts.json.
async function assertRefused(root, run, result, pattern) {
  assert.equal(result.code, 1);
  assert.match(result.output.stderr, pattern);
  assert.equal(result.output.stdout, '');
  for (const {text, meaningZh, transcript} of Object.values(fixtureQuestions))
    for (const shown of [text, meaningZh, transcript]) assert.ok(!result.output.stderr.includes(shown), shown);
  assert.doesNotMatch(result.output.stderr, /alpha|beta/);
  assert.deepEqual((await readdir(join(root, run))).sort(), ['review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json']);
}

test('a verdict file missing one item is refused, naming that item ID and showing no level', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'missing'));
  const missing = filled.verdicts[3];
  const result = await recordVerdicts(root, 'missing', {...filled, verdicts: filled.verdicts.filter(entry => entry !== missing)});
  await assertRefused(root, 'missing', result, new RegExp(`\\b${missing.itemId}\\b.*missing`));
  // The other item IDs are not listed, and no level digit appears beside the named item.
  assert.doesNotMatch(result.output.stderr.replaceAll(missing.itemId, ''), /\b[1-4]\b/);
}));

for (const level of [0, 5, 2.5, '3', null]) {
  test(`a level of ${JSON.stringify(level)} is refused, naming the item and not echoing the value`, () => withRoot(async root => {
    const filled = fillTemplate(await freezeForRecord(root, 'level'));
    const target = filled.verdicts[2];
    target.level = level;
    const result = await recordVerdicts(root, 'level', filled);
    await assertRefused(root, 'level', result, new RegExp(`\\b${target.itemId}\\b.*integer from 1 to 4`));
    // With the named item ID and the allowed scale removed, no digit is left to echo the value.
    assert.doesNotMatch(result.output.stderr.replaceAll(target.itemId, '').replace('from 1 to 4', ''), /\d/);
  }));
}

// An item ID that is not one of this run's is text the owner typed, so a refusal names the
// entry by its position and never echoes the ID.
test('an unknown item ID is refused by its entry position without being echoed', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'unknown'));
  // An item ID from another seed is well-formed but belongs to no cell of this review set.
  const stranger = expectedItemId('another-seed', 'alpha/structure');
  filled.verdicts.push({itemId: stranger, level: 2});
  const result = await recordVerdicts(root, 'unknown', filled);
  await assertRefused(root, 'unknown', result, /\bentry 9\b.*not in this run/);
  assert.ok(!result.output.stderr.includes(stranger));
}));

test('an unknown item ID that replaces a real one is refused by its entry position without being echoed', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'swapped'));
  filled.verdicts[0] = {itemId: 'ffffffff', level: 2};
  const result = await recordVerdicts(root, 'swapped', filled);
  await assertRefused(root, 'swapped', result, /\bentry 1\b.*not in this run/);
  assert.ok(!result.output.stderr.includes('ffffffff'));
}));

test('an item ID holding typed text is refused by its entry position without being echoed', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'typed-id'));
  filled.verdicts[2].itemId = 'I rated this one a 3 because it felt weak';
  const result = await recordVerdicts(root, 'typed-id', filled);
  await assertRefused(root, 'typed-id', result, /\bentry 3\b.*not in this run/);
  assert.ok(!result.output.stderr.includes('felt weak'));
}));

test('an unknown field on a known item names the item but never the field', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'field-name'));
  filled.verdicts[1]['beta felt weak to me'] = true;
  const result = await recordVerdicts(root, 'field-name', filled);
  await assertRefused(root, 'field-name', result, new RegExp(`\\b${filled.verdicts[1].itemId}\\b.*unknown field`));
  assert.ok(!result.output.stderr.includes('felt weak'));
}));

test('a duplicate item ID is refused and named, even when both entries give the same level', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'duplicate'));
  const repeated = filled.verdicts[5];
  filled.verdicts.push({...repeated});
  await assertRefused(root, 'duplicate', await recordVerdicts(root, 'duplicate', filled), new RegExp(`\\b${repeated.itemId}\\b.*more than once`));
}));

for (const [name, change, pattern] of [
  ['an entry with an unknown key', entry => { entry.note = 'felt like a 3'; }, /unknown field(?!.*note)/],
  ['an entry with no level', entry => { delete entry.level; }, /integer from 1 to 4/],
  ['an entry whose item ID is not a string', entry => { entry.itemId = 12345678; }, /itemId/]
]) {
  test(`${name} is refused`, () => withRoot(async root => {
    const filled = fillTemplate(await freezeForRecord(root, 'entry'));
    change(filled.verdicts[1]);
    const result = await recordVerdicts(root, 'entry', filled);
    await assertRefused(root, 'entry', result, pattern);
    assert.ok(!result.output.stderr.includes('felt like'));
  }));
}

test('levels of 1 and 4, the two ends of the scale, are accepted', () => withRoot(async root => {
  const template = await freezeForRecord(root, 'ends');
  const filled = {...template, recordedAt: laterTime, verdicts: template.verdicts.map((entry, index) => ({itemId: entry.itemId, level: index % 2 ? 4 : 1}))};
  const {code, output} = await recordVerdicts(root, 'ends', filled);
  assert.equal(code, 0, output.stderr);
  assert.deepEqual((await readOwnerVerdicts(root, 'ends')).verdicts.map(entry => entry.level), filled.verdicts.map(entry => entry.level));
}));

// The freeze in these tests is at 2026-12-05T08:00:00.000Z.
for (const [name, recordedAt, pattern] of [
  ['a recordedAt before the freeze time', '2026-12-05T07:59:59.000Z', /recordedAt.*later than the freeze/],
  ['a recordedAt a day before the freeze time', '2026-12-04T09:30:00.000Z', /recordedAt.*later than the freeze/],
  ['a recordedAt equal to the freeze time', '2026-12-05T08:00:00.000Z', /recordedAt.*later than the freeze/],
  ['a recordedAt left blank as in the template', null, /recordedAt.*fill in/],
  ['a recordedAt that is not a time', 'after lunch', /recordedAt.*ISO/],
  ['a recordedAt with no time zone', '2026-12-05T09:30:00', /recordedAt.*ISO/],
  ['a recordedAt that is not a real date', '2026-02-30T09:30:00.000Z', /recordedAt.*ISO/],
  ['a recordedAt given as a number', Date.parse(laterTime), /recordedAt.*ISO/]
]) {
  test(`${name} is refused`, () => withRoot(async root => {
    const filled = {...fillTemplate(await freezeForRecord(root, 'timed')), recordedAt};
    const result = await recordVerdicts(root, 'timed', filled);
    await assertRefused(root, 'timed', result, pattern);
    assert.ok(!result.output.stderr.includes('after lunch'));
  }));
}

test('a recordedAt one millisecond after the freeze time, with an offset, is accepted', () => withRoot(async root => {
  const filled = {...fillTemplate(await freezeForRecord(root, 'just-after')), recordedAt: '2026-12-05T16:00:00.001+08:00'};
  const {code, output} = await recordVerdicts(root, 'just-after', filled);
  assert.equal(code, 0, output.stderr);
  assert.equal((await readOwnerVerdicts(root, 'just-after')).recordedAt, '2026-12-05T16:00:00.001+08:00');
}));

test('a verdict file whose freeze checksum does not match review-set.json is refused', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'checksum'));
  filled.freezeChecksum = createHash('sha256').update('another review set').digest('hex');
  await assertRefused(root, 'checksum', await recordVerdicts(root, 'checksum', filled), /freezeChecksum.*review-set\.json/);
}));

test('a verdict file filled before review-set.json changed is refused', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'changed-set'));
  const file = join(root, 'changed-set', 'review-set.json');
  // The pin is rewritten too, so the verdict file's own freezeChecksum is what refuses it.
  await rewriteReviewSet(join(root, 'changed-set'), `${await readFile(file, 'utf8')}\n`);
  await assertRefused(root, 'changed-set', await recordVerdicts(root, 'changed-set', filled), /freezeChecksum.*review-set\.json/);
}));

test('a verdict file filled for another run is refused', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'this-run'));
  await assertRefused(root, 'this-run', await recordVerdicts(root, 'this-run', {...filled, run: 'other-run'}), /run.*this-run/);
}));

for (const [name, change, pattern] of [
  ['an unknown top-level field', filled => ({...filled, comments: 'beta felt weak'}), /unknown field(?!.*comments)/],
  ['a missing verdicts list', ({verdicts, ...rest}) => rest, /verdicts/],
  ['a verdicts field that is not a list', filled => ({...filled, verdicts: {}}), /verdicts/],
  ['a missing freezeChecksum', ({freezeChecksum, ...rest}) => rest, /freezeChecksum/],
  ['a top-level list', filled => filled.verdicts, /object/]
]) {
  test(`a verdict file with ${name} is refused`, () => withRoot(async root => {
    const filled = fillTemplate(await freezeForRecord(root, 'shape'));
    const result = await recordVerdicts(root, 'shape', change(filled));
    await assertRefused(root, 'shape', result, pattern);
    assert.ok(!result.output.stderr.includes('felt weak'));
  }));
}

test('a verdict file that is not JSON is refused without echoing its text', () => withRoot(async root => {
  await freezeForRecord(root, 'garbled');
  const result = await recordVerdicts(root, 'garbled', null, {raw: '{"verdicts": [I rated alpha a 3'});
  await assertRefused(root, 'garbled', result, /not valid JSON/);
  assert.ok(!result.output.stderr.includes('I rated'));
}));

test('a missing verdict file is refused', () => withRoot(async root => {
  await freezeForRecord(root, 'no-file');
  const io = capture();
  assert.equal(await record(['--run', 'no-file', '--verdicts', join(root, 'absent.json'), '--output-root', root], io), 1);
  assert.match(io.output.stderr, /absent\.json/);
  assert.deepEqual((await readdir(join(root, 'no-file'))).sort(), ['review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json']);
}));

test('a verdict path that is a directory is refused rather than failing', () => withRoot(async root => {
  await freezeForRecord(root, 'directory-path');
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-verdicts-'));
  try {
    const io = capture();
    assert.equal(await record(['--run', 'directory-path', '--verdicts', directory, '--output-root', root], io), 1);
    assert.match(io.output.stderr, /cannot be read as a file/);
    assert.ok(io.output.stderr.includes(directory));
    assert.equal(io.output.stdout, '');
    assert.deepEqual((await readdir(join(root, 'directory-path'))).sort(), ['review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json']);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

test('record refuses a run that has not been frozen and writes nothing', () => withRoot(async root => {
  const result = await recordVerdicts(join(root, 'output'), 'never-frozen', {run: 'never-frozen', freezeChecksum: 'x', recordedAt: laterTime, verdicts: []});
  assert.equal(result.code, 1);
  assert.match(result.output.stderr, /freeze/);
  assert.deepEqual(await readdir(root), []);
}));

for (const args of [['--run', 'ok'], ['--verdicts', 'x.json'], ['--run', '../outside', '--verdicts', 'x.json'], ['--run', 'ok', '--verdicts', 'x.json', '--seed', 's']]) {
  test(`record refuses the arguments ${JSON.stringify(args)} and writes nothing`, () => withRoot(async root => {
    const io = capture();
    assert.equal(await record([...args, '--output-root', join(root, 'output')], io), 1);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('a second record for the same run is refused and the first owner-verdicts.json is unchanged', () => withRoot(async root => {
  const template = await freezeForRecord(root, 'twice');
  const first = await recordVerdicts(root, 'twice', fillTemplate(template));
  assert.equal(first.code, 0, first.output.stderr);
  const file = join(root, 'twice', 'owner-verdicts.json');
  const before = await fileChecksum(file);
  // A valid file with other levels and a later time is still refused.
  const second = {...template, recordedAt: '2026-12-06T10:00:00.000Z', verdicts: template.verdicts.map(entry => ({itemId: entry.itemId, level: 4}))};
  const result = await recordVerdicts(root, 'twice', second);
  assert.equal(result.code, 1);
  assert.match(result.output.stderr, /already/);
  assert.match(result.output.stderr, /owner-verdicts\.json/);
  assert.equal(result.output.stdout, '');
  assert.equal(await fileChecksum(file), before);
  assert.deepEqual((await readdir(join(root, 'twice'))).sort(), ['owner-verdicts.json', 'review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json']);
}));

test('of two records started together for one run exactly one is stored', () => withRoot(async root => {
  const template = await freezeForRecord(root, 'race');
  const withLevel = level => ({...template, recordedAt: laterTime, verdicts: template.verdicts.map(entry => ({itemId: entry.itemId, level}))});
  const results = await Promise.all([recordVerdicts(root, 'race', withLevel(1)), recordVerdicts(root, 'race', withLevel(4))]);
  assert.deepEqual(results.map(result => result.code).sort(), [0, 1]);
  const winner = results.findIndex(result => result.code === 0);
  const stored = await readOwnerVerdicts(root, 'race');
  assert.ok(stored.verdicts.every(entry => entry.level === [1, 4][winner]));
  assert.equal(JSON.parse(results[winner].output.stdout).sha256, await fileChecksum(join(root, 'race', 'owner-verdicts.json')));
  assert.deepEqual((await readdir(join(root, 'race'))).sort(), ['owner-verdicts.json', 'review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json']);
}));

// Freezes the saved 3.3 files at a fixed time, renders the sheet and writes a filled copy of
// the template to its own temporary directory, returning that file's path.
async function savedRunReadyToRecord(root, run) {
  assert.equal(await freeze(['--run', run, '--output-root', root], {now: () => fixedFreezeTime, ...capture()}), 0);
  assert.equal(await sheet(['--run', run, '--output-root', root], capture()), 0);
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-verdicts-'));
  const path = join(directory, 'filled-verdicts.json');
  await writeFile(path, JSON.stringify(fillTemplate(await readTemplate(root, run))));
  return {directory, path};
}

test('recording verdicts on the saved 3.3 files leaves src/, the saved results, labels, checkpoints and gate code unchanged', () => withRoot(async root => {
  const {directory, path} = await savedRunReadyToRecord(root, 'record-isolation');
  try {
    const before = await protectedChecksums();
    assert.ok(Object.keys(before).length > 6);
    const io = capture();
    assert.equal(await record(['--run', 'record-isolation', '--verdicts', path, '--output-root', root], io), 0, io.output.stderr);
    assert.equal((await readOwnerVerdicts(root, 'record-isolation')).verdicts.length, 43);
    assert.deepEqual(await protectedChecksums(), before);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

// Records the path of every file-system call made through node:fs or node:fs/promises
// while `fn` runs, including the named imports of node:fs/promises.
async function watchFileAccess(fn) {
  const touched = [], restore = [];
  for (const target of [fs, fs.promises]) for (const [name, original] of Object.entries(target)) {
    if (typeof original !== 'function' || /^[A-Z]/.test(name) || name === 'promises') continue;
    target[name] = function (...args) {
      // The first argument is a path; a second is one only for calls such as link or rename.
      for (const [index, arg] of args.slice(0, 2).entries())
        if (arg instanceof URL || typeof arg === 'string' && (index === 0 || arg.includes('/'))) touched.push(arg instanceof URL ? fileURLToPath(arg) : arg);
      return original.apply(this, args);
    };
    restore.push(() => { target[name] = original; });
  }
  syncBuiltinESMExports();
  try { await fn(); return touched; } finally { for (const undo of restore) undo(); syncBuiltinESMExports(); }
}

test('record reads and writes only the run directory and the owner\'s verdict file, never the labels, results or checkpoints', () => withRoot(async root => {
  const {directory, path} = await savedRunReadyToRecord(root, 'record-reads');
  try {
    let code;
    const touched = await watchFileAccess(async () => { code = await record(['--run', 'record-reads', '--verdicts', path, '--output-root', root], capture()); });
    assert.equal(code, 0);
    // The watch sees the two files record must read.
    assert.ok(touched.includes(join(root, 'record-reads', 'review-set.json')), touched.join('\n'));
    assert.ok(touched.includes(path), touched.join('\n'));
    for (const file of touched) assert.ok(file.startsWith(join(root, 'record-reads')) || file === path, file);
    for (const name of ['human-labels.json', 'codex-v3-3', 'checkpoints', 'manifest.json']) assert.ok(!touched.some(file => file.includes(name)), name);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

test('record makes no model call and creates no ledger file', () => withRoot(async root => {
  const {directory, path} = await savedRunReadyToRecord(root, 'record-no-model');
  try {
    const checkpointsBefore = await listTree(join(project, 'evaluation', 'checkpoints'));
    let code;
    const counter = await countingProviders(async () => { code = await record(['--run', 'record-no-model', '--verdicts', path, '--output-root', root], capture()); });
    assert.equal(code, 0);
    assert.deepEqual(counter, {calls: 0, fetches: 0});
    const run = 'record-no-model';
    assert.deepEqual(await listTree(root), [run, join(run, 'owner-verdicts.json'), join(run, 'review-set.json'), join(run, 'review-set.sha256'), join(run, 'sheet.md'), join(run, 'verdict-template.json')]);
    assert.deepEqual(await listTree(join(project, 'evaluation', 'checkpoints')), checkpointsBefore);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

// Plants sentinels in every machine value and every question text of a frozen review set,
// and returns the template filled for the planted file's checksum.
async function plantSentinels(root, run) {
  const template = await freezeForRecord(root, run);
  const file = join(root, run, 'review-set.json');
  const reviewSet = JSON.parse(await readFile(file, 'utf8'));
  reviewSet.cells = reviewSet.cells.map(cell => ({
    ...cell,
    levels: ['SENTINEL-LEVEL-1', 'SENTINEL-LEVEL-2', 'SENTINEL-LEVEL-3'],
    graderMedian: 'SENTINEL-GRADER-MEDIAN',
    aiRange: ['SENTINEL-AI-MIN', 'SENTINEL-AI-MAX'],
    reason: 'SENTINEL-GRADER-REASON',
    quote: 'SENTINEL-GRADER-QUOTE'
  }));
  for (const question of Object.values(reviewSet.questions)) Object.assign(question, {text: 'SENTINEL-QUESTION', meaningZh: 'SENTINEL-MEANING'});
  reviewSet.transcripts = {alpha: 'SENTINEL-TRANSCRIPT'};
  const bytes = JSON.stringify(reviewSet, null, 2);
  await rewriteReviewSet(join(root, run), bytes);
  return {...fillTemplate(template), freezeChecksum: createHash('sha256').update(bytes).digest('hex')};
}

test('record prints no grader value, AI range or question text, and stores none, when it accepts', () => withRoot(async root => {
  const filled = await plantSentinels(root, 'blind-accept');
  const {code, output} = await recordVerdicts(root, 'blind-accept', filled);
  assert.equal(code, 0, output.stderr);
  const stored = await readFile(join(root, 'blind-accept', 'owner-verdicts.json'), 'utf8');
  for (const [name, text] of [['stdout', output.stdout], ['stderr', output.stderr], ['owner-verdicts.json', stored]]) {
    assert.doesNotMatch(text, /SENTINEL/, name);
    for (const {text: question, transcript} of Object.values(fixtureQuestions)) assert.ok(!text.includes(question) && !text.includes(transcript), name);
  }
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ['freezeChecksum', 'recordedAt', 'reviewer', 'reviewerType', 'run', 'schemaVersion', 'verdicts']);
}));

for (const [name, change] of [
  ['a missing item', filled => { filled.verdicts.pop(); }],
  ['a bad level', filled => { filled.verdicts[0].level = 7; }],
  ['a duplicate item', filled => { filled.verdicts.push({...filled.verdicts[0]}); }],
  ['a recordedAt before the freeze', filled => { filled.recordedAt = '2026-12-01T00:00:00Z'; }]
]) {
  test(`record prints no grader value, AI range or question text when it refuses ${name}`, () => withRoot(async root => {
    const filled = await plantSentinels(root, 'blind-refuse');
    change(filled);
    const {code, output} = await recordVerdicts(root, 'blind-refuse', filled);
    assert.equal(code, 1);
    assert.equal(output.stdout, '');
    assert.doesNotMatch(output.stderr, /SENTINEL/);
  }));
}

test('no code under evaluation/ or src/ names owner-verdicts.json except evaluation/spot-check.js', async () => {
  const naming = [];
  for (const directory of ['evaluation', 'src'])
    for (const entry of await readdir(join(project, directory), {recursive: true, withFileTypes: true})) {
      // Markdown is documentation, not a code path.
      if (!entry.isFile() || entry.name.endsWith('.md')) continue;
      const path = join(entry.parentPath, entry.name);
      if ((await readFile(path, 'utf8')).includes('owner-verdicts.json')) naming.push(path);
    }
  assert.deepEqual(naming, [join(project, 'evaluation', 'spot-check.js')]);
});

test('the sheet tells the owner to fill in a copy of verdict-template.json and pass it to record --verdicts', () => withRoot(async root => {
  const {code, io} = await freezeAndRender(root, 'instructed');
  assert.equal(code, 0, io.output.stderr);
  const sheetText = await readSheet(root, 'instructed');
  const instruction = sheetText.slice(0, sheetText.indexOf('\n## '));
  assert.match(instruction, /copy of `verdict-template\.json`/);
  assert.match(instruction, /`level`/);
  assert.match(instruction, /`recordedAt`/);
  assert.ok(instruction.includes('node evaluation/spot-check.js record --run instructed --verdicts '), instruction);
}));

// Issue 0054: `node evaluation/spot-check.js score --run <id>` checks the freeze and computes
// the three figures. Every test writes into its own temporary --output-root.
const cellIds = ['alpha', 'beta'].flatMap(caseId => ['relevance', 'support', 'structure', 'englishExpression'].map(dimension => `${caseId}/${dimension}`));

// Freezes the fixture (all eight cells reviewed by default), renders the sheet and records
// the owner's levels given per cell ID. Returns the run directory.
async function recordOwnerLevels(root, run, levels, {inputs = fixtureInputs} = {}) {
  const frozen = capture();
  assert.equal(await freeze(['--run', run, '--output-root', root], {inputs, now: () => fixedFreezeTime, ...frozen}), 0, frozen.output.stderr);
  const rendered = capture();
  assert.equal(await sheet(['--run', run, '--output-root', root], {inputs, ...rendered}), 0, rendered.output.stderr);
  const template = await readTemplate(root, run);
  const byItem = Object.fromEntries(Object.entries(levels).map(([cellId, level]) => [expectedItemId('sampled-calibration-v1', cellId), level]));
  const filled = {...template, recordedAt: laterTime, verdicts: template.verdicts.map(entry => ({itemId: entry.itemId, level: byItem[entry.itemId]}))};
  const result = await recordVerdicts(root, run, filled);
  assert.equal(result.code, 0, result.output.stderr);
  return join(root, run);
}

async function runScore(root, run, {inputs = fixtureInputs} = {}) {
  const io = capture();
  const code = await score(['--run', run, '--output-root', root], {inputs, ...io});
  return {code, output: io.output};
}

const readFigures = (root, run) => readFile(join(root, run, 'figures.json'), 'utf8').then(JSON.parse);
const counts = (n, exact, withinOneIncludingExact, offHigher, offLower) => ({n, exact, withinOneIncludingExact, offHigher, offLower});

// The fixture's grader medians and AI ranges (see the freeze test above):
//   alpha/relevance 3 [3,3]   alpha/support 3 [2,3]   alpha/structure 3 [3,3]   alpha/englishExpression 4 [3,3]
//   beta/relevance  2 [2,2]   beta/support  3 [3,3]   beta/structure  1 [2,2]   beta/englishExpression  3 [3,3]
// alpha/structure, alpha/englishExpression and beta/structure disagree; the other five are sampled.
const handWorkedLevels = {
  'alpha/relevance': 3, // grader 3: exact.            AI [3,3]: exact.
  'alpha/support': 2, // grader 3: one higher.          AI [2,3]: inside the two-level range, exact.
  'alpha/structure': 1, // grader 3: two higher, off.   AI [3,3]: outside [2,4], off, AI higher.
  'alpha/englishExpression': 2, // grader 4: two higher, off. AI [3,3]: inside [2,4], within one.
  'beta/relevance': 4, // grader 2: two lower, off.     AI [2,2]: outside [1,3], off, AI lower.
  'beta/support': 4, // grader 3: one lower.            AI [3,3]: inside [2,4], within one.
  'beta/structure': 1, // grader 1: exact.              AI [2,2]: inside [1,3], within one.
  'beta/englishExpression': 3 // grader 3: exact.        AI [3,3]: exact.
};

test('on the fixture score gives the hand-worked counts for figures 2 and 3, pooled, by stratum and by dimension', () => withRoot(async root => {
  await recordOwnerLevels(root, 'hand-worked', handWorkedLevels);
  const {code, output} = await runScore(root, 'hand-worked');
  assert.equal(code, 0, output.stderr);
  const figures = await readFigures(root, 'hand-worked');

  assert.equal(figures.figure2.n, 8);
  assert.equal(figures.figure2.disagreeing, 3);
  assert.equal(figures.figure2.sampledAgreeing, 5);
  assert.deepEqual(figures.figure2.pooled, counts(8, 3, 5, 2, 1));
  assert.deepEqual(figures.figure2.byStratum, {disagreeing: counts(3, 1, 1, 2, 0), sampledAgreeing: counts(5, 2, 4, 0, 1)});
  assert.deepEqual(figures.figure2.byDimension, {
    structure: counts(2, 1, 1, 1, 0), relevance: counts(2, 1, 1, 0, 1), support: counts(2, 0, 2, 0, 0), englishExpression: counts(2, 1, 1, 1, 0)
  });

  assert.equal(figures.figure3.n, 8);
  assert.equal(figures.figure3.disagreeing, 3);
  assert.equal(figures.figure3.sampledAgreeing, 5);
  assert.deepEqual(figures.figure3.pooled, counts(8, 3, 6, 1, 1));
  assert.deepEqual(figures.figure3.byStratum, {disagreeing: counts(3, 0, 2, 1, 0), sampledAgreeing: counts(5, 3, 4, 0, 1)});
  assert.deepEqual(figures.figure3.byDimension, {
    structure: counts(2, 0, 1, 1, 0), relevance: counts(2, 1, 1, 0, 1), support: counts(2, 1, 2, 0, 0), englishExpression: counts(2, 1, 2, 0, 0)
  });

  // The printed output gives the same counts as "x of n".
  assert.match(output.stdout, /exact 3 of 8; within one \(exact included\) 5 of 8; off, grader higher 2 of 8; off, grader lower 1 of 8/);
  assert.match(output.stdout, /exact 3 of 8; within one \(exact included\) 6 of 8; off, AI range higher 1 of 8; off, AI range lower 1 of 8/);
  assert.match(output.stdout, /Disagreeing cells: exact 1 of 3; within one \(exact included\) 1 of 3; off, grader higher 2 of 3; off, grader lower 0 of 3/);
  assert.match(output.stdout, /Sampled agreeing cells: exact 3 of 5; within one \(exact included\) 4 of 5; off, AI range higher 0 of 5; off, AI range lower 1 of 5/);
  assert.match(output.stdout, /Support: exact 0 of 2; within one \(exact included\) 2 of 2/);
  assert.doesNotMatch(output.stdout, /%/);
}));

test('the pooled figure is labelled as mixing every disagreeing cell with a sample of agreeing cells, not a whole-suite estimate', () => withRoot(async root => {
  await recordOwnerLevels(root, 'pooled', handWorkedLevels);
  const {code, output} = await runScore(root, 'pooled');
  assert.equal(code, 0, output.stderr);
  assert.match(output.stdout, /Pooled over all 3 disagreeing cells and 5 sampled agreeing cells; not an estimate for the whole suite: exact/);
  const figures = await readFigures(root, 'pooled');
  for (const figure of [figures.figure2, figures.figure3]) assert.match(figure.pooledCovers, /not an estimate for the whole suite/);
}));

// Every owner level equals the grader median except one cell, so that cell alone decides the
// non-exact counts of figure 2.
const graderMedians = {'alpha/relevance': 3, 'alpha/support': 3, 'alpha/structure': 3, 'alpha/englishExpression': 4, 'beta/relevance': 2, 'beta/support': 3, 'beta/structure': 1, 'beta/englishExpression': 3};
for (const [name, cellId, owner, expected] of [
  ['one level below the grader is within one and not exact', 'alpha/structure', 2, counts(8, 7, 8, 0, 0)],
  ['one level above the grader is within one and not exact', 'alpha/structure', 4, counts(8, 7, 8, 0, 0)],
  ['two levels below the grader is off, with the grader higher', 'alpha/structure', 1, counts(8, 7, 7, 1, 0)],
  ['two levels above the grader is off, with the grader lower', 'beta/structure', 3, counts(8, 7, 7, 0, 1)],
  ['three levels above the grader is off, with the grader lower', 'beta/structure', 4, counts(8, 7, 7, 0, 1)]
]) {
  test(`figure 2: an owner level ${name}`, () => withRoot(async root => {
    await recordOwnerLevels(root, 'grader-boundary', {...graderMedians, [cellId]: owner});
    const {code, output} = await runScore(root, 'grader-boundary');
    assert.equal(code, 0, output.stderr);
    assert.deepEqual((await readFigures(root, 'grader-boundary')).figure2.pooled, expected);
  }));
}

// Labels with two two-level ranges, both still agreeing with their repeats: beta/support
// [3, 4] (repeats 3, 3, 3) and beta/relevance [1, 2] (repeats 2, 2, 2). Every other owner
// level is the AI range's single level, so one varied cell decides figure 3's non-exact counts.
const twoLevelInputs = () => changedInputs(({labels}) => {
  labels.labels[1].ranges.support = [3, 4];
  labels.labels[1].ranges.relevance = [1, 2];
});
const aiLevels = {'alpha/relevance': 3, 'alpha/support': 2, 'alpha/structure': 3, 'alpha/englishExpression': 3, 'beta/relevance': 1, 'beta/support': 3, 'beta/structure': 2, 'beta/englishExpression': 3};
for (const [name, cellId, owner, expected] of [
  ['at the top of the two-level range [3, 4] is exact', 'beta/support', 4, counts(8, 8, 8, 0, 0)],
  ['at the bottom of the two-level range [3, 4] is exact', 'beta/support', 3, counts(8, 8, 8, 0, 0)],
  ['one level below the two-level range [3, 4] is within one and not exact', 'beta/support', 2, counts(8, 7, 8, 0, 0)],
  ['two levels below the two-level range [3, 4] is off, with the AI range higher', 'beta/support', 1, counts(8, 7, 7, 1, 0)],
  ['one level above the two-level range [1, 2] is within one and not exact', 'beta/relevance', 3, counts(8, 7, 8, 0, 0)],
  ['two levels above the two-level range [1, 2] is off, with the AI range lower', 'beta/relevance', 4, counts(8, 7, 7, 0, 1)]
]) {
  test(`figure 3: an owner level ${name}`, () => withRoot(async root => {
    const {directory, inputs} = await twoLevelInputs();
    try {
      await recordOwnerLevels(root, 'ai-boundary', {...aiLevels, [cellId]: owner}, {inputs});
      const {code, output} = await runScore(root, 'ai-boundary', {inputs});
      assert.equal(code, 0, output.stderr);
      assert.deepEqual((await readFigures(root, 'ai-boundary')).figure3.pooled, expected);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

test('figure 1 is read from the stored labelGate: outputs compared minus failing entries', () => withRoot(async root => {
  await recordOwnerLevels(root, 'figure-one', handWorkedLevels);
  const {code, output} = await runScore(root, 'figure-one');
  assert.equal(code, 0, output.stderr);
  // The fixture's labelGate compares 6 outputs and lists 5 failing entries.
  const figures = await readFigures(root, 'figure-one');
  assert.equal(figures.figure1.label, 'Grader against AI label, whole set (stored)');
  assert.equal(figures.figure1.comparedOutputs, 6);
  assert.equal(figures.figure1.failingEntries, 5);
  assert.equal(figures.figure1.passingOutputs, 1);
  assert.match(output.stdout, /Grader against AI label, whole set \(stored\)\n.*1 of 6 outputs pass/);
}));

test('the owner-based figures say "human spot-checked on n cells" with the reviewed count, and never "human-validated"', () => withRoot(async root => {
  await recordOwnerLevels(root, 'wording', handWorkedLevels);
  const {code, output} = await runScore(root, 'wording');
  assert.equal(code, 0, output.stderr);
  assert.ok(output.stdout.includes('Grader against owner (human spot-checked on 8 cells; 人工抽查 8 格)'), output.stdout);
  assert.ok(output.stdout.includes('AI label against owner (human spot-checked on 8 cells; 人工抽查 8 格)'), output.stdout);
  const text = await readFile(join(root, 'wording', 'figures.json'), 'utf8');
  assert.ok(text.includes('human spot-checked on 8 cells'));
  for (const shown of [output.stdout, output.stderr, text]) assert.doesNotMatch(shown, /human-validated/i);
}));

// A score refusal exits 1, names what failed, prints nothing on stdout, shows no question,
// transcript or case text, and writes no figures.json.
async function assertScoreRefused(root, run, result, pattern) {
  assert.equal(result.code, 1);
  assert.match(result.output.stderr, pattern);
  assert.equal(result.output.stdout, '');
  for (const {text, meaningZh, transcript} of Object.values(fixtureQuestions))
    for (const shown of [text, meaningZh, transcript]) assert.ok(!result.output.stderr.includes(shown), shown);
  assert.doesNotMatch(result.output.stderr, /alpha|beta|SENTINEL/);
  assert.ok(!(await readdir(join(root, run))).includes('figures.json'));
}

const fixtureSources = fixtureInputs;
for (const name of sixInputs) {
  test(`score refuses when ${name} has changed since the freeze, naming the file and printing no content`, () => withRoot(async root => {
    await recordOwnerLevels(root, 'changed-source', handWorkedLevels);
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-changed-'));
    try {
      const copy = join(directory, 'changed-input');
      await writeFile(copy, `${await readFile(fixtureSources[name], 'utf8')}\n`);
      const result = await runScore(root, 'changed-source', {inputs: {...fixtureInputs, [name]: copy}});
      await assertScoreRefused(root, 'changed-source', result, new RegExp(`${name.replaceAll('.', '\\.')}.*changed since the freeze`));
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

test('score refuses when review-set.json has changed since the verdicts were recorded', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'changed-set', handWorkedLevels);
  const file = join(directory, 'review-set.json');
  // The pin is rewritten too, so the verdicts' freezeChecksum is what refuses it.
  await rewriteReviewSet(directory, `${await readFile(file, 'utf8')}\n`);
  await assertScoreRefused(root, 'changed-set', await runScore(root, 'changed-set'), /review-set\.json.*freezeChecksum/);
}));

// Rewrites owner-verdicts.json by hand, as `record` would never store it.
async function editOwnerVerdicts(directory, change) {
  const file = join(directory, 'owner-verdicts.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  change(stored);
  await writeFile(file, `${JSON.stringify(stored, null, 2)}\n`);
}

test('score refuses a review set whose cells no longer match the cells recomputed from the inputs, naming the item ID', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'regrouped', handWorkedLevels);
  const file = join(directory, 'review-set.json');
  const reviewSet = JSON.parse(await readFile(file, 'utf8'));
  // An agreeing cell relabelled as disagreeing, with the verdicts rebound to the edited file.
  reviewSet.cells.find(cell => cell.id === 'beta/support').group = 'disagreement';
  const bytes = `${JSON.stringify(reviewSet, null, 2)}\n`;
  await rewriteReviewSet(directory, bytes);
  await editOwnerVerdicts(directory, stored => { stored.freezeChecksum = sha256Hex(bytes); });
  const result = await runScore(root, 'regrouped');
  await assertScoreRefused(root, 'regrouped', result, new RegExp(`${expectedItemId('sampled-calibration-v1', 'beta/support')}.*recomputed`));
}));

for (const [field, value] of [['graderMedian', 1], ['aiRange', [2, 4]], ['levels', [3, 3, 3]], ['disagreement', true]]) {
  test(`score refuses a review set whose frozen ${field} differs from the recomputed cell`, () => withRoot(async root => {
    const directory = await recordOwnerLevels(root, 'edited-cell', handWorkedLevels);
    const file = join(directory, 'review-set.json');
    const reviewSet = JSON.parse(await readFile(file, 'utf8'));
    reviewSet.cells.find(cell => cell.id === 'alpha/support')[field] = value;
    const bytes = `${JSON.stringify(reviewSet, null, 2)}\n`;
    await rewriteReviewSet(directory, bytes);
    await editOwnerVerdicts(directory, stored => { stored.freezeChecksum = sha256Hex(bytes); });
    await assertScoreRefused(root, 'edited-cell', await runScore(root, 'edited-cell'), new RegExp(`${expectedItemId('sampled-calibration-v1', 'alpha/support')}.*recomputed`));
  }));
}

test('score refuses verdicts missing one reviewed cell, naming its item ID', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'missing-verdict', handWorkedLevels);
  const missing = expectedItemId('sampled-calibration-v1', 'beta/structure');
  await editOwnerVerdicts(directory, stored => { stored.verdicts = stored.verdicts.filter(entry => entry.itemId !== missing); });
  await assertScoreRefused(root, 'missing-verdict', await runScore(root, 'missing-verdict'), new RegExp(`\\b${missing}\\b.*no verdict`));
}));

for (const [name, change, pattern] of [
  ['a duplicate verdict', stored => { stored.verdicts.push({...stored.verdicts[0]}); }, /more than once/],
  ['a verdict for an item outside the review set, by its entry position', stored => { stored.verdicts[0].itemId = 'ffffffff'; }, /owner-verdicts\.json entry 1\b(?!.*ffffffff).*not in this run/],
  ['a verdict whose item ID holds typed text, without echoing it', stored => { stored.verdicts[0].itemId = 'SENTINEL typed note'; }, /owner-verdicts\.json entry 1\b.*not in this run/],
  ['a verdict entry with an unknown field, without naming the field', stored => { stored.verdicts[0].sentinelNote = 'x'; }, /owner-verdicts\.json item [0-9a-f]{8} has an unknown field(?!.*sentinelNote)/],
  ['a verdict level of 5', stored => { stored.verdicts[0].level = 5; }, /integer from 1 to 4/],
  ['a verdict level of "3"', stored => { stored.verdicts[0].level = '3'; }, /integer from 1 to 4/],
  ['verdicts dated before the freeze', stored => { stored.recordedAt = '2026-12-05T07:59:59.000Z'; }, /recordedAt.*later than the freeze/],
  ['verdicts dated at the freeze time', stored => { stored.recordedAt = '2026-12-05T08:00:00.000Z'; }, /recordedAt.*later than the freeze/],
  ['verdicts with no recorded time', stored => { delete stored.recordedAt; }, /recordedAt/],
  ['verdicts attributed to an AI reviewer', stored => { stored.reviewerType = 'ai'; }, /reviewerType.*human/],
  ['verdicts with no reviewer type', stored => { delete stored.reviewerType; }, /reviewerType.*human/],
  ['verdicts recorded for another run', stored => { stored.run = 'other-run'; }, /owner-verdicts\.json run must be "bad-verdicts"/],
  ['verdicts with a date-only recordedAt', stored => { stored.recordedAt = '2030-01-01'; }, /owner-verdicts\.json recordedAt must be an ISO time/],
  ['verdicts with a recordedAt that is not a time', stored => { stored.recordedAt = 'after lunch'; }, /owner-verdicts\.json recordedAt must be an ISO time/],
  ['verdicts whose list is an object', stored => { stored.verdicts = {}; }, /owner-verdicts\.json verdicts must be a list/],
  ['verdicts whose list is missing', stored => { delete stored.verdicts; }, /owner-verdicts\.json verdicts must be a list/]
]) {
  test(`score refuses ${name}`, () => withRoot(async root => {
    const directory = await recordOwnerLevels(root, 'bad-verdicts', handWorkedLevels);
    await editOwnerVerdicts(directory, change);
    await assertScoreRefused(root, 'bad-verdicts', await runScore(root, 'bad-verdicts'), pattern);
  }));
}

test('score refuses owner verdicts that are not valid JSON without echoing them', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'garbled-verdicts', handWorkedLevels);
  await writeFile(join(directory, 'owner-verdicts.json'), '{"verdicts": SENTINEL garbled');
  await assertScoreRefused(root, 'garbled-verdicts', await runScore(root, 'garbled-verdicts'), /owner-verdicts\.json.*not valid JSON/);
}));

test('score refuses a run that has no owner verdicts yet, and one that was never frozen', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'unrated', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  await assertScoreRefused(root, 'unrated', await runScore(root, 'unrated'), /record/);
  const result = await runScore(join(root, 'output'), 'never-frozen');
  assert.equal(result.code, 1);
  assert.match(result.output.stderr, /freeze/);
  assert.deepEqual(await readdir(root), ['unrated']);
}));

for (const args of [[], ['--run', '../outside'], ['--run', 'ok', '--seed', 'x']]) {
  test(`score refuses the arguments ${JSON.stringify(args)} and writes nothing`, () => withRoot(async root => {
    const io = capture();
    assert.equal(await score([...args, '--output-root', join(root, 'output')], {inputs: fixtureInputs, ...io}), 1);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('score refuses a run with no reviewed cells', () => withRoot(async root => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-empty-'));
  try {
    const manifest = JSON.parse(await readFile(join(fixtures, 'manifest.json'), 'utf8'));
    manifest.cases = [];
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
    const inputs = {...fixtureInputs, 'evaluation/v1/manifest.json': join(directory, 'manifest.json')};
    assert.equal(await freeze(['--run', 'empty', '--output-root', root], {inputs, now: () => fixedFreezeTime, ...capture()}), 0);
    assert.equal(await sheet(['--run', 'empty', '--output-root', root], {inputs, ...capture()}), 0);
    const template = await readTemplate(root, 'empty');
    assert.equal((await recordVerdicts(root, 'empty', {...template, recordedAt: laterTime})).code, 0);
    await assertScoreRefused(root, 'empty', await runScore(root, 'empty', {inputs}), /no reviewed cells/);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

// The stored labelGate is read as stored, so a missing or malformed one is refused rather
// than turned into a figure. Freeze refuses it before anything is written; score refuses it
// too when the frozen review set is rebound to the edited file after the freeze.
const malformedLabelGates = [
  ['a missing labelGate', reviewed => { delete reviewed.labelGate; }, /labelGate is missing/],
  ['a labelGate with no comparedOutputs', reviewed => { delete reviewed.labelGate.comparedOutputs; }, /comparedOutputs/],
  ['a labelGate whose comparisonFailures is not a list', reviewed => { reviewed.labelGate.comparisonFailures = 5; }, /comparisonFailures/],
  ['a labelGate entry with no repeat', reviewed => { delete reviewed.labelGate.comparisonFailures[0].repeat; }, /comparisonFailures/],
  ['a labelGate naming one output twice', reviewed => { reviewed.labelGate.comparisonFailures.push({...reviewed.labelGate.comparisonFailures[0]}); }, /more than once/],
  ['a labelGate with more failing entries than outputs compared', reviewed => { reviewed.labelGate.comparedOutputs = 4; }, /more failing entries/]
];

// Writes an edited copy of the fixture's reviewed results and returns its path.
async function editedReviewed(directory, change) {
  const reviewed = JSON.parse(await readFile(join(fixtures, 'codex-v3-3-reviewed.json'), 'utf8'));
  change(reviewed);
  await writeFile(join(directory, 'reviewed.json'), JSON.stringify(reviewed));
  return join(directory, 'reviewed.json');
}

// Writes the checksum of a replacement input into a recorded run's review set, rewrites the
// pin and rebinds the verdicts, so only score's own reading of that input can refuse it.
async function rebindInput(directory, name, path) {
  const reviewSet = JSON.parse(await readFile(join(directory, 'review-set.json'), 'utf8'));
  reviewSet.inputChecksums[name] = await fileChecksum(path);
  const bytes = `${JSON.stringify(reviewSet, null, 2)}\n`;
  await rewriteReviewSet(directory, bytes);
  await editOwnerVerdicts(directory, stored => { stored.freezeChecksum = sha256Hex(bytes); });
}

for (const [name, change, pattern] of malformedLabelGates) {
  test(`freeze refuses ${name}, naming the file, and writes nothing`, () => withRoot(async root => {
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-gate-'));
    try {
      const inputs = {...fixtureInputs, 'evaluation/results/codex-v3-3-reviewed.json': await editedReviewed(directory, change)};
      const io = capture();
      assert.equal(await freeze(['--run', 'gate', '--output-root', join(root, 'output')], {inputs, ...io}), 1);
      assert.match(io.output.stderr, new RegExp(`codex-v3-3-reviewed\\.json.*${pattern.source}`));
      assert.equal(io.output.stdout, '');
      assert.deepEqual(await readdir(root), []);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));

  test(`score refuses ${name}`, () => withRoot(async root => {
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-gate-'));
    try {
      const run = await recordOwnerLevels(root, 'gate', handWorkedLevels);
      const inputs = {...fixtureInputs, 'evaluation/results/codex-v3-3-reviewed.json': await editedReviewed(directory, change)};
      await rebindInput(run, 'evaluation/results/codex-v3-3-reviewed.json', inputs['evaluation/results/codex-v3-3-reviewed.json']);
      await assertScoreRefused(root, 'gate', await runScore(root, 'gate', {inputs}), new RegExp(`codex-v3-3-reviewed\\.json.*${pattern.source}`));
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

// An input that is not valid JSON, or holds no object, is refused by freeze and by score in
// one line naming the file, never with the parser's message, which quotes the file.
const jsonInputs = ['evaluation/results/codex-v3-3.json', 'evaluation/results/codex-v3-3-reviewed.json', 'evaluation/v3-3/human-labels.json', 'evaluation/v1/manifest.json'];
for (const name of jsonInputs) for (const [kind, bytes, pattern] of [
  ['not valid JSON', '{"labelGate": {"comparedOutputs": SENTINEL-GARBLED', /is not valid JSON/],
  ['null', 'null', /must hold a JSON object/]
]) {
  test(`freeze refuses ${name} that is ${kind} without showing its content, and writes nothing`, () => withRoot(async root => {
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-garbled-'));
    try {
      await writeFile(join(directory, 'input.json'), bytes);
      const io = capture();
      assert.equal(await freeze(['--run', 'garbled', '--output-root', join(root, 'output')], {inputs: {...fixtureInputs, [name]: join(directory, 'input.json')}, ...io}), 1);
      assert.match(io.output.stderr, new RegExp(`${name.replaceAll('.', '\\.')} ${pattern.source}`));
      assert.equal(io.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(io.output.stderr, /SENTINEL|Unexpected|TypeError/);
      assert.deepEqual(await readdir(root), []);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));

  test(`score refuses ${name} that is ${kind} without showing its content`, () => withRoot(async root => {
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-garbled-'));
    try {
      const run = await recordOwnerLevels(root, 'garbled', handWorkedLevels);
      await writeFile(join(directory, 'input.json'), bytes);
      await rebindInput(run, name, join(directory, 'input.json'));
      const result = await runScore(root, 'garbled', {inputs: {...fixtureInputs, [name]: join(directory, 'input.json')}});
      await assertScoreRefused(root, 'garbled', result, new RegExp(`${name.replaceAll('.', '\\.')} ${pattern.source}`));
      assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(result.output.stderr, /Unexpected|TypeError/);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

test('a second score with the same inputs prints the same output and writes a byte-identical figures.json', () => withRoot(async root => {
  await recordOwnerLevels(root, 'rerun', handWorkedLevels);
  const first = await runScore(root, 'rerun');
  assert.equal(first.code, 0, first.output.stderr);
  const firstFigures = await readFile(join(root, 'rerun', 'figures.json'));
  const second = await runScore(root, 'rerun');
  assert.equal(second.code, 0, second.output.stderr);
  assert.equal(second.output.stdout, first.output.stdout);
  assert.ok((await readFile(join(root, 'rerun', 'figures.json'))).equals(firstFigures));
}));

test('score prints and stores no transcript, question, grader reason or quote, label rationale or gate error text', () => withRoot(async root => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-sentinel-'));
  try {
    const results = JSON.parse(await readFile(join(fixtures, 'codex-v3-3.json'), 'utf8'));
    for (const result of results.results) {
      Object.assign(result.question, {rationale: 'SENTINEL-RATIONALE', evidence: 'SENTINEL-EVIDENCE'});
      for (const rating of Object.values(result.feedback.ratings)) Object.assign(rating, {reason: 'SENTINEL-REASON', reasonZh: 'SENTINEL-REASON-ZH', quote: 'SENTINEL-QUOTE'});
    }
    const labels = JSON.parse(await readFile(join(fixtures, 'human-labels.json'), 'utf8'));
    for (const label of labels.labels) Object.assign(label, {rationale: 'SENTINEL-LABEL-RATIONALE', evidenceQuotes: ['SENTINEL-EVIDENCE-QUOTE']});
    const reviewed = JSON.parse(await readFile(join(fixtures, 'codex-v3-3-reviewed.json'), 'utf8'));
    for (const entry of reviewed.labelGate.comparisonFailures) entry.error = 'SENTINEL-GATE-ERROR';
    const manifest = JSON.parse(await readFile(join(fixtures, 'manifest.json'), 'utf8'));
    manifest.cases[0].transcript = `${manifest.cases[0].transcript} SENTINEL-TRANSCRIPT`;
    const files = {'codex-v3-3.json': results, 'human-labels.json': labels, 'reviewed.json': reviewed, 'manifest.json': manifest};
    for (const [name, value] of Object.entries(files)) await writeFile(join(directory, name), JSON.stringify(value));
    const inputs = {
      ...fixtureInputs,
      'evaluation/results/codex-v3-3.json': join(directory, 'codex-v3-3.json'),
      'evaluation/results/codex-v3-3-reviewed.json': join(directory, 'reviewed.json'),
      'evaluation/v3-3/human-labels.json': join(directory, 'human-labels.json'),
      'evaluation/v1/manifest.json': join(directory, 'manifest.json')
    };
    await recordOwnerLevels(root, 'sentinel', handWorkedLevels, {inputs});
    const {code, output} = await runScore(root, 'sentinel', {inputs});
    assert.equal(code, 0, output.stderr);
    const stored = await readFile(join(root, 'sentinel', 'figures.json'), 'utf8');
    for (const [name, text] of [['stdout', output.stdout], ['stderr', output.stderr], ['figures.json', stored]]) {
      assert.doesNotMatch(text, /SENTINEL/, name);
      for (const {text: question, meaningZh, transcript} of Object.values(fixtureQuestions))
        for (const shown of [question, meaningZh, transcript]) assert.ok(!text.includes(shown), `${name}: ${shown}`);
    }
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

test('score writes only figures.json in the run directory and leaves the other run files unchanged', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'write-scope', handWorkedLevels);
  const names = ['owner-verdicts.json', 'review-set.json', 'review-set.sha256', 'sheet.md', 'verdict-template.json'];
  const before = await Promise.all(names.map(name => fileChecksum(join(directory, name))));
  let result;
  const counter = await countingProviders(async () => { result = await runScore(root, 'write-scope'); });
  assert.equal(result.code, 0, result.output.stderr);
  assert.deepEqual(counter, {calls: 0, fetches: 0});
  assert.deepEqual((await readdir(directory)).sort(), ['figures.json', ...names]);
  assert.deepEqual(await Promise.all(names.map(name => fileChecksum(join(directory, name)))), before);
  assert.deepEqual(await listTree(root), ['write-scope', ...['figures.json', ...names].map(name => join('write-scope', name))]);
}));

test('score touches only the run directory and the six inputs', () => withRoot(async root => {
  await recordOwnerLevels(root, 'touched', handWorkedLevels);
  let result;
  const touched = await watchFileAccess(async () => { result = await runScore(root, 'touched'); });
  assert.equal(result.code, 0, result.output.stderr);
  const allowed = new Set(Object.values(fixtureInputs));
  // The watch also records a written file's data when it holds a slash; only absolute paths are paths here.
  for (const file of touched.filter(path => path.startsWith('/'))) assert.ok(file.startsWith(join(root, 'touched')) || allowed.has(file), file);
  assert.ok(touched.includes(join(root, 'touched', 'owner-verdicts.json')));
}));

// On the saved files the owner's levels are invented by the test (fillTemplate), so figures 2
// and 3 here are not a result; only figure 1 and the counts of reviewed cells are checked.
async function scoreSavedRun(root, run) {
  const {directory, path} = await savedRunReadyToRecord(root, run);
  try {
    const recorded = capture();
    assert.equal(await record(['--run', run, '--verdicts', path, '--output-root', root], recorded), 0, recorded.output.stderr);
  } finally { await rm(directory, {recursive: true, force: true}); }
}

test('on the saved 3.3 files figure 1 reads 20 of 60 outputs, as stored in labelGate', () => withRoot(async root => {
  await scoreSavedRun(root, 'saved-score');
  const io = capture();
  assert.equal(await score(['--run', 'saved-score', '--output-root', root], io), 0, io.output.stderr);
  const figures = await readFigures(root, 'saved-score');
  assert.deepEqual(
    {comparedOutputs: figures.figure1.comparedOutputs, failingEntries: figures.figure1.failingEntries, passingOutputs: figures.figure1.passingOutputs},
    {comparedOutputs: 60, failingEntries: 40, passingOutputs: 20}
  );
  const {labelGate} = JSON.parse(await readFile(join(project, 'evaluation', 'results', 'codex-v3-3-reviewed.json'), 'utf8'));
  assert.equal(figures.figure1.passingOutputs, labelGate.comparedOutputs - labelGate.comparisonFailures.length);
  assert.match(io.output.stdout, /Grader against AI label, whole set \(stored\)\n.*20 of 60 outputs pass/);
  for (const figure of [figures.figure2, figures.figure3]) assert.deepEqual([figure.n, figure.disagreeing, figure.sampledAgreeing], [43, 28, 15]);
  assert.ok(io.output.stdout.includes('human spot-checked on 43 cells; 人工抽查 43 格'));
}));

test('scoring the saved 3.3 files leaves src/, the saved results, labels, checkpoints and gate code unchanged', () => withRoot(async root => {
  await scoreSavedRun(root, 'score-isolation');
  const before = await protectedChecksums();
  assert.ok(Object.keys(before).length > 6);
  const io = capture();
  assert.equal(await score(['--run', 'score-isolation', '--output-root', root], io), 0, io.output.stderr);
  assert.deepEqual(await protectedChecksums(), before);
}));

test('score refuses a review set holding more cells than the inputs rebuild, naming the file and the count', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'extra-cell', handWorkedLevels);
  const file = join(directory, 'review-set.json');
  const reviewSet = JSON.parse(await readFile(file, 'utf8'));
  // An extra unreviewed cell after the eight rebuilt ones, with the verdicts rebound to the edited file.
  reviewSet.cells.push({...reviewSet.cells[0], id: 'alpha/extra', group: null});
  const bytes = `${JSON.stringify(reviewSet, null, 2)}\n`;
  await rewriteReviewSet(directory, bytes);
  await editOwnerVerdicts(directory, stored => { stored.freezeChecksum = sha256Hex(bytes); });
  await assertScoreRefused(root, 'extra-cell', await runScore(root, 'extra-cell'), /review-set\.json holds 9 cells but the inputs give 8/);
}));

test('score refuses frozen inputs that no longer build a review set without naming a case', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'unbuildable', handWorkedLevels);
  // A results file with a fourth repeat of beta cannot build a review set. Its checksum is
  // written into the review set and the verdicts rebound, so only the rebuild can refuse it.
  const {directory: inputsDirectory, inputs} = await changedInputs(({results}) => {
    results.results.push({...structuredClone(results.results.find(result => result.caseId === 'beta')), repeat: 4});
  });
  try {
    const file = join(directory, 'review-set.json');
    const reviewSet = JSON.parse(await readFile(file, 'utf8'));
    reviewSet.inputChecksums['evaluation/results/codex-v3-3.json'] = await fileChecksum(inputs['evaluation/results/codex-v3-3.json']);
    reviewSet.inputChecksums['evaluation/v3-3/human-labels.json'] = await fileChecksum(inputs['evaluation/v3-3/human-labels.json']);
    const bytes = `${JSON.stringify(reviewSet, null, 2)}\n`;
    await rewriteReviewSet(directory, bytes);
    await editOwnerVerdicts(directory, stored => { stored.freezeChecksum = sha256Hex(bytes); });
    const result = await runScore(root, 'unbuildable', {inputs});
    await assertScoreRefused(root, 'unbuildable', result, /the frozen inputs no longer build a review set/);
    assert.doesNotMatch(result.output.stderr, /\bCase\b|repeat/);
  } finally { await rm(inputsDirectory, {recursive: true, force: true}); }
}));

test('a refused score leaves an earlier figures.json byte-identical', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'kept-figures', handWorkedLevels);
  const first = await runScore(root, 'kept-figures');
  assert.equal(first.code, 0, first.output.stderr);
  const before = await readFile(join(directory, 'figures.json'));
  await editOwnerVerdicts(directory, stored => { stored.reviewerType = 'ai'; });
  const refused = await runScore(root, 'kept-figures');
  assert.equal(refused.code, 1);
  assert.match(refused.output.stderr, /reviewerType/);
  assert.equal(refused.output.stdout, '');
  assert.ok((await readFile(join(directory, 'figures.json'))).equals(before));
}));

// Makes the node:fs/promises call `name` fail, as a full disk would, whenever one of its
// path arguments satisfies `fails`, while `fn` runs. The named imports of node:fs/promises
// see the change through syncBuiltinESMExports.
async function withFailingFileCall(name, fails, fn) {
  const original = fs.promises[name];
  fs.promises[name] = function (...args) {
    if (args.some(arg => typeof arg === 'string' && fails(arg))) return Promise.reject(Object.assign(new Error(`injected ${name} failure`), {code: 'EIO'}));
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try { return await fn(); } finally { fs.promises[name] = original; syncBuiltinESMExports(); }
}

test('a sheet whose write fails leaves no temporary file in the run directory', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'failed-sheet', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  await withFailingFileCall('rename', path => path.endsWith('sheet.md'), () =>
    assert.rejects(sheet(['--run', 'failed-sheet', '--output-root', root], {inputs: fixtureInputs, ...capture()}), /injected rename failure/));
  assert.ok(!(await readdir(join(root, 'failed-sheet'))).some(name => name.endsWith('.tmp')));
  assert.ok(!(await readdir(join(root, 'failed-sheet'))).includes('sheet.md'));
}));

test('figures whose write fails leave no temporary file in the run directory', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'failed-figures', handWorkedLevels);
  await withFailingFileCall('rename', path => path.endsWith('figures.json'), () =>
    assert.rejects(score(['--run', 'failed-figures', '--output-root', root], {inputs: fixtureInputs, ...capture()}), /injected rename failure/));
  assert.ok(!(await readdir(directory)).some(name => name.endsWith('.tmp') || name === 'figures.json'));
}));

// The review set is pinned at the freeze: freeze stores the SHA-256 of review-set.json in
// review-set.sha256, and sheet, record and score refuse a review set that no longer matches
// it or has no pin.
test('freeze prints the SHA-256 of review-set.json and stores it in review-set.sha256 beside it', () => withRoot(async root => {
  const io = capture();
  assert.equal(await freeze(['--run', 'pinned', '--output-root', root], {inputs: fixtureInputs, ...io}), 0, io.output.stderr);
  const checksum = await fileChecksum(join(root, 'pinned', 'review-set.json'));
  assert.equal(JSON.parse(io.output.stdout).reviewSetSha256, checksum);
  assert.equal(await readFile(join(root, 'pinned', 'review-set.sha256'), 'utf8'), `${checksum}  review-set.json\n`);
}));

// Each command run on a frozen fixture run, after the owner's verdicts exist where needed.
const pinnedCommands = {
  sheet: async root => {
    await freeze(['--run', 'pin', '--output-root', root], {inputs: fixtureInputs, now: () => fixedFreezeTime, ...capture()});
    return async () => { const io = capture(); return {code: await sheet(['--run', 'pin', '--output-root', root], {inputs: fixtureInputs, ...io}), output: io.output}; };
  },
  record: async root => {
    const filled = fillTemplate(await freezeForRecord(root, 'pin'));
    return () => recordVerdicts(root, 'pin', filled);
  },
  score: async root => {
    await recordOwnerLevels(root, 'pin', handWorkedLevels);
    return () => runScore(root, 'pin');
  }
};

for (const [command, prepare] of Object.entries(pinnedCommands)) {
  test(`${command} refuses a review-set.json edited after the freeze without its pin, and writes nothing`, () => withRoot(async root => {
    const run = await prepare(root);
    const directory = join(root, 'pin'), file = join(directory, 'review-set.json');
    await writeFile(file, `${await readFile(file, 'utf8')}\n`);
    const before = (await readdir(directory)).sort();
    const result = await run();
    assert.equal(result.code, 1);
    assert.match(result.output.stderr, /review-set\.json.*review-set\.sha256/);
    assert.equal(result.output.stdout, '');
    assert.doesNotMatch(result.output.stderr, /alpha|beta/);
    assert.deepEqual((await readdir(directory)).sort(), before);
  }));

  test(`${command} refuses a run whose review-set.sha256 is missing, and writes nothing`, () => withRoot(async root => {
    const run = await prepare(root);
    const directory = join(root, 'pin');
    await rm(join(directory, 'review-set.sha256'));
    const before = (await readdir(directory)).sort();
    const result = await run();
    assert.equal(result.code, 1);
    assert.match(result.output.stderr, /review-set\.sha256.*missing/);
    assert.equal(result.output.stdout, '');
    assert.deepEqual((await readdir(directory)).sort(), before);
  }));
}

// A review-set.json that is truncated or holds no object is refused by every later command
// in one line naming the file and the check, never its content. The pin is rewritten with
// it, so only the parse can refuse it.
for (const [name, bytes, pattern] of [
  ['a truncated', '{"schemaVersion": 1, "run": "pin", "questions": {"alpha": {"text": "SENTINEL-TRUNCATED', /review-set\.json is not valid JSON/],
  ['a null', 'null\n', /review-set\.json must hold a JSON object/],
  ['a list', '["SENTINEL-LIST"]\n', /review-set\.json must hold a JSON object/]
]) {
  for (const [command, prepare] of Object.entries(pinnedCommands)) {
    test(`${command} refuses ${name} review-set.json in one line without its content, and writes nothing`, () => withRoot(async root => {
      const run = await prepare(root);
      const directory = join(root, 'pin');
      await rewriteReviewSet(directory, bytes);
      const before = (await readdir(directory)).sort();
      const result = await run();
      assert.equal(result.code, 1);
      assert.match(result.output.stderr, pattern);
      assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(result.output.stderr, /SENTINEL|alpha|Unexpected|TypeError/);
      assert.equal(result.output.stdout, '');
      assert.deepEqual((await readdir(directory)).sort(), before);
    }));
  }
}

// A freeze whose write fails after it created the run directory removes that directory, so
// the run id is not used up, and the failure is not hidden.
for (const file of ['review-set.json', 'review-set.sha256']) {
  test(`a freeze whose ${file} write fails removes the run directory it created, so the run id can be frozen again`, () => withRoot(async root => {
    await writeFile(join(root, 'kept.txt'), 'another file in the output root\n');
    await withFailingFileCall('rename', path => path.endsWith(file), () =>
      assert.rejects(freeze(['--run', 'retry', '--output-root', root], {inputs: fixtureInputs, ...capture()}), /injected rename failure/));
    assert.deepEqual(await readdir(root), ['kept.txt']);
    const io = capture();
    assert.equal(await freeze(['--run', 'retry', '--output-root', root], {inputs: fixtureInputs, ...io}), 0, io.output.stderr);
    assert.deepEqual((await readdir(join(root, 'retry'))).sort(), ['review-set.json', 'review-set.sha256']);
  }));
}

// The sheet copies each dimension's four anchors from the feedback contract. A contract can be
// supplied, so these tests check anchors holding a full stop or "; ", and contracts whose
// anchors cannot be read, which are refused rather than rendered wrongly.
const realStructure = 'Structure: 4 develops a coherent answer with clear connections; 3 has an understandable progression with minor gaps; 2 is fragmented or repetitive enough to impede the line of thought; 1 has no discernible organization.';

async function renderWithContract(root, run, contract) {
  assert.equal(await freeze(['--run', run, '--sample-size', '20', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  const io = capture();
  const code = await sheet(['--run', run, '--output-root', root], {inputs: fixtureInputs, contract, ...io});
  return {code, io};
}

test('a contract anchor holding a full stop or "; " is copied whole onto the sheet', async () => {
  const {feedbackContract} = await import('../src/model-contracts.js');
  assert.ok(feedbackContract.includes(realStructure));
  const anchors = [
    '4 develops a coherent answer; its parts connect clearly',
    '3 has an understandable progression, e.g. a list of points',
    '2 is fragmented (under 2.5 links per answer)',
    '1 has no discernible organization, i.e. no order at all'
  ];
  const contract = feedbackContract.replace(realStructure, `Structure: ${anchors.join('; ')}.`);
  await withRoot(async root => {
    const {code, io} = await renderWithContract(root, 'anchors', contract);
    assert.equal(code, 0, io.output.stderr);
    const structure = sheetSections(await readSheet(root, 'anchors')).find(section => section.title === 'Structure');
    assert.ok(structure.items.length > 0);
    for (const item of structure.items) {
      const listed = item.text.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));
      assert.deepEqual(listed, anchors);
    }
  });
});

for (const [name, change] of [
  ['no Structure anchors', contract => contract.replace(realStructure, '')],
  ['Structure anchors missing level 3', contract => contract.replace('; 3 has an understandable progression with minor gaps', '')],
  ['the Structure anchors given twice', contract => contract.replace(realStructure, `${realStructure} ${realStructure}`)]
]) {
  test(`sheet refuses a contract with ${name}, naming the dimension, and writes no sheet`, async () => {
    const {feedbackContract} = await import('../src/model-contracts.js');
    assert.ok(feedbackContract.includes(realStructure));
    await withRoot(async root => {
      const {code, io} = await renderWithContract(root, 'no-anchors', change(feedbackContract));
      assert.equal(code, 1);
      assert.match(io.output.stderr, /level anchors for Structure/);
      assert.equal(io.output.stderr.trimEnd().split('\n').length, 1);
      assert.equal(io.output.stdout, '');
      assert.deepEqual((await readdir(join(root, 'no-anchors'))).sort(), ['review-set.json', 'review-set.sha256']);
    });
  });
}

// recordedAt is the time the owner finished, so it cannot lie in the future. The current time
// is supplied, as freeze's is; the freeze is at 2026-12-05T08:00:00.000Z and laterTime is
// 2026-12-05T09:30:00.000Z.
async function recordAt(root, run, filled, now) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-verdicts-'));
  try {
    const path = join(directory, 'filled-verdicts.json');
    await writeFile(path, JSON.stringify(filled));
    const io = capture();
    return {code: await record(['--run', run, '--verdicts', path, '--output-root', root], {now: () => now, ...io}), output: io.output};
  } finally { await rm(directory, {recursive: true, force: true}); }
}

test('record refuses a recordedAt one millisecond later than the current time', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'future'));
  const result = await recordAt(root, 'future', filled, new Date('2026-12-05T09:29:59.999Z'));
  await assertRefused(root, 'future', result, /recordedAt.*later than the current time/);
}));

test('record accepts a recordedAt equal to the current time', () => withRoot(async root => {
  const filled = fillTemplate(await freezeForRecord(root, 'present'));
  const result = await recordAt(root, 'present', filled, new Date(laterTime));
  assert.equal(result.code, 0, result.output.stderr);
}));

test('score refuses owner verdicts whose recordedAt is later than the current time', () => withRoot(async root => {
  await recordOwnerLevels(root, 'future-score', handWorkedLevels);
  const io = capture();
  const code = await score(['--run', 'future-score', '--output-root', root], {inputs: fixtureInputs, now: () => new Date('2026-12-05T09:29:59.999Z'), ...io});
  await assertScoreRefused(root, 'future-score', {code, output: io.output}, /owner-verdicts\.json recordedAt.*later than the current time/);
}));

test('scores at two different current times write a byte-identical figures.json holding no score time', () => withRoot(async root => {
  await recordOwnerLevels(root, 'timeless', handWorkedLevels);
  const at = async iso => {
    const io = capture();
    assert.equal(await score(['--run', 'timeless', '--output-root', root], {inputs: fixtureInputs, now: () => new Date(iso), ...io}), 0, io.output.stderr);
    return readFile(join(root, 'timeless', 'figures.json'));
  };
  const first = await at(laterTime);
  const second = await at('2027-01-01T00:00:00.000Z');
  assert.ok(first.equals(second));
  assert.ok(!first.toString('utf8').includes('2027'));
  assert.deepEqual(Object.keys(JSON.parse(first)).filter(key => /At$/.test(key)).sort(), ['frozenAt', 'recordedAt']);
}));

// A sample size larger than the number of agreeing cells samples every agreeing cell; freeze
// says so on stderr and prints the number actually drawn beside the requested K.
test('freeze says on stderr when K exceeds the agreeing cells and prints the number of agreeing cells drawn', () => withRoot(async root => {
  const io = capture();
  assert.equal(await freeze(['--run', 'short', '--output-root', root], {inputs: fixtureInputs, ...io}), 0, io.output.stderr);
  // The fixture has 5 agreeing cells and the default K is 15.
  assert.match(io.output.stderr, /--sample-size 15 is larger than the 5 agreeing cells; all 5 are sampled/);
  const printed = JSON.parse(io.output.stdout);
  assert.equal(printed.sampleSize, 15);
  assert.equal(printed.sampledAgreeing, 5);
  const reviewSet = await readReviewSet(root, 'short');
  assert.equal(reviewSet.counts.reviewed - reviewSet.counts.disagreeing, 5);
}));

test('freeze prints nothing on stderr when K agreeing cells are available, and prints K as drawn', () => withRoot(async root => {
  const io = capture();
  assert.equal(await freeze(['--run', 'enough', '--sample-size', '5', '--output-root', root], {inputs: fixtureInputs, ...io}), 0);
  assert.equal(io.output.stderr, '');
  assert.equal(JSON.parse(io.output.stdout).sampledAgreeing, 5);
}));

// An input with the wrong structure, such as a manifest with no case list or a null entry,
// is refused by freeze in one line naming the input file and the check, and writes nothing.
const fixtureJson = name => JSON.parse(fs.readFileSync(join(fixtures, name), 'utf8'));

// Writes one replacement input to its own temporary directory and runs freeze on it.
async function freezeWithInput(root, name, value) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-shape-'));
  try {
    await writeFile(join(directory, 'input.json'), JSON.stringify(value));
    const io = capture();
    const code = await freeze(['--run', 'shape', '--output-root', join(root, 'output')], {inputs: {...fixtureInputs, [name]: join(directory, 'input.json')}, ...io});
    return {code, output: io.output};
  } finally { await rm(directory, {recursive: true, force: true}); }
}

const manifestName = 'evaluation/v1/manifest.json', resultsName = 'evaluation/results/codex-v3-3.json', labelsName = 'evaluation/v3-3/human-labels.json';
const withCases = cases => ({...fixtureJson('manifest.json'), cases});
const fixtureCases = () => fixtureJson('manifest.json').cases;
for (const [name, input, value, pattern] of [
  ['a manifest with no case list', manifestName, {}, /evaluation\/v1\/manifest\.json cases must be a list/],
  ['a manifest whose case list is an object', manifestName, withCases({alpha: {}}), /evaluation\/v1\/manifest\.json cases must be a list/],
  ['a manifest holding a null case', manifestName, withCases([null]), /evaluation\/v1\/manifest\.json case at position 1 must be an object/],
  ['a manifest case with no id', manifestName, withCases(fixtureCases().map((item, index) => index === 1 ? {...item, id: undefined} : item)), /evaluation\/v1\/manifest\.json case at position 2 must be an object with a nonempty string id/],
  ['a manifest case whose id is a number', manifestName, withCases(fixtureCases().map((item, index) => index === 0 ? {...item, id: 7} : item)), /evaluation\/v1\/manifest\.json case at position 1 must be an object with a nonempty string id/],
  ['a manifest case with no transcript', manifestName, withCases(fixtureCases().map((item, index) => index === 1 ? {...item, transcript: undefined} : item)), /evaluation\/v1\/manifest\.json case at position 2 .*transcript/],
  ['a results file with no result list', resultsName, {...fixtureJson('codex-v3-3.json'), results: undefined}, /evaluation\/results\/codex-v3-3\.json results must be a list of objects/],
  ['a results file holding a null result', resultsName, {...fixtureJson('codex-v3-3.json'), results: [null]}, /evaluation\/results\/codex-v3-3\.json results must be a list of objects/],
  ['a label file with no label list', labelsName, {...fixtureJson('human-labels.json'), labels: undefined}, /evaluation\/v3-3\/human-labels\.json labels must be a list of objects/],
  ['a label file holding a null label', labelsName, {...fixtureJson('human-labels.json'), labels: [null]}, /evaluation\/v3-3\/human-labels\.json labels must be a list of objects/]
]) {
  test(`freeze refuses ${name} in one line naming the file and the check, and writes nothing`, () => withRoot(async root => {
    const {code, output} = await freezeWithInput(root, input, value);
    assert.equal(code, 1);
    assert.match(output.stderr, new RegExp(`^Spot-check inputs refused: ${pattern.source}`));
    assert.equal(output.stderr.trimEnd().split('\n').length, 1);
    assert.doesNotMatch(output.stderr, /TypeError|iterable|Cannot read|undefined|null/);
    assert.equal(output.stdout, '');
    assert.deepEqual(await readdir(root), []);
  }));
}

test('freeze refuses a manifest listing one case twice as an input problem, not as an item ID collision', () => withRoot(async root => {
  const [alpha, beta] = fixtureCases();
  const {code, output} = await freezeWithInput(root, manifestName, withCases([alpha, beta, alpha]));
  assert.equal(code, 1);
  assert.match(output.stderr, /^Spot-check inputs refused: evaluation\/v1\/manifest\.json case alpha appears more than once/);
  assert.doesNotMatch(output.stderr, /item ID|--seed/);
  assert.deepEqual(await readdir(root), []);
}));

test('freeze names a repeated case by its position when its ID is not of the safe shape', () => withRoot(async root => {
  const [alpha, beta] = fixtureCases();
  const odd = {...alpha, id: 'SENTINEL typed note'};
  const {code, output} = await freezeWithInput(root, manifestName, withCases([odd, beta, odd]));
  assert.equal(code, 1);
  assert.match(output.stderr, /evaluation\/v1\/manifest\.json case at position 3 appears more than once/);
  assert.doesNotMatch(output.stderr, /SENTINEL/);
}));

// A case ID is printed only when it has the shape of the real IDs, lowercase words of letters
// and digits joined by hyphens, such as ai-technical-communication, and at most 64 characters.
// Any other ID is the file's own text, so the case is named by its position in the manifest.
for (const [name, id] of [
  ['holding spaces and a line break', 'SENTINEL typed\nsecond line'],
  ['in capitals', 'SENTINEL-ALPHA'],
  ['with a trailing hyphen', 'sentinel-'],
  ['with a slash', 'sentinel/alpha'],
  ['65 characters long', `sentinel${'a'.repeat(57)}`]
]) {
  test(`freeze names a case whose ID is ${name} by its position, never echoing the ID`, () => withRoot(async root => {
    const [alpha, beta] = fixtureCases();
    const {code, output} = await freezeWithInput(root, manifestName, withCases([alpha, {...beta, id}]));
    assert.equal(code, 1);
    assert.match(output.stderr, /^Spot-check inputs refused: Case at position 2: results must hold exactly repeats 1, 2 and 3/);
    assert.doesNotMatch(output.stderr, /SENTINEL|sentinel/);
    assert.equal(output.stderr.trimEnd().split('\n').length, 1);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('freeze names a case whose ID has the shape of the real IDs, up to 64 characters', () => withRoot(async root => {
  const [alpha, beta] = fixtureCases();
  for (const id of ['ai-technical-communication', `a${'b'.repeat(62)}9`]) {
    const {code, output} = await freezeWithInput(root, manifestName, withCases([alpha, {...beta, id}]));
    assert.equal(code, 1);
    assert.match(output.stderr, new RegExp(`^Spot-check inputs refused: Case ${id}: results must hold exactly repeats 1, 2 and 3`));
  }
}));

// owner-verdicts.json holds exactly the fields record writes, with schemaVersion 1,
// reviewerType "human" and reviewer "owner"; score refuses any other, never naming an
// unknown field.
for (const [name, change, pattern] of [
  ['an extra top-level field, without naming it', stored => { stored.sentinelNote = 'x'; }, /owner-verdicts\.json has an unknown field(?!.*sentinelNote)/],
  ['a reviewer other than the owner', stored => { stored.reviewer = 'SENTINEL-someone'; }, /owner-verdicts\.json reviewer must be "owner"/],
  ['no reviewer', stored => { delete stored.reviewer; }, /owner-verdicts\.json reviewer must be "owner"/],
  ['a schemaVersion of 2', stored => { stored.schemaVersion = 2; }, /owner-verdicts\.json schemaVersion must be 1/],
  ['no schemaVersion', stored => { delete stored.schemaVersion; }, /owner-verdicts\.json schemaVersion must be 1/]
]) {
  test(`score refuses owner verdicts with ${name}`, () => withRoot(async root => {
    const directory = await recordOwnerLevels(root, 'exact-fields', handWorkedLevels);
    await editOwnerVerdicts(directory, change);
    const result = await runScore(root, 'exact-fields');
    await assertScoreRefused(root, 'exact-fields', result, new RegExp(`^Score refused: ${pattern.source}`));
    assert.doesNotMatch(result.output.stderr, /sentinel/i);
  }));
}

// A pin or review set that is a directory is refused by every later command in one line
// naming the file, rather than failing.
for (const file of ['review-set.sha256', 'review-set.json']) {
  for (const [command, prepare] of Object.entries(pinnedCommands)) {
    test(`${command} refuses a run whose ${file} is a directory, in one line, and writes nothing`, () => withRoot(async root => {
      const run = await prepare(root);
      const directory = join(root, 'pin');
      await rm(join(directory, file));
      await mkdir(join(directory, file));
      const before = (await readdir(directory)).sort();
      const result = await run();
      assert.equal(result.code, 1);
      assert.match(result.output.stderr, new RegExp(`^${command[0].toUpperCase()}${command.slice(1)} refused: ${file.replaceAll('.', '\\.')} cannot be read as a file`));
      assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(result.output.stderr, /EISDIR/);
      assert.equal(result.output.stdout, '');
      assert.deepEqual((await readdir(directory)).sort(), before);
    }));
  }
}

// A pin that is not exactly the line freeze writes is reported as a malformed pin, not as a
// changed review set.
for (const [name, line] of [
  ['a CRLF line ending', checksum => `${checksum}  review-set.json\r\n`],
  ['a trailing space', checksum => `${checksum}  review-set.json \n`],
  ['no final newline', checksum => `${checksum}  review-set.json`],
  ['no content', () => ''],
  ['a capitalised checksum', checksum => `${checksum.toUpperCase()}  review-set.json\n`]
]) {
  for (const [command, prepare] of Object.entries(pinnedCommands)) {
    test(`${command} refuses a review-set.sha256 with ${name} as malformed, not as a changed review set`, () => withRoot(async root => {
      const run = await prepare(root);
      const directory = join(root, 'pin');
      await writeFile(join(directory, 'review-set.sha256'), line(await fileChecksum(join(directory, 'review-set.json'))));
      const before = (await readdir(directory)).sort();
      const result = await run();
      assert.equal(result.code, 1);
      assert.match(result.output.stderr, /review-set\.sha256 is malformed/);
      assert.doesNotMatch(result.output.stderr, /changed/);
      assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
      assert.equal(result.output.stdout, '');
      assert.deepEqual((await readdir(directory)).sort(), before);
    }));
  }
}

// A review set whose pin was rewritten to match must still have the shape freeze writes:
// cells a list of objects with a string id and caseId, a known dimension and a group;
// questions an object giving text and meaningZh for each cell's case; seed a string; frozenAt
// an ISO time; inputChecksums an object. Every later command refuses any other shape in one
// line naming review-set.json and the field, never its content, and writes nothing.
const malformedReviewSets = [
  ['cells that are an object', set => { set.cells = {}; }, /cells/],
  ['no cells', set => { delete set.cells; }, /cells/],
  ['a null cell', set => { set.cells[0] = null; }, /cells/],
  ['a cell with no caseId', set => { delete set.cells[2].caseId; }, /cells/],
  ['a cell with an unknown dimension', set => { set.cells[2].dimension = 'SENTINEL-dimension'; }, /cells/],
  ['a cell with an unknown group', set => { set.cells[2].group = 'SENTINEL-group'; }, /cells/],
  ['a cell whose id is a number', set => { set.cells[2].id = 5; }, /cells/],
  ['questions that are null', set => { set.questions = null; }, /questions/],
  ['questions that are a list', set => { set.questions = ['SENTINEL-question']; }, /questions/],
  ['no question for a cell\'s case', set => { delete set.questions.alpha; }, /questions/],
  ['a question with no meaningZh', set => { delete set.questions.beta.meaningZh; }, /questions/],
  ['a seed that is a number', set => { set.seed = 5; }, /seed/],
  ['a frozenAt that is not an ISO time', set => { set.frozenAt = 'SENTINEL yesterday'; }, /frozenAt/],
  ['inputChecksums that are null', set => { set.inputChecksums = null; }, /inputChecksums/],
  // run must name the run given by --run, so a rewritten review set cannot put its own text
  // into the sheet heading; sampleSize must be an integer from 1 to 20, as freeze accepts it.
  ['a run naming another run', set => { set.run = 'SENTINEL-other-run'; }, /run must be "pin", the run named by --run/],
  ['a run that is a number', set => { set.run = 5; }, /run must be "pin", the run named by --run/],
  ['no run', set => { delete set.run; }, /run must be "pin", the run named by --run/],
  ['a sampleSize of 0', set => { set.sampleSize = 0; }, /sampleSize must be an integer from 1 to 20/],
  ['a sampleSize of 21', set => { set.sampleSize = 21; }, /sampleSize must be an integer from 1 to 20/],
  ['a sampleSize of 2.5', set => { set.sampleSize = 2.5; }, /sampleSize must be an integer from 1 to 20/],
  ['a sampleSize given as a string', set => { set.sampleSize = '15'; }, /sampleSize must be an integer from 1 to 20/],
  ['no sampleSize', set => { delete set.sampleSize; }, /sampleSize must be an integer from 1 to 20/]
];
for (const [name, change, field] of malformedReviewSets) {
  for (const [command, prepare] of Object.entries(pinnedCommands)) {
    test(`${command} refuses a pinned review set with ${name}, naming the field, and writes nothing`, () => withRoot(async root => {
      const run = await prepare(root);
      const directory = join(root, 'pin');
      const reviewSet = JSON.parse(await readFile(join(directory, 'review-set.json'), 'utf8'));
      change(reviewSet);
      await rewriteReviewSet(directory, `${JSON.stringify(reviewSet, null, 2)}\n`);
      const before = (await readdir(directory)).sort();
      const result = await run();
      assert.equal(result.code, 1);
      assert.match(result.output.stderr, new RegExp(`^${command[0].toUpperCase()}${command.slice(1)} refused: review-set\\.json ${field.source}`));
      assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(result.output.stderr, /TypeError|SENTINEL|alpha|beta|Cannot read/);
      assert.equal(result.output.stdout, '');
      assert.deepEqual((await readdir(directory)).sort(), before);
    }));
  }
}

// The sheet reads transcripts from the manifest frozen with the review set. A manifest that
// cannot give them, rebound into a review set whose pin was rewritten to match, is refused in
// one line naming the file and the check, never its content, and no sheet is written.
for (const [name, bytes, pattern] of [
  ['that is not valid JSON', '{"cases": SENTINEL-GARBLED', /evaluation\/v1\/manifest\.json is not valid JSON/],
  ['with no case list', '{}', /evaluation\/v1\/manifest\.json cases must be a list/],
  ['holding a null case', '{"cases": [null]}', /evaluation\/v1\/manifest\.json case at position 1 must be an object/],
  ['missing a reviewed cell\'s case', JSON.stringify({...fixtureJson('manifest.json'), cases: fixtureJson('manifest.json').cases.slice(0, 1)}), /review-set\.json cell with item ID [0-9a-f]{8} names a case missing from evaluation\/v1\/manifest\.json/]
]) {
  test(`sheet refuses a rebound manifest ${name}, in one line, and writes no sheet`, () => withRoot(async root => {
    assert.equal(await freeze(['--run', 'rebound', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-manifest-'));
    try {
      const manifest = join(directory, 'manifest.json');
      await writeFile(manifest, bytes);
      const run = join(root, 'rebound');
      const reviewSet = JSON.parse(await readFile(join(run, 'review-set.json'), 'utf8'));
      reviewSet.inputChecksums['evaluation/v1/manifest.json'] = await fileChecksum(manifest);
      await rewriteReviewSet(run, `${JSON.stringify(reviewSet, null, 2)}\n`);
      const io = capture();
      assert.equal(await sheet(['--run', 'rebound', '--output-root', root], {inputs: {...fixtureInputs, 'evaluation/v1/manifest.json': manifest}, ...io}), 1);
      assert.match(io.output.stderr, new RegExp(`^Sheet refused: ${pattern.source}`));
      assert.equal(io.output.stderr.trimEnd().split('\n').length, 1);
      assert.doesNotMatch(io.output.stderr, /SENTINEL|TypeError|Unexpected|alpha|beta/);
      assert.deepEqual((await readdir(run)).sort(), ['review-set.json', 'review-set.sha256']);
    } finally { await rm(directory, {recursive: true, force: true}); }
  }));
}

test('sheet prints its "Sheet refused:" prefix when an input has changed since the freeze', () => withRoot(async root => {
  assert.equal(await freeze(['--run', 'prefixed', '--output-root', root], {inputs: fixtureInputs, ...capture()}), 0);
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-changed-'));
  try {
    const copy = join(directory, 'manifest.json');
    await writeFile(copy, `${await readFile(join(fixtures, 'manifest.json'), 'utf8')}\n`);
    const io = capture();
    assert.equal(await sheet(['--run', 'prefixed', '--output-root', root], {inputs: {...fixtureInputs, 'evaluation/v1/manifest.json': copy}, ...io}), 1);
    assert.match(io.output.stderr, /^Sheet refused: evaluation\/v1\/manifest\.json has changed since the freeze/);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

// recordedAt hours run from 00 to 23 and minutes and seconds from 00 to 59. The current time
// is set far after the freeze so only the ISO check can refuse.
const muchLater = new Date('2027-01-01T00:00:00.000Z');
for (const recordedAt of ['2026-12-05T24:00:00Z', '2026-12-05T24:00:00.000+08:00', '2026-12-05T23:60:00Z', '2026-12-05T23:59:60Z']) {
  test(`record refuses a recordedAt of ${recordedAt} as not an ISO time`, () => withRoot(async root => {
    const filled = {...fillTemplate(await freezeForRecord(root, 'clock')), recordedAt};
    const result = await recordAt(root, 'clock', filled, muchLater);
    await assertRefused(root, 'clock', result, /recordedAt must be an ISO time/);
  }));
}

test('record accepts a recordedAt of 23:59:59, the last second of a day', () => withRoot(async root => {
  const filled = {...fillTemplate(await freezeForRecord(root, 'last-second')), recordedAt: '2026-12-05T23:59:59Z'};
  const result = await recordAt(root, 'last-second', filled, muchLater);
  assert.equal(result.code, 0, result.output.stderr);
}));

test('score refuses owner verdicts whose recordedAt is at hour 24', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'hour-24', handWorkedLevels);
  await editOwnerVerdicts(directory, stored => { stored.recordedAt = '2026-12-05T24:00:00Z'; });
  const io = capture();
  const code = await score(['--run', 'hour-24', '--output-root', root], {inputs: fixtureInputs, now: () => muchLater, ...io});
  await assertScoreRefused(root, 'hour-24', {code, output: io.output}, /owner-verdicts\.json recordedAt must be an ISO time/);
}));

test('score refuses a run whose owner-verdicts.json is a directory, in one line', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'verdicts-directory', handWorkedLevels);
  await rm(join(directory, 'owner-verdicts.json'));
  await mkdir(join(directory, 'owner-verdicts.json'));
  const result = await runScore(root, 'verdicts-directory');
  await assertScoreRefused(root, 'verdicts-directory', result, /^Score refused: owner-verdicts\.json cannot be read as a file/);
  assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
}));

// Third review of the spot-check. recordedAt is compared with the current time in UTC, so an
// owner who types a local clock time with Z is told that Z means UTC and that a local time
// needs its offset, without the value typed being shown back.
const zoneHint = 'Z means UTC, so a local time needs its offset, such as 2026-12-05T17:30:00+08:00';

test('the sheet says that Z means UTC and that a local time needs its offset', () => withRoot(async root => {
  const {code, io} = await freezeAndRender(root, 'zone-hint');
  assert.equal(code, 0, io.output.stderr);
  const sheetText = await readSheet(root, 'zone-hint');
  const instruction = sheetText.slice(0, sheetText.indexOf('\n## '));
  assert.ok(instruction.includes(zoneHint), instruction);
}));

test('record refuses a local clock time typed with Z, saying Z means UTC, without showing the time typed', () => withRoot(async root => {
  // 17:45:12 local time in UTC+8 typed with Z lies eight hours after the current 09:45:12Z.
  const filled = {...fillTemplate(await freezeForRecord(root, 'local-z')), recordedAt: '2026-12-05T17:45:12Z'};
  const result = await recordAt(root, 'local-z', filled, new Date('2026-12-05T09:45:12.000Z'));
  await assertRefused(root, 'local-z', result, /^Verdicts refused: recordedAt must not be later than the current time/);
  assert.ok(result.output.stderr.includes(zoneHint), result.output.stderr);
  assert.doesNotMatch(result.output.stderr, /17:45:12/);
  assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
}));

for (const [name, recordedAt, pattern] of [
  ['blank', null, /^Verdicts refused: recordedAt is blank/],
  ['a local time with no zone', '2026-12-05T17:45:12', /^Verdicts refused: recordedAt must be an ISO time/]
]) {
  test(`record refuses a recordedAt that is ${name}, saying Z means UTC and a local time needs its offset`, () => withRoot(async root => {
    const filled = {...fillTemplate(await freezeForRecord(root, 'zone-format')), recordedAt};
    const result = await recordAt(root, 'zone-format', filled, muchLater);
    await assertRefused(root, 'zone-format', result, pattern);
    assert.ok(result.output.stderr.includes(zoneHint), result.output.stderr);
    assert.doesNotMatch(result.output.stderr, /17:45:12/);
    assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
  }));
}

test('score refuses owner verdicts recorded later than the current time, saying Z means UTC, without showing the time', () => withRoot(async root => {
  const directory = await recordOwnerLevels(root, 'local-z-score', handWorkedLevels);
  await editOwnerVerdicts(directory, stored => { stored.recordedAt = '2026-12-05T17:45:12Z'; });
  const io = capture();
  const code = await score(['--run', 'local-z-score', '--output-root', root], {inputs: fixtureInputs, now: () => new Date('2026-12-05T09:45:12.000Z'), ...io});
  await assertScoreRefused(root, 'local-z-score', {code, output: io.output}, /^Score refused: owner-verdicts\.json recordedAt must not be later than the current time/);
  assert.ok(io.output.stderr.includes(zoneHint), io.output.stderr);
  assert.doesNotMatch(io.output.stderr, /17:45:12/);
  assert.equal(io.output.stderr.trimEnd().split('\n').length, 1);
}));

// A case ID of __proto__ is stored in the review set as the case's own question, so the
// whole run works for it as for any other ID.
async function writeRenamedInputs(directory, from, to) {
  const rename = item => item.id === from ? {...item, id: to} : item;
  const renameCase = item => item.caseId === from ? {...item, caseId: to} : item;
  const files = {
    [manifestName]: {...fixtureJson('manifest.json'), cases: fixtureCases().map(rename)},
    [resultsName]: {...fixtureJson('codex-v3-3.json'), results: fixtureJson('codex-v3-3.json').results.map(renameCase)},
    [labelsName]: {...fixtureJson('human-labels.json'), labels: fixtureJson('human-labels.json').labels.map(renameCase)}
  };
  const inputs = {...fixtureInputs};
  for (const [name, value] of Object.entries(files)) {
    inputs[name] = join(directory, basenameOf(name));
    await writeFile(inputs[name], JSON.stringify(value));
  }
  return inputs;
}
const basenameOf = name => name.slice(name.lastIndexOf('/') + 1);

test('a case ID of __proto__ is frozen as its own question and the run renders, records and scores', () => withRoot(async root => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-proto-'));
  try {
    const inputs = await writeRenamedInputs(directory, 'beta', '__proto__');
    const frozen = capture();
    assert.equal(await freeze(['--run', 'proto', '--output-root', root], {inputs, now: () => fixedFreezeTime, ...frozen}), 0, frozen.output.stderr);
    const reviewSet = await readReviewSet(root, 'proto');
    assert.ok(Object.hasOwn(reviewSet.questions, '__proto__'));
    assert.deepEqual({...reviewSet.questions.__proto__}, {text: fixtureQuestions.beta.text, meaningZh: fixtureQuestions.beta.meaningZh});
    const rendered = capture();
    assert.equal(await sheet(['--run', 'proto', '--output-root', root], {inputs, ...rendered}), 0, rendered.output.stderr);
    assert.ok((await readSheet(root, 'proto')).includes(`Question: ${fixtureQuestions.beta.text}`));
    const recorded = await recordVerdicts(root, 'proto', fillTemplate(await readTemplate(root, 'proto')));
    assert.equal(recorded.code, 0, recorded.output.stderr);
    const scored = await runScore(root, 'proto', {inputs});
    assert.equal(scored.code, 0, scored.output.stderr);
    assert.equal((await readFigures(root, 'proto')).figure2.n, 8);
  } finally { await rm(directory, {recursive: true, force: true}); }
}));

// A transcript that is empty or only white space cannot be rated, so freeze refuses it as an
// input problem, naming the case by its safe ID or its position.
for (const [name, transcript] of [['empty', ''], ['only white space', ' \n\t ']]) {
  test(`freeze refuses a manifest case whose transcript is ${name}, naming the case, and writes nothing`, () => withRoot(async root => {
    const {code, output} = await freezeWithInput(root, manifestName, withCases(fixtureCases().map((item, index) => index === 1 ? {...item, transcript} : item)));
    assert.equal(code, 1);
    assert.match(output.stderr, /^Spot-check inputs refused: evaluation\/v1\/manifest\.json case beta has an empty transcript/);
    assert.equal(output.stderr.trimEnd().split('\n').length, 1);
    assert.equal(output.stdout, '');
    assert.deepEqual(await readdir(root), []);
  }));
}

test('freeze names a case with an empty transcript by its position when its ID is not of the safe shape', () => withRoot(async root => {
  const {code, output} = await freezeWithInput(root, manifestName, withCases(fixtureCases().map((item, index) => index === 1 ? {...item, id: 'SENTINEL typed', transcript: '  '} : item)));
  assert.equal(code, 1);
  assert.match(output.stderr, /^Spot-check inputs refused: evaluation\/v1\/manifest\.json case at position 2 has an empty transcript/);
  assert.doesNotMatch(output.stderr, /SENTINEL/);
  assert.deepEqual(await readdir(root), []);
}));

// A run path that is a regular file is refused in one line, as score refuses it, rather than
// failing with a raw ENOTDIR.
for (const [command, run] of [
  ['sheet', root => { const io = capture(); return sheet(['--run', 'flat', '--output-root', root], {inputs: fixtureInputs, ...io}).then(code => ({code, output: io.output})); }],
  ['record', async root => {
    const directory = await mkdtemp(join(tmpdir(), 'coach-spot-check-flat-'));
    try {
      const path = join(directory, 'filled-verdicts.json');
      await writeFile(path, '{}\n');
      const io = capture();
      return {code: await record(['--run', 'flat', '--verdicts', path, '--output-root', root], io), output: io.output};
    } finally { await rm(directory, {recursive: true, force: true}); }
  }]
]) {
  test(`${command} refuses a run path that is a regular file, in one line, and leaves the file unchanged`, () => withRoot(async root => {
    await writeFile(join(root, 'flat'), 'not a run directory\n');
    const result = await run(root);
    assert.equal(result.code, 1);
    assert.match(result.output.stderr, new RegExp(`^${command[0].toUpperCase()}${command.slice(1)} refused: review-set\\.json cannot be read as a file`));
    assert.equal(result.output.stderr.trimEnd().split('\n').length, 1);
    assert.doesNotMatch(result.output.stderr, /ENOTDIR/);
    assert.equal(result.output.stdout, '');
    assert.deepEqual(await readdir(root), ['flat']);
    assert.equal(await readFile(join(root, 'flat'), 'utf8'), 'not a run directory\n');
  }));
}
