import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../src/server.js';
import {createDemoApplication} from '../src/demo-server.js';
import {dueRedos} from '../src/spaced-redo.js';

// Issue 0076: a visitor session re-dates its private copy of the demo seed so the newest
// answer was completed at the session start. The application reads the real clock, so
// tests with an injected clock read the visitor's copied workspace.json from disk.
const seedDirectory = join(dirname(dirname(fileURLToPath(import.meta.url))), 'demo', 'seed');
const DAY = 24 * 60 * 60 * 1000;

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

async function demo(t, {seed = seedDirectory, ...options} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-redate-'));
  const rootDirectory = join(directory, 'runtime');
  const app = await createDemoApplication({applicationFactory: createApplication, rootDirectory, seedDirectory: seed, logger: () => {}, ...options});
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await new Promise(resolve => app.server.close(resolve)); await app.close(); await rm(directory, {recursive: true, force: true}); });
  return {...app, directory, rootDirectory, base: `http://127.0.0.1:${app.server.address().port}`};
}

const cookieOf = response => response.headers['set-cookie'][0].split(';')[0];
// The visitor's private directory: <rootDirectory>/process-*/<session id>.
async function visitorDirectory(rootDirectory, cookie) {
  const [process] = (await readdir(rootDirectory)).filter(name => name.startsWith('process-'));
  return join(rootDirectory, process, cookie.split('=')[1]);
}
async function visitorWorkspace(rootDirectory, cookie) {
  return JSON.parse(await readFile(join(await visitorDirectory(rootDirectory, cookie), 'workspace.json'), 'utf8'));
}
async function committedSeed() { return JSON.parse(await readFile(join(seedDirectory, 'workspace.json'), 'utf8')); }
const newestCompletedAt = data => Math.max(...Object.values(data.records).map(record => Date.parse(record.completedAt)));

for (const days of [0, 30, 400]) {
  test(`a visitor session started ${days} days after the seed's newest answer re-dates its copy so exactly one redo is due at that time`, async t => {
    const seed = await committedSeed();
    const [snapshotId] = Object.keys(seed.snapshots);
    const thatNow = newestCompletedAt(seed) + days * DAY;
    const app = await demo(t, {now: () => thatNow});
    const opened = await request(app.base, '/api/workspace');
    assert.equal(opened.status, 200);
    const data = await visitorWorkspace(app.rootDirectory, cookieOf(opened));
    const items = dueRedos(data, snapshotId, thatNow);
    assert.equal(items.length, 1);
    assert.equal(items[0].state, 'due');
    assert.equal(Object.values(data.records).map(record => record.completedAt).sort().at(-1), new Date(thatNow).toISOString());
  });
}

// A temporary seed directory holding the committed seed with every stored ISO time moved
// so its newest completedAt lies `days` days before the real clock. Built here, without
// the code under test.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
async function agedSeed(t, days) {
  const raw = await readFile(join(seedDirectory, 'workspace.json'), 'utf8');
  const offset = Date.now() - days * DAY - newestCompletedAt(JSON.parse(raw));
  const aged = JSON.parse(raw, (key, value) => key.endsWith('At') && typeof value === 'string' && ISO_TIME.test(value) ? new Date(Date.parse(value) + offset).toISOString() : value);
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-aged-seed-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await mkdir(join(directory, 'seed'));
  await writeFile(join(directory, 'seed', 'workspace.json'), `${JSON.stringify(aged, null, 2)}\n`);
  return {seed: join(directory, 'seed'), data: aged};
}

test('end to end with the real clock, a seed written 400 days ago still shows one due redo on the job analysis view, where the un-shifted seed shows none', async t => {
  const {seed, data} = await agedSeed(t, 400);
  const [snapshotId] = Object.keys(data.snapshots);
  assert.deepEqual(dueRedos(data, snapshotId, Date.now()), []);
  const app = await demo(t, {seed});
  const analysis = await request(app.base, `/api/snapshots/${snapshotId}/analysis`);
  assert.equal(analysis.status, 200);
  assert.equal(analysis.data.dueRedos.length, 1);
  assert.equal(analysis.data.dueRedos[0].state, 'due');
});
