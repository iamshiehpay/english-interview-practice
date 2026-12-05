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
