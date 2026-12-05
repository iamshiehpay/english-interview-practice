import {test} from 'node:test';
import assert from 'node:assert/strict';
import {harness, setup} from './helpers.js';
import {FakeLanguageModel} from '../src/providers.js';

// Issue 0047: an Answer Attempt takes the session answer limit of 100000 characters,
// with the session wording, and an over-long attempt is refused, never truncated.
const LIMIT_MESSAGE = 'Enter an answer up to 100000 characters';
const answerOfLength = length => 'a'.repeat(length);

// Wraps the deterministic provider and counts every method call made on it, so a test
// can show that a request reached no model.
function countingProvider() {
  const calls = [];
  const provider = new Proxy(new FakeLanguageModel(), {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return function (...args) { calls.push(String(property)); return value.apply(this, args); };
    }
  });
  return {provider, calls};
}

async function startSession(api) {
  const {snapshot} = await setup(api);
  const session = (await api('/mock-sessions', {snapshotId: snapshot.id})).data;
  return session;
}

test('an Answer Attempt of exactly 100000 characters is accepted and stored whole', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  const transcript = answerOfLength(100000);

  const response = await api(`/records/${record.id}/attempts`, {transcript});

  assert.equal(response.status, 200, JSON.stringify(response.data).slice(0, 200));
  const stored = (await api(`/records/${record.id}`)).data;
  assert.equal(stored.attempts.length, 1);
  assert.equal(stored.attempts[0].transcript, transcript);
});

test('an Answer Attempt of 100001 characters is refused with the session answer status and wording', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  const transcript = answerOfLength(100001);

  const attempt = await api(`/records/${record.id}/attempts`, {transcript});
  assert.equal(attempt.status, 400);
  assert.equal(attempt.data.error, LIMIT_MESSAGE);

  const session = await startSession(api);
  const sessionAnswer = await api(`/mock-sessions/${session.id}/answer`, {entryId: session.entries[0].id, transcript});
  assert.equal(sessionAnswer.status, attempt.status);
  assert.equal(sessionAnswer.data.error, attempt.data.error);
});

test('a refused over-long Answer Attempt stores nothing and reaches no model', async t => {
  const {provider, calls} = countingProvider();
  const {api} = await harness(t, provider);
  const {record} = await setup(api);
  const before = (await api(`/records/${record.id}`)).data;
  const callsBefore = calls.length;

  const refused = await api(`/records/${record.id}/attempts`, {transcript: answerOfLength(100001)});
  const feedback = await api(`/records/${record.id}/feedback`, {});

  assert.equal(refused.status, 400);
  assert.equal(feedback.status, 409, 'there is no stored attempt to rate');
  const after = (await api(`/records/${record.id}`)).data;
  assert.equal(after.attempts.length, before.attempts.length);
  assert.equal(after.status, before.status);
  assert.deepEqual(calls.slice(callsBefore), []);
});

test('an over-long revision is refused and leaves the first Answer Attempt as the only one', async t => {
  const {provider, calls} = countingProvider();
  const {api} = await harness(t, provider);
  const {record} = await setup(api);
  assert.equal((await api(`/records/${record.id}/attempts`, {transcript: 'I would validate inputs and test the failure path first.'})).status, 200);
  assert.equal((await api(`/records/${record.id}/feedback`, {})).status, 200);
  const callsBefore = calls.length;

  const refused = await api(`/records/${record.id}/attempts`, {transcript: answerOfLength(100001), submissionId: 'revision-one', attemptIndex: 1});

  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, LIMIT_MESSAGE);
  const after = (await api(`/records/${record.id}`)).data;
  assert.equal(after.attempts.length, 1);
  assert.deepEqual(calls.slice(callsBefore), []);
});

test('the attempt length check, not the request body limit, refuses an over-long answer', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  // Both bodies stay under the 1000000-character request body limit, so a refusal
  // here can only come from the attempt route's own length check.
  for (const length of [100001, 999000]) {
    const data = {transcript: answerOfLength(length)};
    assert.ok(JSON.stringify(data).length < 1000000);
    const response = await api(`/records/${record.id}/attempts`, data);
    assert.equal(response.status, 400, `length ${length}`);
    assert.equal(response.data.error, LIMIT_MESSAGE, `length ${length}`);
  }
});

test('an empty or whitespace-only Answer Attempt keeps its own wording', async t => {
  const {api} = await harness(t);
  const {record} = await setup(api);
  for (const transcript of ['', '   \n\t  ']) {
    const response = await api(`/records/${record.id}/attempts`, {transcript});
    assert.equal(response.status, 400, JSON.stringify(transcript));
    assert.equal(response.data.error, 'Enter an answer', JSON.stringify(transcript));
  }
});

test('a session answer still accepts 100000 characters and refuses 100001', async t => {
  const {api} = await harness(t);
  const session = await startSession(api);
  const entryId = session.entries[0].id;

  const refused = await api(`/mock-sessions/${session.id}/answer`, {entryId, transcript: answerOfLength(100001)});
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, LIMIT_MESSAGE);

  const accepted = await api(`/mock-sessions/${session.id}/answer`, {entryId, transcript: answerOfLength(100000)});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data).slice(0, 200));
  assert.equal(accepted.data.entries[0].answer.transcript.length, 100000);
});
