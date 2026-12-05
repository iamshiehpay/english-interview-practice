// Simulated candidates: constructed personas that test how the coach handles answers a
// real learner sometimes gives badly. Their transcripts are generated here at run time
// and are never committed as fixtures.
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';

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
