import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {constructedPersonas} from '../evaluation/simulated.js';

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
