import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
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

test('two visitor sessions each hold their own re-dated copy, and starting the redo in one is not visible in the other', async t => {
  const seed = await committedSeed();
  const [snapshotId] = Object.keys(seed.snapshots);
  const app = await demo(t);
  const first = await request(app.base, '/api/workspace'), second = await request(app.base, '/api/workspace');
  const [one, two] = [cookieOf(first), cookieOf(second)];
  assert.notEqual(one, two);
  assert.notEqual(await visitorDirectory(app.rootDirectory, one), await visitorDirectory(app.rootDirectory, two));
  for (const cookie of [one, two]) assert.ok(newestCompletedAt(await visitorWorkspace(app.rootDirectory, cookie)) > newestCompletedAt(seed));

  const [due] = (await request(app.base, `/api/snapshots/${snapshotId}/analysis`, {cookie: one})).data.dueRedos;
  assert.equal(due.state, 'due');
  const started = await request(app.base, '/api/records/from-redo', {method: 'POST', data: {recordId: due.recordId}, cookie: one});
  assert.equal(started.status, 200);
  assert.deepEqual((await request(app.base, `/api/snapshots/${snapshotId}/analysis`, {cookie: one})).data.dueRedos.map(item => item.state), ['started']);

  const other = await request(app.base, `/api/snapshots/${snapshotId}/analysis`, {cookie: two});
  assert.deepEqual(other.data.dueRedos.map(item => [item.state, item.recordId]), [['due', due.recordId]]);
  const otherWorkspace = (await request(app.base, '/api/workspace', {cookie: two})).data;
  assert.equal(otherWorkspace.records[started.data.id], undefined);
  assert.equal(otherWorkspace.redoStarts, undefined);
});

async function hashes(directory) {
  const entries = await readdir(directory, {withFileTypes: true, recursive: true});
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(await Promise.all(files.map(async file => [file, createHash('sha256').update(await readFile(file)).digest('hex')])));
}

test('the committed seed directory is never written: every file hashes the same before the first session and after two sessions and close', async t => {
  const before = await hashes(seedDirectory);
  assert.ok(Object.keys(before).some(file => file.endsWith('workspace.json')));
  const app = await demo(t);
  for (let session = 0; session < 2; session += 1) {
    const opened = await request(app.base, '/api/workspace');
    assert.equal(opened.status, 200);
    assert.equal((await request(app.base, '/api/resume', {method: 'POST', data: {text: `Synthetic visitor ${session} resume`}, cookie: cookieOf(opened)})).status, 200);
  }
  assert.equal(app.sessionCount(), 2);
  await new Promise(resolve => app.server.close(resolve));
  await app.close();
  assert.deepEqual(await hashes(seedDirectory), before);
});

// A demo whose seed directory holds `contents` as workspace.json (no file when undefined).
// The factory records what the application is handed: the copy's bytes, or null if absent.
async function handedCopy(t, contents, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-unshiftable-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const seed = join(directory, 'seed'); await mkdir(seed);
  if (contents !== undefined) await writeFile(join(seed, 'workspace.json'), contents);
  const handed = [];
  const applicationFactory = async config => {
    handed.push(await readFile(join(config.directory, 'workspace.json')).catch(error => { if (error.code === 'ENOENT') return null; throw error; }));
    return createApplication(config);
  };
  const app = await demo(t, {seed, applicationFactory, ...options});
  const opened = await request(app.base, '/api/workspace');
  return {status: opened.status, handed};
}

const timeOnlyRecords = JSON.stringify({version: 1, snapshots: {}, analyses: {}, records: {a: {id: 'a', status: 'answer', createdAt: '2026-01-01T00:00:00.000Z'}}});
for (const [name, contents, status] of [
  ['is not JSON', 'not json{', 500],
  ['is null', 'null', 500],
  ['parses to a number', '42', 200],
  ['parses to an array', '[{"completedAt":"2026-01-01T00:00:00.000Z"}]', 200],
  ['parses to a string', '"2026-01-01T00:00:00.000Z"', 200],
  ['has no record with a completedAt', timeOnlyRecords, 200]
]) {
  test(`a seed workspace.json that ${name} is handed to the application byte-identical, with status ${status} as before`, async t => {
    const {status: actual, handed} = await handedCopy(t, contents, {now: () => Date.UTC(2031, 0, 1)});
    assert.equal(actual, status);
    assert.equal(handed.length, 1);
    assert.equal(handed[0].toString('utf8'), contents);
  });
}

for (const [name, now] of [['not a number', () => NaN], ['infinite', () => Infinity], ['outside the range a date can hold', () => 1e20]]) {
  test(`with a now() that is ${name} the committed seed is handed to the application byte-identical and the session opens`, async t => {
    const contents = await readFile(join(seedDirectory, 'workspace.json'), 'utf8');
    const {status, handed} = await handedCopy(t, contents, {now});
    assert.equal(status, 200);
    assert.equal(handed[0].toString('utf8'), contents);
  });
}

test('a seed directory without workspace.json gives the visitor no workspace.json and the session opens', async t => {
  const {status, handed} = await handedCopy(t, undefined, {now: () => Date.UTC(2031, 0, 1)});
  assert.equal(status, 200);
  assert.deepEqual(handed, [null]);
});

test('a *At value in the seed that is not a full ISO time is left as it is while the others move', async t => {
  const contents = JSON.stringify({version: 1, snapshots: {}, analyses: {}, records: {a: {id: 'a', status: 'completed', createdAt: '2026-01-09T00:00:00.000Z', completedAt: '2026-01-10T00:00:00.000Z', reviewedAt: 'soon', startedAt: null, endedAt: 5}}});
  const {status, handed} = await handedCopy(t, contents, {now: () => Date.parse('2026-03-10T00:00:00.000Z')});
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(handed[0]).records.a, {id: 'a', status: 'completed', createdAt: '2026-03-09T00:00:00.000Z', completedAt: '2026-03-10T00:00:00.000Z', reviewedAt: 'soon', startedAt: null, endedAt: 5});
});

// Bytes of every file in a directory, as the workspace limit counts them.
async function directoryBytes(directory) {
  const entries = await readdir(directory, {withFileTypes: true, recursive: true});
  let total = 0;
  for (const entry of entries.filter(entry => entry.isFile())) total += (await readFile(join(entry.parentPath, entry.name))).length;
  return total;
}

test('the workspace limit is checked on the re-dated copy: a limit one byte under the committed seed admits its compact re-dated copy', async t => {
  const limit = await directoryBytes(seedDirectory) - 1;
  const app = await demo(t, {maxWorkspaceBytes: limit, now: () => Date.UTC(2031, 0, 1)});
  const opened = await request(app.base, '/api/workspace');
  assert.equal(opened.status, 200);
  const copy = await visitorDirectory(app.rootDirectory, cookieOf(opened));
  assert.ok(await directoryBytes(copy) <= limit);
  assert.equal(newestCompletedAt(await visitorWorkspace(app.rootDirectory, cookieOf(opened))), Date.UTC(2031, 0, 1));
});

test('a re-dated copy over the workspace limit is still refused as a seed that exceeds it', async t => {
  const contents = JSON.stringify({version: 1, snapshots: {}, analyses: {}, records: {a: {id: 'a', status: 'completed', completedAt: '2026-01-10T00:00:00.000Z'}}});
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-over-limit-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const seed = join(directory, 'seed'); await mkdir(seed);
  await writeFile(join(seed, 'workspace.json'), contents);
  const app = await demo(t, {seed, maxWorkspaceBytes: Buffer.byteLength(contents) - 1, now: () => Date.UTC(2031, 0, 1)});
  const opened = await request(app.base, '/api/workspace');
  assert.equal(opened.status, 500);
  assert.equal(opened.data.error, 'Demo seed exceeds the workspace limit');
  assert.equal(app.sessionCount(), 0);
});

test('a copy re-dated 400 days on keeps the 能力變化 series order and every pairwise time difference between records of the committed seed', async t => {
  const seed = await committedSeed();
  const app = await demo(t, {now: () => newestCompletedAt(seed) + 400 * DAY});
  const opened = await request(app.base, '/api/workspace');
  const shifted = await visitorWorkspace(app.rootDirectory, cookieOf(opened));
  const byCompletion = data => Object.values(data.records).sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt));
  assert.deepEqual(byCompletion(shifted).map(record => record.id), byCompletion(seed).map(record => record.id));
  const ids = Object.keys(seed.records);
  assert.equal(ids.length, 6);
  for (const field of ['createdAt', 'completedAt']) for (const a of ids) for (const b of ids) {
    assert.equal(Date.parse(shifted.records[a][field]) - Date.parse(shifted.records[b][field]), Date.parse(seed.records[a][field]) - Date.parse(seed.records[b][field]), `${field} ${a} - ${b}`);
  }
  // The series the application draws is in that order, on any day.
  const series = (await request(app.base, '/api/skill-model', {cookie: cookieOf(opened)})).data.cells.find(cell => cell.estimate !== null).series;
  assert.deepEqual(series.map(point => point.recordId), byCompletion(seed).map(record => record.id));
});

test('re-dating logs no workspace content: demo_session_created keeps only its severity, event and session count', async t => {
  const lines = [];
  const seed = await committedSeed();
  const app = await demo(t, {logger: line => lines.push(line), now: () => newestCompletedAt(seed) + 400 * DAY});
  assert.equal((await request(app.base, '/api/workspace')).status, 200);
  const created = lines.map(line => JSON.parse(line)).filter(entry => entry.event === 'demo_session_created');
  assert.deepEqual(created, [{severity: 'INFO', event: 'demo_session_created', sessionCount: 1}]);
  const [snapshot] = Object.values(seed.snapshots);
  for (const line of lines) {
    assert.doesNotMatch(line, /\d{4}-\d{2}-\d{2}T/);
    assert.ok(!line.includes(snapshot.text.split('\n')[0]));
  }
});

// Issue 0076 repair: the re-dating can never fail a session. A seed nested deeper than a
// recursive copy can follow is still opened by the application, so it stays 200 and is
// handed over as copied; /api/providers answers without serializing the workspace.
test('a seed nested too deeply to re-date is handed to the application byte-identical and the session opens', async t => {
  const depth = 20_000;
  const contents = `{"version":1,"snapshots":{},"analyses":{},"records":{"a":{"id":"a","status":"completed","completedAt":"2026-01-10T00:00:00.000Z"}},"nested":${'['.repeat(depth)}${']'.repeat(depth)}}`;
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-deep-seed-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const seed = join(directory, 'seed'); await mkdir(seed);
  await writeFile(join(seed, 'workspace.json'), contents);
  const handed = [];
  const applicationFactory = async config => { handed.push(await readFile(join(config.directory, 'workspace.json'), 'utf8')); return createApplication(config); };
  const app = await demo(t, {seed, applicationFactory, now: () => Date.UTC(2031, 0, 1)});
  const opened = await request(app.base, '/api/providers');
  assert.equal(opened.status, 200);
  assert.equal(handed.length, 1);
  assert.ok(handed[0] === contents, 'the copy handed to the application changed');
});

test('a seed with 200,000 completed records is still re-dated, so the newest completedAt is the session start', async t => {
  const records = {};
  for (let index = 0; index < 200_000; index += 1) records[`r${index}`] = {completedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString()};
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-many-records-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const seed = join(directory, 'seed'); await mkdir(seed);
  await writeFile(join(seed, 'workspace.json'), JSON.stringify({version: 1, snapshots: {}, analyses: {}, records}));
  const app = await demo(t, {seed, maxWorkspaceBytes: 50_000_000, now: () => Date.UTC(2031, 0, 1)});
  const opened = await request(app.base, '/api/providers');
  assert.equal(opened.status, 200);
  const copy = await visitorWorkspace(app.rootDirectory, cookieOf(opened));
  assert.equal(copy.records.r199999.completedAt, new Date(Date.UTC(2031, 0, 1)).toISOString());
  assert.equal(copy.records.r0.completedAt, new Date(Date.UTC(2031, 0, 1) - 199_999 * 1000).toISOString());
});

test('the re-dated copy leaves no temporary file in the visitor directory, neither when the application is handed it nor after the session opened', async t => {
  const seed = await committedSeed();
  const listed = [];
  const applicationFactory = async config => { listed.push((await readdir(config.directory)).sort()); return createApplication(config); };
  const app = await demo(t, {applicationFactory, now: () => newestCompletedAt(seed) + 400 * DAY});
  const opened = await request(app.base, '/api/workspace');
  assert.equal(opened.status, 200);
  assert.deepEqual(listed, [['README.md', 'workspace.json']]);
  assert.deepEqual((await readdir(await visitorDirectory(app.rootDirectory, cookieOf(opened)))).sort(), ['README.md', 'recordings', 'temporary-audio', 'workspace.json']);
  assert.equal(newestCompletedAt(await visitorWorkspace(app.rootDirectory, cookieOf(opened))), newestCompletedAt(seed) + 400 * DAY);
});

test('a seed workspace.json that is a symlink to a file elsewhere is re-dated in the visitor copy without writing through to that file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-demo-linked-seed-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const target = join(directory, 'elsewhere.json');
  const contents = JSON.stringify({version: 1, snapshots: {}, analyses: {}, records: {a: {id: 'a', status: 'completed', completedAt: '2026-01-10T00:00:00.000Z'}}});
  await writeFile(target, contents);
  const seed = join(directory, 'seed'); await mkdir(seed);
  await symlink(target, join(seed, 'workspace.json'));
  const app = await demo(t, {seed, now: () => Date.UTC(2031, 0, 1)});
  const opened = await request(app.base, '/api/workspace');
  assert.equal(opened.status, 200);
  assert.equal(opened.data.records.a.completedAt, new Date(Date.UTC(2031, 0, 1)).toISOString());
  assert.equal(await readFile(target, 'utf8'), contents);
});
