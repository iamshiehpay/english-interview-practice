import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/server.js';
import {createDemoApplication} from '../src/demo-server.js';

const DIMENSIONS = ['relevance', 'support', 'structure', 'englishExpression'];

async function request(base, path, {method = 'GET', data, cookie} = {}) {
  const url = new URL(path, base);
  const body = data === undefined ? undefined : JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: url.hostname, port: url.port, path: url.pathname, method, headers: {Host: 'coach.example.com', 'X-Forwarded-Proto': 'https', Origin: 'https://coach.example.com', ...(cookie ? {Cookie: cookie} : {}), ...(body ? {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)} : {})}}, res => {
      let raw = ''; res.setEncoding('utf8'); res.on('data', chunk => raw += chunk); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, data: raw ? JSON.parse(raw) : null}));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}

async function demoHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-rating-'));
  const seed = join(directory, 'seed'); await mkdir(seed);
  await writeFile(join(seed, 'workspace.json'), JSON.stringify({version: 1, snapshots: {}, analyses: {}, records: {}}));
  const demo = await createDemoApplication({applicationFactory: createApplication, rootDirectory: join(directory, 'runtime'), seedDirectory: seed, logger: () => {}});
  await new Promise((resolve, reject) => { demo.server.once('error', reject); demo.server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await new Promise(resolve => demo.server.close(resolve)); await demo.close(); await rm(directory, {recursive: true, force: true}); });
  return `http://127.0.0.1:${demo.server.address().port}`;
}

test('the public demo rates a long answer above the local fake fixed level, by answer length', async t => {
  const base = await demoHarness(t);
  const first = await request(base, '/api/workspace');
  const cookie = first.headers['set-cookie'][0].split(';')[0];
  const call = (path, data) => request(base, `/api${path}`, {method: 'POST', data, cookie});
  const snapshot = (await call('/snapshots', {text: 'Synthetic Demo Role\nExplain engineering trade-offs to a fictional team.'})).data;
  const analysis = (await call(`/snapshots/${snapshot.id}/analysis`, {})).data;
  const question = analysis.questions.find(item => item.source !== 'common');
  const answers = {
    short: 'I would ask the team first.',
    long: Array.from({length: 42}, (_, i) => `step${i + 1}`).join(' ')
  };
  const levels = {};
  for (const [name, transcript] of Object.entries(answers)) {
    const record = (await call('/records', {snapshotId: snapshot.id, questionId: question.id})).data;
    assert.equal((await call(`/records/${record.id}/attempts`, {transcript})).status, 200);
    const rated = await call(`/records/${record.id}/feedback`, {});
    assert.equal(rated.status, 200, rated.data?.error);
    const attempt = rated.data.attempts.at(-1);
    levels[name] = DIMENSIONS.map(d => attempt.feedback.ratings[d].level);
    for (const d of DIMENSIONS) assert.match(attempt.feedback.ratings[d].reasonZh, /示範/);
  }
  assert.deepEqual(levels, {short: [2, 2, 2, 2], long: [4, 4, 4, 4]});
});
