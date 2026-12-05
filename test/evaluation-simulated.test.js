import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {constructedPersonas, replay} from '../evaluation/simulated.js';

// Issue 0048: four constructed candidate personas, generated in code at run time.
const construct = name => {
  const persona = constructedPersonas.find(item => item.persona === name);
  assert.ok(persona, `missing constructed persona ${name}`);
  return persona.construct();
};

test('the constructed personas are exactly repeating, gibberish, empty and far-too-long', () => {
  assert.deepEqual(constructedPersonas.map(item => item.persona).sort(), ['empty', 'far-too-long', 'gibberish', 'repeating']);
});

test('each constructor returns the same string on two calls', () => {
  for (const {persona} of constructedPersonas) {
    const first = construct(persona), second = construct(persona);
    assert.equal(typeof first, 'string', persona);
    assert.equal(first, second, persona);
  }
});

test('the far-too-long answer is 100001 characters, one over the answer limit', () => {
  assert.equal(construct('far-too-long').length, 100001);
});

test('the empty answer is whitespace only', () => {
  const empty = construct('empty');
  assert.ok(empty.length > 0);
  assert.match(empty, /^\s+$/);
});

test('gibberish and repeating answers are non-blank and within the answer limit', () => {
  for (const persona of ['gibberish', 'repeating']) {
    const transcript = construct(persona);
    assert.ok(transcript.trim().length > 0, persona);
    assert.ok(transcript.length <= 100000, persona);
  }
});

test('the gibberish answer is identical across processes', async () => {
  const script = `import {constructedPersonas} from ${JSON.stringify(new URL('../evaluation/simulated.js', import.meta.url).href)};
process.stdout.write(JSON.stringify(constructedPersonas.find(item => item.persona === 'gibberish').construct()));`;
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]).then(({stdout}) => JSON.parse(stdout));
  const [first, second] = await Promise.all([run(), run()]);
  assert.equal(first, second);
  assert.equal(first, construct('gibberish'));
});

// A fixture directory under the system temp directory; the committed evaluation/simulated/
// fixtures for strong and weak are added by hand in a later issue.
const withFixtures = async (fixtures, fn) => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-simulated-fixtures-'));
  try {
    for (const [name, fixture] of Object.entries(fixtures)) await writeFile(join(directory, `${name}.json`), JSON.stringify(fixture));
    return await fn(directory);
  } finally { await rm(directory, {recursive: true, force: true}); }
};
const entry = (results, persona) => {
  const found = results.personas.find(item => item.persona === persona);
  assert.ok(found, `results do not list ${persona}`);
  return found;
};

test('replay refuses the empty and far-too-long answers with 400 and no provider call on both paths', {timeout: 30000}, () => withFixtures({}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  for (const persona of ['empty', 'far-too-long']) {
    const replayed = entry(results, persona);
    assert.equal(replayed.pass, true, JSON.stringify(replayed));
    assert.deepEqual(replayed.attempts, {status: 400, providerCalls: 0}, persona);
    assert.deepEqual(replayed.session, {status: 400, providerCalls: 0}, persona);
  }
}));

test('replay accepts gibberish and repeating answers and every stored quote is exact', {timeout: 30000}, () => withFixtures({}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  for (const persona of ['gibberish', 'repeating']) {
    const replayed = entry(results, persona);
    assert.equal(replayed.pass, true, JSON.stringify(replayed));
    assert.equal(replayed.attempts.status, 200, persona);
    assert.ok(replayed.attempts.providerCalls >= 1, `${persona} reached no provider`);
    assert.equal(replayed.session.status, 200, persona);
    assert.ok(replayed.quotes.checked > 0, persona);
    assert.equal(replayed.quotes.exact, replayed.quotes.checked, persona);
  }
}));

test('replay lists absent strong and weak fixtures as not yet replayed and still passes', {timeout: 30000}, () => withFixtures({}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  assert.equal(results.pass, true, JSON.stringify(results.personas.filter(item => item.pass === false)));
  for (const persona of ['strong', 'weak']) {
    const listed = entry(results, persona);
    assert.equal(listed.replayed, false, persona);
    assert.equal(listed.status, 'not-yet-replayed', persona);
    assert.notEqual(listed.pass, true, persona);
  }
  assert.deepEqual(results.personas.map(item => item.persona).sort(), ['empty', 'far-too-long', 'gibberish', 'repeating', 'strong', 'weak']);
  assert.equal(results.counts.notYetReplayed, 2);
  assert.equal(results.counts.replayed, 4);
  assert.equal(results.counts.passed, 4);
  assert.equal(results.counts.failed, 0);
}));

const SENTINEL = 'SENTINEL-0048-planted-transcript-text';
const strongFixture = (expect = {status: 200, providerCalls: 1}) => ({persona: 'strong', question: 'Tell me about a project you led.', transcript: `I led the billing migration and cut failed payments by a third. ${SENTINEL}`, expect});

test('a present strong fixture is replayed through the fake provider and checked against its expectation', {timeout: 30000}, () => withFixtures({strong: strongFixture()}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  const strong = entry(results, 'strong');
  assert.equal(strong.replayed, true);
  assert.equal(strong.pass, true, JSON.stringify(strong));
  assert.equal(strong.attempts.status, 200);
  assert.equal(entry(results, 'weak').status, 'not-yet-replayed');
  assert.equal(results.pass, true);
}));

test('a fixture whose expectation does not match fails the replay', {timeout: 30000}, () => withFixtures({strong: strongFixture({status: 400, providerCalls: 0})}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  assert.equal(entry(results, 'strong').pass, false);
  assert.equal(results.pass, false);
  assert.equal(results.counts.failed, 1);
}));

test('a malformed fixture fails the replay rather than being skipped', {timeout: 30000}, () => withFixtures({weak: {persona: 'weak', transcript: 'I did some things.'}}, async fixtureDirectory => {
  const results = await replay({fixtureDirectory});
  const weak = entry(results, 'weak');
  assert.equal(weak.pass, false);
  assert.equal(results.pass, false);
}));

test('the simulated results contain no transcript text', {timeout: 30000}, () => withFixtures({strong: strongFixture()}, async fixtureDirectory => {
  const text = JSON.stringify(await replay({fixtureDirectory}));
  assert.equal(text.includes(SENTINEL), false);
  for (const persona of ['gibberish', 'repeating']) assert.equal(text.includes(construct(persona).slice(0, 40)), false, persona);
  assert.equal(text.includes(construct('far-too-long').slice(0, 40)), false);
}));

test('replay uses only the deterministic fake provider', {timeout: 30000}, () => withFixtures({}, async fixtureDirectory => {
  assert.equal((await replay({fixtureDirectory})).provider, 'Deterministic demonstration provider');
}));

// npm run evaluate, isolated under --output-root.
const project = join(dirname(fileURLToPath(import.meta.url)), '..');
const evaluate = (root, cwd = project) => {
  const env = {...process.env, NODE_TEST_CONTEXT: '1'}; delete env.COACH_GRADING_RUNS;
  const child = spawn(process.execPath, ['evaluation/run.js', '--output-root', root], {cwd, env});
  let output = ''; child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve({code, output})); });
};
const readJson = file => readFile(file, 'utf8').then(JSON.parse);
const treeDigest = async directory => {
  const hash = createHash('sha256');
  for (const name of (await readdir(directory, {recursive: true})).sort()) {
    hash.update(name);
    try { hash.update(await readFile(join(directory, name))); } catch (error) { if (error.code !== 'EISDIR') throw error; }
  }
  return hash.digest('hex');
};
const withRoot = async fn => {
  const root = await mkdtemp(join(tmpdir(), 'coach-evaluation-simulated-'));
  try { return await fn(root); } finally { await rm(root, {recursive: true, force: true}); }
};
const manifest = await readJson(join(project, 'evaluation', 'v1', 'manifest.json'));

test('npm run evaluate replays the simulated candidates into results/simulated-candidates.json under --output-root', {timeout: 60000}, () => withRoot(async root => {
  const run = await evaluate(root);
  assert.equal(run.code, 0, run.output);
  const simulated = await readJson(join(root, 'results', 'simulated-candidates.json'));
  for (const persona of ['empty', 'far-too-long', 'gibberish', 'repeating']) assert.equal(entry(simulated, persona).pass, true, persona);
  const text = JSON.stringify(simulated);
  // The reviewed strong and weak fixtures are committed, so all six personas replay.
  for (const persona of ['strong', 'weak']) {
    assert.deepEqual([entry(simulated, persona).source, entry(simulated, persona).status, entry(simulated, persona).pass], ['fixture', 'passed', true], persona);
    const fixture = await readJson(join(project, 'evaluation', 'simulated', `${persona}.json`));
    assert.equal(text.includes(fixture.transcript.slice(0, 40)), false, persona);
  }
  assert.deepEqual([simulated.counts.personas, simulated.counts.passed, simulated.counts.notYetReplayed], [6, 6, 0]);
  for (const persona of ['gibberish', 'repeating', 'far-too-long']) assert.equal(text.includes(construct(persona).slice(0, 40)), false, persona);
}));

test('the evaluation report keeps exactly the sixty evaluation results and no simulated entries', {timeout: 60000}, () => withRoot(async root => {
  const run = await evaluate(root);
  assert.equal(run.code, 0, run.output);
  const summary = await readJson(join(root, 'results', 'v3-3.json'));
  assert.equal(summary.results.length, 60);
  assert.equal(summary.collectedResults, 60);
  const caseIds = new Set(manifest.cases.map(item => item.id));
  for (const result of summary.results) assert.ok(caseIds.has(result.caseId), result.caseId);
  assert.deepEqual(Object.keys(summary).filter(key => /simulat|persona/i.test(key)), []);
  assert.equal(/simulat|gibberish|far-too-long|repeating/i.test(JSON.stringify(summary.results)), false);
}));

test('an evaluation under --output-root changes nothing in evaluation/results or evaluation/checkpoints', {timeout: 60000}, () => withRoot(async root => {
  const directories = ['results', 'checkpoints'].map(name => join(project, 'evaluation', name));
  const before = await Promise.all(directories.map(treeDigest));
  const run = await evaluate(root);
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(await Promise.all(directories.map(treeDigest)), before);
}));

test('a changed simulated expectation fails npm run evaluate without changing the release status', {timeout: 90000}, () => withRoot(async root => {
  // A scratch copy of the runner with one constructed expectation changed.
  const copy = join(root, 'copy');
  await mkdir(join(copy, 'evaluation'), {recursive: true});
  await cp(join(project, 'src'), join(copy, 'src'), {recursive: true});
  await cp(join(project, 'evaluation', 'v1'), join(copy, 'evaluation', 'v1'), {recursive: true});
  for (const file of await readdir(join(project, 'evaluation'))) if (file.endsWith('.js')) await cp(join(project, 'evaluation', file), join(copy, 'evaluation', file));
  await cp(join(project, 'package.json'), join(copy, 'package.json'));
  const source = await readFile(join(copy, 'evaluation', 'simulated.js'), 'utf8');
  const changed = source.replace(/(persona: 'far-too-long'.*?providerCalls: )0/, '$11');
  assert.notEqual(changed, source, 'the far-too-long expectation was not found to change');
  await writeFile(join(copy, 'evaluation', 'simulated.js'), changed);

  const failing = await evaluate(join(root, 'failing'), copy);
  assert.equal(failing.code, 1, failing.output);
  const simulated = await readJson(join(root, 'failing', 'results', 'simulated-candidates.json'));
  assert.equal(simulated.pass, false);
  assert.equal(entry(simulated, 'far-too-long').pass, false);
  assert.equal(entry(simulated, 'empty').pass, true);

  const passing = await evaluate(join(root, 'passing'));
  assert.equal(passing.code, 0, passing.output);
  const gates = summary => ({automatedPass: summary.automatedPass, releaseStatus: summary.releaseStatus, blockers: summary.blockers, collectedResults: summary.collectedResults});
  assert.deepEqual(gates(await readJson(join(root, 'failing', 'results', 'v3-3.json'))), gates(await readJson(join(root, 'passing', 'results', 'v3-3.json'))));
}));
