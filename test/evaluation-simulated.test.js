import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
