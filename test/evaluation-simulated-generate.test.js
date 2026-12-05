import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, relative, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {generate} from '../evaluation/simulated.js';
import {readAttemptLedger} from '../evaluation/checkpoints.js';
import {FakeLanguageModel} from '../src/providers.js';
import {AppError} from '../src/domain.js';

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

// A stand-in for a live language model: the generation request names the persona it plays,
// and the feedback request is rated by the deterministic fake, so its output is valid.
// `generation` and `feedback` replace either answer; every call is logged by persona.
function liveStub({generation = context => ({transcript: `As a ${context.persona} candidate, I would design the API around clear error handling.`}), feedback = transcript => new FakeLanguageModel().feedback({transcript})} = {}) {
  const log = [], personaOf = new Map();
  const provider = {
    name: 'Stub / live stand-in', model: 'stub', external: true,
    async json(instructions, context) {
      log.push({call: 'generation', persona: context.persona});
      const answer = await generation(context);
      if (typeof answer?.transcript === 'string') personaOf.set(answer.transcript, context.persona);
      return answer;
    },
    async feedback({transcript}) {
      log.push({call: 'feedback', persona: personaOf.get(transcript) ?? 'unknown'});
      return feedback(transcript);
    }
  };
  return {log, createLanguageModel: () => provider};
}

// The ledger is the only *.attempts.json file in the output root; read it through the
// evaluation ledger reader with the identity it was written with.
async function ledgerEntries(root) {
  const files = (await readdir(root)).filter(name => name.endsWith('.attempts.json'));
  assert.equal(files.length, 1, `expected one ledger, found ${files}`);
  const path = join(root, files[0]);
  const {identity} = JSON.parse(await readFile(path, 'utf8'));
  return readAttemptLedger(path, {identity});
}

test('with valid answers the command generates strong then weak, four requests, and exits 0', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub();
  const io = capture();
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io});
  assert.equal(code, 0, io.output.stderr);
  assert.deepEqual(log, [
    {call: 'generation', persona: 'strong'}, {call: 'feedback', persona: 'strong'},
    {call: 'generation', persona: 'weak'}, {call: 'feedback', persona: 'weak'}
  ]);
  assert.equal((await ledgerEntries(root)).length, 4);
}));

test('the call log shows only the persona names strong and weak', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub();
  await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.deepEqual([...new Set(log.map(entry => entry.persona))].sort(), ['strong', 'weak']);
}));

test('with --max-requests 3 the command stops after 3 requests, exits non-zero, and its ledger holds 3 entries', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub();
  const io = capture();
  const code = await generate(['--accept-provider-cost', '--max-requests', '3', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io});
  assert.notEqual(code, 0);
  assert.equal(log.length, 3);
  assert.equal((await ledgerEntries(root)).length, 3);
  assert.match(io.output.stderr, /3\/3/);
}));

test('with --max-requests 1 the command makes one request and stops', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub();
  const code = await generate(['--accept-provider-cost', '--max-requests', '1', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.notEqual(code, 0);
  assert.equal(log.length, 1);
  assert.equal((await ledgerEntries(root)).length, 1);
}));

for (const value of ['0', '-1', '2.5', 'many']) {
  test(`--max-requests ${value} is refused before any call`, () => withRoot(async root => {
    const {log, createLanguageModel} = liveStub();
    const code = await generate(['--accept-provider-cost', '--max-requests', value, '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
    assert.notEqual(code, 0);
    assert.equal(log.length, 0);
    assert.deepEqual(await readdir(root), []);
  }));
}

test('with no --max-requests and an answer that is never valid, the command makes exactly 12 requests and exits non-zero', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub({generation: () => ({answer: 'not the contract'})});
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.notEqual(code, 0);
  assert.equal(log.length, 12);
  assert.equal((await ledgerEntries(root)).length, 12);
}));

test('with no --max-requests and feedback that is never valid, the command makes exactly 12 requests and exits non-zero', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub({feedback: () => ({ratings: {}})});
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.notEqual(code, 0);
  assert.equal(log.length, 12);
  assert.equal((await ledgerEntries(root)).length, 12);
}));

test('a blank or over-long generated answer counts as invalid output', () => withRoot(async root => {
  let turn = 0;
  const answers = [{transcript: '   '}, {transcript: 'x'.repeat(100001)}];
  const {log, createLanguageModel} = liveStub({generation: context => answers[turn++] ?? {transcript: `A ${context.persona} answer about testing the API.`}});
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()});
  assert.equal(code, 0);
  assert.equal(log.length, 6);
}));

test('a provider failure that is not invalid output stops the run after that one counted request', () => withRoot(async root => {
  const {log, createLanguageModel} = liveStub({generation: () => { throw new AppError('External provider request failed (HTTP 401): detail', 502, 'External provider request failed (HTTP 401)'); }});
  const io = capture();
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io});
  assert.notEqual(code, 0);
  assert.equal(log.length, 1);
  assert.equal((await ledgerEntries(root)).length, 1);
  assert.match(io.output.stderr, /HTTP 401/);
}));

// Checksums of everything the generation command must leave alone.
async function protectedDigest() {
  const hash = createHash('sha256');
  const files = [join('evaluation', 'run.js'), join('evaluation', 'checks.js')];
  for (const name of (await readdir(join(project, 'src'), {recursive: true})).sort()) files.push(join('src', name));
  for (const name of (await readdir(join(project, 'evaluation', 'checkpoints'), {recursive: true})).sort()) if (name.includes('.attempts.json')) files.push(join('evaluation', 'checkpoints', name));
  for (const file of files) {
    hash.update(file);
    try { hash.update(await readFile(join(project, file))); } catch (error) { if (error.code !== 'EISDIR') throw error; }
  }
  return hash.digest('hex');
}

test('a generation run leaves src/, evaluation/run.js, evaluation/checks.js and the evaluation ledgers unchanged', () => withRoot(async root => {
  const before = await protectedDigest();
  const {createLanguageModel} = liveStub();
  assert.equal(await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...capture()}), 0);
  assert.equal(await protectedDigest(), before);
}));

test('the codex provider, billed to a subscription, is refused before any call', () => withRoot(async root => {
  const {counter, createLanguageModel} = countingStub();
  const io = capture();
  const code = await generate(['--accept-provider-cost', '--output-root', root], {env: {COACH_LANGUAGE_PROVIDER: 'codex'}, createLanguageModel, ...io});
  assert.notEqual(code, 0);
  assert.equal(counter.created, 0);
  assert.equal(counter.calls, 0);
  assert.match(io.output.stderr, /codex/);
  assert.deepEqual(await readdir(root), []);
}));

// Every file under a directory whose content includes the text.
async function filesContaining(directory, text) {
  const found = [];
  for (const name of await readdir(directory, {recursive: true})) {
    try { if ((await readFile(join(directory, name), 'utf8')).includes(text)) found.push(join(directory, name)); }
    catch (error) { if (!['EISDIR', 'ENOENT'].includes(error.code)) throw error; }
  }
  return found;
}

test('a planted sentinel appears only under the run directory, never in printed output or evaluation/', {timeout: 30000}, () => withRoot(async root => {
  const sentinel = `SENTINEL-${randomUUID()}`;
  const {createLanguageModel} = liveStub({generation: context => ({transcript: `${sentinel} as a ${context.persona} candidate I would test the API first.`})});
  const io = capture();
  assert.equal(await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io}), 0, io.output.stderr);
  assert.equal(io.output.stdout.includes(sentinel), false);
  assert.equal(io.output.stderr.includes(sentinel), false);
  assert.deepEqual(await filesContaining(join(project, 'evaluation'), sentinel), []);
  const {runDirectory} = JSON.parse(io.output.stdout);
  const holding = await filesContaining(root, sentinel);
  assert.ok(holding.length > 0, 'the generated answers are kept in the run directory');
  for (const file of holding) assert.ok(!relative(runDirectory, file).startsWith('..') && relative(runDirectory, file).split(sep).length === 1, file);
}));

test('a sentinel in rejected output or a provider error message is never printed', {timeout: 30000}, () => withRoot(async root => {
  const sentinel = `SENTINEL-${randomUUID()}`;
  let turn = 0;
  const {createLanguageModel} = liveStub({
    generation: context => ({transcript: `${sentinel} a ${context.persona} answer.`}),
    feedback: () => {
      if (turn++ === 0) return {ratings: {relevance: {level: 2, quote: `${sentinel} not in the answer`, reason: 'r', reasonZh: '理由'}}, strength: {}, priorityImprovement: {}};
      throw new AppError(`External provider request failed (HTTP 400): echoed ${sentinel}`, 502, 'External provider request failed (HTTP 400)');
    }
  });
  const io = capture();
  assert.notEqual(await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io}), 0);
  assert.match(io.output.stderr, /HTTP 400/);
  assert.equal(io.output.stdout.includes(sentinel), false);
  assert.equal(io.output.stderr.includes(sentinel), false);
}));

test('the run directory holds the strong and weak answers in the fixture shape, ready for review', () => withRoot(async root => {
  const {createLanguageModel} = liveStub();
  const io = capture();
  assert.equal(await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io}), 0);
  const {runDirectory} = JSON.parse(io.output.stdout);
  for (const persona of ['strong', 'weak']) {
    const candidate = JSON.parse(await readFile(join(runDirectory, `${persona}.candidate.json`), 'utf8'));
    assert.deepEqual(Object.keys(candidate).sort(), ['expect', 'persona', 'question', 'transcript']);
    assert.equal(candidate.persona, persona);
    assert.match(candidate.transcript, new RegExp(`${persona} candidate`));
    assert.deepEqual(candidate.expect, {status: 200, providerCalls: 1});
    const feedback = JSON.parse(await readFile(join(runDirectory, `${persona}.feedback.json`), 'utf8'));
    assert.deepEqual(Object.keys(feedback).sort(), ['priorityImprovement', 'ratings', 'strength']);
  }
}));

test('a run stopped at the cap keeps the answer it already finished', () => withRoot(async root => {
  const {createLanguageModel} = liveStub();
  const io = capture();
  assert.notEqual(await generate(['--accept-provider-cost', '--max-requests', '3', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io}), 0);
  const {runDirectory} = JSON.parse(io.output.stdout);
  assert.deepEqual((await readdir(runDirectory)).sort(), ['strong.candidate.json', 'strong.feedback.json']);
}));

test('an output root inside evaluation/ is refused before a provider is built', async () => {
  let created = 0;
  const createLanguageModel = () => { created++; throw Error('the provider must not be built'); };
  for (const root of [join(project, 'evaluation', 'simulated'), join(project, 'evaluation')]) {
    const io = capture();
    const code = await generate(['--accept-provider-cost', '--output-root', root], {env: claudeEnv, createLanguageModel, ...io});
    assert.notEqual(code, 0);
    assert.match(io.output.stderr, /evaluation/);
  }
  assert.equal(created, 0);
});

// The real command line with COACH_LANGUAGE_PROVIDER=claude, built exactly as the server
// builds it, and the network replaced before the command starts: a preloaded module
// answers every request to the Claude endpoint and logs it. Nothing leaves the machine.
async function stubbedClaudeRun(root, extraEnv = {}) {
  const sentinel = `SENTINEL-${randomUUID()}`;
  const preload = join(root, 'preload', 'claude-endpoint.mjs'), log = join(root, 'preload', 'calls.jsonl');
  await mkdir(dirname(preload), {recursive: true});
  await writeFile(preload, `import {appendFileSync} from 'node:fs';
import {FakeLanguageModel} from ${JSON.stringify(new URL('../src/providers.js', import.meta.url).href)};
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body), context = JSON.parse(body.messages[0].content);
  const persona = context.persona ?? context.transcript?.match(/as a (\\w+) candidate/)?.[1];
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({url: String(url), model: body.model, call: context.persona ? 'generation' : 'feedback', persona}) + '\\n');
  const answer = context.persona ? {transcript: ${JSON.stringify(sentinel)} + ' as a ' + context.persona + ' candidate I would test the API first.'} : await new FakeLanguageModel().feedback({transcript: context.transcript});
  return new Response(JSON.stringify({content: [{type: 'text', text: JSON.stringify(answer)}]}), {status: 200, headers: {'content-type': 'application/json'}});
};
`);
  const output = join(root, 'output');
  const childEnv = {...process.env, COACH_LANGUAGE_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'test-key-never-sent', ...extraEnv};
  for (const name of Object.keys(childEnv)) if (name.startsWith('COACH_') && !['COACH_LANGUAGE_PROVIDER', ...Object.keys(extraEnv)].includes(name)) delete childEnv[name];
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'evaluation/simulated.js', 'generate', '--accept-provider-cost', '--output-root', output], {cwd: project, env: childEnv});
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return {code, stdout, stderr, calls, sentinel, output};
}

test('the command line generates with the claude provider and prints no transcript text', {timeout: 30000}, () => withRoot(async root => {
  const run = await stubbedClaudeRun(root);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.calls.map(({call, persona}) => `${call}:${persona}`), ['generation:strong', 'feedback:strong', 'generation:weak', 'feedback:weak']);
  assert.ok(run.calls.every(({url}) => url === 'https://api.anthropic.com/v1/messages'));
  assert.ok(run.calls.every(({model}) => model === 'claude-sonnet-5'));
  assert.equal(run.stdout.includes(run.sentinel), false);
  assert.equal(run.stderr.includes(run.sentinel), false);
  assert.equal(JSON.parse(run.stdout).requests, 4);
  assert.deepEqual(await filesContaining(join(project, 'evaluation'), run.sentinel), []);
}));

test('the command line takes the Claude model from COACH_CLAUDE_MODEL', {timeout: 30000}, () => withRoot(async root => {
  const run = await stubbedClaudeRun(root, {COACH_CLAUDE_MODEL: 'claude-test-model'});
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.calls.every(({model}) => model === 'claude-test-model'));
}));

// Without an API key, a command that did start would stop before any write or request.
test('importing evaluation/simulated.js runs no command, even with generate arguments', () => withRoot(async root => {
  const script = `import ${JSON.stringify(new URL('../evaluation/simulated.js', import.meta.url).href)};`;
  const env = {...process.env, COACH_LANGUAGE_PROVIDER: 'claude'}; delete env.ANTHROPIC_API_KEY;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, 'generate', '--accept-provider-cost', '--output-root', root], {cwd: project, env});
  let output = '';
  child.stdout.on('data', chunk => output += chunk); child.stderr.on('data', chunk => output += chunk);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0, output);
  assert.equal(output, '');
  assert.deepEqual(await readdir(root), []);
}));
