import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const project=join(dirname(fileURLToPath(import.meta.url)),'..');
const checkpoint=root=>join(root,'checkpoints','v3-3.json');
const report=root=>join(root,'results','v3-3.json');
// Runs the fake evaluation with COACH_GRADING_RUNS set to `gradingRuns`, or removed
// from the environment when it is undefined.
const evaluate=(root,{gradingRuns,args=[],cwd=project}={})=>{
  const env={...process.env,NODE_TEST_CONTEXT:'1'};delete env.COACH_GRADING_RUNS;
  if(gradingRuns!==undefined)env.COACH_GRADING_RUNS=gradingRuns;
  const child=spawn(process.execPath,['evaluation/run.js','--output-root',root,...args],{cwd,env});
  let output='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>output+=chunk);
  return new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve({code,output}));});
};
const withRoot=async fn=>{
  const root=await mkdtemp(join(tmpdir(),'coach-evaluation-grading-runs-'));
  try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}
};

test('an evaluation with COACH_GRADING_RUNS unset records one rating run and sixty results',{timeout:30000},()=>withRoot(async root=>{
  const run=await evaluate(root);
  assert.equal(run.code,0,run.output);
  const summary=JSON.parse(await readFile(report(root),'utf8'));
  assert.equal(summary.gradingRuns,1);
  assert.equal(summary.collectedResults,60);
  assert.equal(summary.results.length,60);
  assert.equal(summary.providerCalls,60);
}));

test('an empty COACH_GRADING_RUNS falls back to one rating run, as the server does',{timeout:30000},()=>withRoot(async root=>{
  const run=await evaluate(root,{gradingRuns:''});
  assert.equal(run.code,0,run.output);
  assert.equal(JSON.parse(await readFile(report(root),'utf8')).gradingRuns,1);
}));

test('a fake evaluation with COACH_GRADING_RUNS=3 keeps sixty results, 80 of 80 stable and three rating calls each',{timeout:30000},()=>withRoot(async root=>{
  const run=await evaluate(root,{gradingRuns:'3'});
  assert.equal(run.code,0,run.output);
  const summary=JSON.parse(await readFile(report(root),'utf8'));
  assert.equal(summary.gradingRuns,3);
  assert.equal(summary.collectedResults,60);
  assert.equal(summary.results.length,60);
  assert.equal(summary.stability.stable,80);
  assert.equal(summary.stability.total,80);
  assert.equal(summary.providerCalls,180);
}));

for(const gradingRuns of ['2','0','3.0'])test(`an evaluation with COACH_GRADING_RUNS=${gradingRuns} stops before writing any evaluation state`,{timeout:30000},()=>withRoot(async root=>{
  const run=await evaluate(root,{gradingRuns});
  assert.notEqual(run.code,0);
  assert.match(run.output,/COACH_GRADING_RUNS must be 1, 3 or 5/);
  await assert.rejects(readFile(checkpoint(root),'utf8'),{code:'ENOENT'});
  await assert.rejects(readFile(report(root),'utf8'),{code:'ENOENT'});
}));
