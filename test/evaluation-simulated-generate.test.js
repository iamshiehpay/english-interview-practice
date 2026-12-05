import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {generate} from '../evaluation/simulated.js';

// Issue 0049: `node evaluation/simulated.js generate --accept-provider-cost` generates the
// model-played strong and weak candidates with a live provider, under its own request cap.
// No test here reaches a network: the live provider is always a test double.
const project = join(dirname(fileURLToPath(import.meta.url)), '..');

const withRoot = async fn => {
  const root = await mkdtemp(join(tmpdir(), 'coach-simulated-generate-'));
  try { return await fn(root); } finally { await rm(root, {recursive: true, force: true}); }
};

// A stand-in for a live language model with every method call counted.
function countingStub() {
  const counter = {calls: 0, created: 0};
  const target = {name: 'Stub / counting', model: 'stub', external: true, async json() { return {}; }, async feedback() { return {}; }};
  const provider = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver);
      if (typeof value !== 'function') return value;
      return function (...args) { counter.calls++; return value.apply(this, args); };
    }
  });
  return {counter, createLanguageModel: () => { counter.created++; return provider; }};
}

// Captures what the command prints.
function capture() {
  const output = {stdout: '', stderr: ''};
  return {output, stdout: {write: text => { output.stdout += text; }}, stderr: {write: text => { output.stderr += text; }}};
}

const claudeEnv = {COACH_LANGUAGE_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'test-key-never-used'};

test('without --accept-provider-cost the command exits non-zero and calls the provider 0 times', () => withRoot(async root => {
  const {counter, createLanguageModel} = countingStub();
  const io = capture();
  const code = await generate(['--output-root', root], {env: claudeEnv, createLanguageModel, ...io});
  assert.notEqual(code, 0);
  assert.equal(counter.calls, 0);
  assert.equal(counter.created, 0);
  assert.match(io.output.stderr, /--accept-provider-cost/);
  assert.deepEqual(await readdir(root), []);
}));

test('without --accept-provider-cost the command refuses even with --max-requests', () => withRoot(async root => {
  const {counter, createLanguageModel} = countingStub();
  const code = await generate(['--max-requests', '3', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.notEqual(code, 0);
  assert.equal(counter.calls, 0);
}));

for (const [label, env] of [['unset', {}], ['fake', {COACH_LANGUAGE_PROVIDER: 'fake'}]]) {
  test(`with the language provider ${label}, the command names the fake provider as unsupported and makes 0 calls`, () => withRoot(async root => {
    const {counter, createLanguageModel} = countingStub();
    const io = capture();
    const code = await generate(['--accept-provider-cost', '--output-root', root], {env, createLanguageModel, ...io});
    assert.notEqual(code, 0);
    assert.equal(counter.calls, 0);
    assert.equal(counter.created, 0);
    assert.match(io.output.stderr, /fake/);
    assert.match(io.output.stderr, /not supported|unsupported/i);
    assert.deepEqual(await readdir(root), []);
  }));
}

// The command line itself, run as a separate process with no provider configured.
const cli = (args, env) => {
  const childEnv = {...process.env, ...env};
  for (const name of Object.keys(childEnv)) if (name.startsWith('COACH_') && !(name in env)) delete childEnv[name];
  const child = spawn(process.execPath, ['evaluation/simulated.js', ...args], {cwd: project, env: childEnv});
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve({code, stdout, stderr})); });
};

test('node evaluation/simulated.js generate without the flag exits non-zero and writes nothing', () => withRoot(async root => {
  const run = await cli(['generate', '--output-root', root], {});
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /--accept-provider-cost/);
  assert.equal(run.stdout, '');
  assert.deepEqual(await readdir(root), []);
}));

test('node evaluation/simulated.js generate under the fake provider exits non-zero naming it', () => withRoot(async root => {
  const run = await cli(['generate', '--accept-provider-cost', '--output-root', root], {COACH_LANGUAGE_PROVIDER: 'fake'});
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /fake/);
  assert.equal(run.stdout, '');
  assert.deepEqual(await readdir(root), []);
}));

test('node evaluation/simulated.js with no command exits non-zero with usage and runs nothing', async () => {
  const run = await cli([], {});
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /generate/);
  assert.equal(run.stdout, '');
});
