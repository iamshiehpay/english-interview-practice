// Simulated candidates: constructed personas that test how the coach handles answers a
// real learner sometimes gives badly. Their transcripts are generated here at run time
// and are never committed as fixtures.
import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {configuredProviders} from '../src/cloud.js';
import {AppError, validateFeedback} from '../src/domain.js';
import {readAttemptLedger, reserveModelAttempt, writeAttemptLedger, writeJsonAtomic} from './checkpoints.js';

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

// Model-played personas, replayed only from a fixture reviewed and committed by hand as
// evaluation/simulated/<persona>.json. Until it exists the persona is listed as not yet
// replayed; it is never skipped silently.
export const fixturePersonas = ['strong', 'weak'];

const JOB_TEXT = 'Build reliable Python APIs.\nExplain engineering trade-offs.';

// The deterministic provider, with every method call counted, so a replay can show that a
// request reached no model.
function countingFake() {
  const counter = {calls: 0};
  const provider = new Proxy(new FakeLanguageModel(), {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return function (...args) { counter.calls++; return value.apply(this, args); };
    }
  });
  return {provider, counter};
}

function quotesIn(value, found = []) {
  if (Array.isArray(value)) for (const item of value) quotesIn(item, found);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
    if (key === 'quote' && typeof item === 'string') found.push(item);
    else quotesIn(item, found);
  }
  return found;
}

// Replays one answer through a fresh local application on the fake provider, on the
// attempts path (answer, then its Feedback Report when accepted) and on the session path
// (the answer alone). Returns statuses and counts only, never transcript text.
async function replayAnswer(transcript) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-simulated-'));
  const {provider, counter} = countingFake();
  let server;
  try {
    ({server} = await createApplication({directory, languageModel: provider, validationRetryLimit: 0, logRejectedOutput: () => {}}));
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const api = async (path, data) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {method: data === undefined ? 'GET' : 'POST', headers: {'Content-Type': 'application/json'}, body: data === undefined ? undefined : JSON.stringify(data)});
      return {status: response.status, data: await response.json()};
    };
    const setup = async (path, data) => {
      const response = await api(path, data);
      if (response.status !== 200) throw Error(`Simulated replay setup failed at ${path} with status ${response.status}`);
      return response.data;
    };
    const snapshot = await setup('/snapshots', {text: JOB_TEXT});
    const analysis = await setup(`/snapshots/${snapshot.id}/analysis`, {});
    const question = analysis.questions.find(item => item.source !== 'common');
    const record = await setup('/records', {snapshotId: snapshot.id, questionId: question.id});
    const session = await setup('/mock-sessions', {snapshotId: snapshot.id});

    let before = counter.calls;
    let status = (await api(`/records/${record.id}/attempts`, {transcript})).status;
    let quotes = [];
    if (status === 200) {
      status = (await api(`/records/${record.id}/feedback`, {})).status;
      if (status === 200) quotes = quotesIn((await setup(`/records/${record.id}`)).attempts.map(attempt => attempt.feedback));
    }
    const attempts = {status, providerCalls: counter.calls - before};

    before = counter.calls;
    const answered = await api(`/mock-sessions/${session.id}/answer`, {entryId: session.entries[0].id, transcript});
    const sessionPath = {status: answered.status, providerCalls: counter.calls - before};
    return {attempts, session: sessionPath, quotes: {checked: quotes.length, exact: quotes.filter(quote => transcript.includes(quote)).length}};
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
  }
}

// Compares a replay with its expectation. `providerCalls` is counted on the attempts
// path; the session path only stores the answer, so it must reach no provider at all.
function check(observed, expect) {
  const failures = [];
  const compare = (name, actual, expected) => { if (actual !== expected) failures.push({check: name, expected, observed: actual}); };
  compare('attempts status', observed.attempts.status, expect.status);
  compare('attempts provider calls', observed.attempts.providerCalls, expect.providerCalls);
  compare('session status', observed.session.status, expect.status);
  compare('session provider calls', observed.session.providerCalls, 0);
  if (expect.status === 200) {
    if (observed.quotes.checked === 0) failures.push({check: 'stored quotes', expected: 'at least one', observed: 0});
    compare('exact stored quotes', observed.quotes.exact, observed.quotes.checked);
  }
  return failures;
}

const isCount = value => Number.isSafeInteger(value) && value >= 0;
function fixtureProblem(fixture, persona) {
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) return 'fixture is not an object';
  if (JSON.stringify(Object.keys(fixture).sort()) !== JSON.stringify(['expect', 'persona', 'question', 'transcript'])) return 'fixture fields must be persona, question, transcript and expect';
  if (fixture.persona !== persona) return 'fixture persona does not match its file name';
  if (typeof fixture.question !== 'string' || !fixture.question.trim()) return 'fixture question must be a non-empty string';
  if (typeof fixture.transcript !== 'string') return 'fixture transcript must be a string';
  const expect = fixture.expect;
  if (!expect || typeof expect !== 'object' || JSON.stringify(Object.keys(expect).sort()) !== JSON.stringify(['providerCalls', 'status'])) return 'fixture expect fields must be status and providerCalls';
  if (!Number.isInteger(expect.status) || expect.status < 100 || expect.status > 599 || !isCount(expect.providerCalls)) return 'fixture expect values are invalid';
  return null;
}

async function replayPersona({persona, source, transcript, expect}) {
  const observed = await replayAnswer(transcript);
  const failures = check(observed, expect);
  return {persona, source, replayed: true, status: failures.length ? 'failed' : 'passed', pass: !failures.length, transcriptCharacters: transcript.length, expect, ...observed, failures};
}

// Replays every simulated candidate through the fake provider and returns a summary of
// counts and pass or fail per persona. It holds no transcript text.
export async function replay({fixtureDirectory = join(import.meta.dirname, 'simulated')} = {}) {
  const personas = [];
  for (const {persona, construct, expect} of constructedPersonas) personas.push(await replayPersona({persona, source: 'constructed', transcript: construct(), expect}));
  for (const persona of fixturePersonas) {
    const file = join(fixtureDirectory, `${persona}.json`);
    let fixture;
    try { fixture = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') { personas.push({persona, source: 'fixture', replayed: false, status: 'not-yet-replayed', pass: null, note: `No committed fixture evaluation/simulated/${persona}.json yet`}); continue; }
      personas.push({persona, source: 'fixture', replayed: false, status: 'failed', pass: false, failures: [{check: 'fixture format', observed: error instanceof SyntaxError ? 'invalid JSON' : error.code || 'unreadable'}]});
      continue;
    }
    const problem = fixtureProblem(fixture, persona);
    if (problem) { personas.push({persona, source: 'fixture', replayed: false, status: 'failed', pass: false, failures: [{check: 'fixture format', observed: problem}]}); continue; }
    personas.push(await replayPersona({persona, source: 'fixture', transcript: fixture.transcript, expect: fixture.expect}));
  }
  const counts = {
    personas: personas.length,
    replayed: personas.filter(item => item.replayed).length,
    passed: personas.filter(item => item.pass === true).length,
    failed: personas.filter(item => item.pass === false).length,
    notYetReplayed: personas.filter(item => item.status === 'not-yet-replayed').length
  };
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    provider: new FakeLanguageModel().name,
    mode: 'deterministic replay through the fake provider; pipeline evidence only, not rating quality, not persona loops and not human judgment',
    pass: counts.failed === 0,
    counts,
    personas
  };
}

// On-demand generation of the model-played personas. It reaches a live, paid provider, so
// it runs only when the owner accepts the cost, and never under the fake provider.
const usage = 'Usage: node evaluation/simulated.js generate --accept-provider-cost [--max-requests N] [--output-root DIR]';

function generateOptions(args) {
  const options = {acceptCost: false, maxRequests: 12, outputRoot: join(import.meta.dirname, '..', '.workspace', 'simulated')};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (name === '--accept-provider-cost') { options.acceptCost = true; continue; }
    if (name !== '--max-requests' && name !== '--output-root') throw Error(`Unknown option ${name}. ${usage}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw Error(`${name} requires a value`);
    if (name === '--output-root') options.outputRoot = resolve(value);
    else {
      options.maxRequests = Number(value);
      if (!Number.isSafeInteger(options.maxRequests) || options.maxRequests < 1) throw Error('--max-requests requires a positive integer');
    }
  }
  return options;
}

// Runs `generate` with its command-line arguments and returns the exit code. The provider
// is built from the environment exactly as the server builds it, unless a test supplies one.
export async function generate(args, {env = process.env, createLanguageModel = environment => configuredProviders(environment).languageModel, stdout = process.stdout, stderr = process.stderr} = {}) {
  const refuse = message => { stderr.write(`${message}\n`); return 1; };
  let options;
  try { options = generateOptions(args); } catch (error) { return refuse(error.message); }
  if (!options.acceptCost) return refuse(`Generating strong and weak candidates requires --accept-provider-cost: up to ${options.maxRequests} paid model requests.`);
  const providerName = env.COACH_LANGUAGE_PROVIDER || 'fake';
  if (providerName === 'fake') return refuse('The fake language provider is not supported for generation; set COACH_LANGUAGE_PROVIDER to claude or openai.');
  // Fixtures reach evaluation/simulated/ only by hand, after review.
  const inside = relative(import.meta.dirname, options.outputRoot);
  if (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) return refuse('--output-root must be outside evaluation/; generated answers reach evaluation/simulated/ only by hand, after review.');
  if (providerName === 'codex') return refuse('The codex language provider is not supported for generation: it is billed to a subscription, not per request; set COACH_LANGUAGE_PROVIDER to claude or openai.');

  let languageModel;
  try { languageModel = createLanguageModel(env); } catch (error) { return refuse(safeReason(error)); }
  const run = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const runDirectory = join(options.outputRoot, run), ledger = join(options.outputRoot, `${run}.attempts.json`);
  // The evaluation ledger knows two kinds of request; here `analysis` stands for the
  // generation of a candidate answer, as the identity records.
  const identity = {schemaVersion: 1, purpose: 'simulated-candidate-generation', run, provider: languageModel.name, model: languageModel.model ?? null, maxRequests: options.maxRequests, attemptKinds: {analysis: 'candidate answer generation', feedback: 'Feedback Report of the generated answer'}};
  const attempts = [];
  await mkdir(options.outputRoot, {recursive: true});
  await writeAttemptLedger(ledger, {identity, attempts});
  const question = (await new FakeLanguageModel().analyze({snapshot: {text: JOB_TEXT}})).questions[0];

  // Each call is reserved on the ledger before it is made, so every call counts, including
  // a failed one. Invalid output is asked for again until the cap; any other failure stops.
  // A request that does not answer in time is abandoned, so a hung provider cannot hang the run.
  const call = async (kind, request, validate) => {
    for (;;) {
      await reserveModelAttempt(ledger, {identity, attempts, kind, limit: options.maxRequests});
      try { return validate(await request(AbortSignal.timeout(REQUEST_TIMEOUT_MS))); }
      catch (error) { if (!invalidOutput(error)) throw error; stderr.write(`${safeReason(error)}; asking again\n`); }
    }
  };
  const personas = [];
  try {
    for (const persona of fixturePersonas) {
      const {transcript} = await call('analysis', signal => languageModel.json(candidateContract, {persona, style: personaStyles[persona], question: {text: question.text}}, signal), validateCandidate);
      const feedback = await call('feedback', signal => languageModel.feedback({question, transcript, approvedEvidence: [], signal}), value => validateFeedback(value, transcript));
      // The answer is kept in the fixture shape, so the owner can review it and copy it to
      // evaluation/simulated/<persona>.json by hand; it is accepted with one rating run.
      await writeJsonAtomic(join(runDirectory, `${persona}.candidate.json`), {persona, question: question.text, transcript, expect: {status: 200, providerCalls: 1}});
      await writeJsonAtomic(join(runDirectory, `${persona}.feedback.json`), feedback);
      personas.push({persona, status: 'generated', transcriptCharacters: transcript.length});
    }
  } catch (error) {
    stderr.write(`Generation stopped: ${safeReason(error)}\n`);
  }
  const requests = (await readAttemptLedger(ledger, {identity})).length;
  const complete = personas.length === fixturePersonas.length;
  stdout.write(`${JSON.stringify({run, provider: languageModel.name, requests, maxRequests: options.maxRequests, complete, personas, runDirectory, ledger}, null, 2)}\n`);
  return complete ? 0 : 1;
}

// The candidate's answer, and how each model-played persona answers.
const personaStyles = {
  strong: 'An on-topic, specific and well-organised answer: one concrete example, the reasoning behind it and one trade-off, in natural spoken English of about 120 to 220 words.',
  weak: 'A vague answer that stays loosely on topic but gives no concrete example, reasoning or trade-off, in hesitant spoken English of about 50 to 120 words.'
};
const candidateContract = 'For this request you are not the coach. You play a job candidate in a synthetic evaluation and answer the supplied interview question as the supplied persona and style describe. Return exactly {transcript}, where transcript is the spoken answer in English, with no names of real people or employers and no commentary.';
function validateCandidate(value) {
  const fail = check => { throw new AppError(`Invalid provider output: candidate ${check}`, 502); };
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(Object.keys(value)) !== '["transcript"]') fail('missing or extra fields');
  if (typeof value.transcript !== 'string' || !value.transcript.trim()) fail('transcript empty');
  if (value.transcript.length > ANSWER_LIMIT) fail('transcript too long');
  return {transcript: value.transcript};
}
const invalidOutput = error => error instanceof AppError && /^Invalid (provider output|model JSON output)/.test(error.message);
// Our own wording only: a provider's message can echo what it was sent, so an error we did
// not raise ourselves is reported by its name alone.
const REQUEST_TIMEOUT_MS = 180000;
const safeReason = error => {
  if (error instanceof AppError) return error.reason;
  if (error?.name === 'TimeoutError') return `Provider request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds`;
  if (/^Model request budget exhausted \(\d+\/\d+\)$/.test(error?.message)) return error.message;
  return `Unexpected ${error?.name || 'error'}${typeof error?.code === 'string' ? ` (${error.code})` : ''}`;
};

async function main(args) {
  if (args[0] !== 'generate') { process.stderr.write(`${usage}\n`); return 1; }
  return generate(args.slice(1));
}

// Runs only when this file is the entry point, never when evaluation/run.js imports it.
const entryPoint = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entryPoint === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
