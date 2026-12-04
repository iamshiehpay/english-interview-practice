import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gradingRunCount} from '../src/server.js';

// Starts `node src/server.js` on a free port with its own temporary workspace and only
// the variables this test names, so a developer's provider settings never leak in.
// Resolves once the server either listens (then stops it by its own PID) or exits.
async function startServer(t, gradingRuns) {
  const directory = await mkdtemp(join(tmpdir(), 'coach-grading-runs-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    env: {PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', HOST: '127.0.0.1', WORKSPACE_DIR: directory, COACH_GRADING_RUNS: gradingRuns},
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const listening = new Promise(resolve => child.stdout.on('data', () => { if (output.includes('Interview Coach: http')) resolve('listening'); }));
  const timeout = new Promise(resolve => setTimeout(() => resolve('timeout'), 10000).unref());
  const outcome = await Promise.race([exited.then(code => ({code})), listening, timeout]);
  if (outcome === 'listening' || outcome === 'timeout') { child.kill('SIGTERM'); await exited; }
  return {outcome, output};
}

for (const value of ['2', '0', '4', '7', 'x']) {
  test(`the server refuses to start when COACH_GRADING_RUNS is ${value}`, async t => {
    const {outcome, output} = await startServer(t, value);
    assert.notEqual(outcome, 'listening', output);
    assert.notEqual(outcome, 'timeout', output);
    assert.notEqual(outcome.code, 0, output);
    assert.doesNotMatch(output, /Interview Coach: http/);
    assert.match(output, /COACH_GRADING_RUNS must be 1, 3 or 5/);
  });
}

for (const value of ['1', '3', '5']) {
  test(`the server starts when COACH_GRADING_RUNS is ${value}`, async t => {
    const {outcome, output} = await startServer(t, value);
    assert.equal(outcome, 'listening', output);
  });
}

test('rating runs default to one when COACH_GRADING_RUNS is unset or empty', () => {
  assert.equal(gradingRunCount({}), 1);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: ''}), 1);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: '3'}), 3);
  assert.equal(gradingRunCount({COACH_GRADING_RUNS: '5'}), 5);
  assert.throws(() => gradingRunCount({COACH_GRADING_RUNS: '3.0'}), /COACH_GRADING_RUNS must be 1, 3 or 5/);
  assert.throws(() => gradingRunCount({COACH_GRADING_RUNS: ' 3'}), /COACH_GRADING_RUNS must be 1, 3 or 5/);
});
