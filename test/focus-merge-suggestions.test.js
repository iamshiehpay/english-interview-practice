import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {focusCandidates,fallbackFocusMerges,focusSimilarity} from '../src/focus-merging.js';

// Similarity is the Jaccard index of the sets of character bigrams of each text,
// normalised as Focus Point grouping normalises it and with spaces removed.
test('focus similarity is the character-bigram Jaccard index of the normalised texts without spaces',()=>{
 // 說明取捨 → {說明,明取,取捨}; 說明取捨理由 → {說明,明取,取捨,捨理,理由}: 3 shared of 5 → 3/5 = 0.6.
 assert.equal(focusSimilarity('說明取捨','說明取捨理由'),0.6);
 // 回答太短 → {回答,答太,太短}; 回答太長 → {回答,答太,太長}: 2 shared of 4 → 2/4 = 0.5.
 assert.equal(focusSimilarity('回答太短','回答太長'),0.5);
 // 量化成果 → {量化,化成,成果}; 量化影響 → {量化,化影,影響}: 1 shared of 5 → 1/5 = 0.2.
 assert.equal(focusSimilarity('量化成果','量化影響'),0.2);
 // "Explain trade-offs" → "explain trade offs" → "explaintradeoffs"; "explain tradeoffs" → the same: 1.
 assert.equal(focusSimilarity('Explain trade-offs','explain tradeoffs'),1);
});
test('a text under two characters after normalisation scores 0, even against itself',()=>{
 assert.equal(focusSimilarity('A','a'),0);
 assert.equal(focusSimilarity('好','好'),0);
 assert.equal(focusSimilarity('！','好嗎'),0);
});
test('the fallback pairs same-category Focus Points at similarity 0.5 or more, most similar first',()=>{
 const candidates=[
  {id:'a',text:'說明取捨',categories:['technical-communication']},
  {id:'b',text:'回答太短',categories:['behavioral']},
  {id:'c',text:'說明取捨理由',categories:['role-fit','technical-communication']},
  {id:'d',text:'回答太長',categories:['behavioral']},
  {id:'e',text:'量化成果',categories:['experience-depth']},
  {id:'f',text:'量化影響',categories:['experience-depth']},
  // Similarity 1 ("explaintradeoffs" twice) but no category in common: never paired.
  {id:'g',text:'Explain trade-offs',categories:['role-fit']},
  {id:'h',text:'explain tradeoffs',categories:['behavioral']},
 ];
 // a–c 0.6 and b–d exactly 0.5 qualify; e–f 0.2 does not; g–h share no category.
 assert.deepEqual(fallbackFocusMerges(candidates),[{ids:['a','c'],similarity:0.6},{ids:['b','d'],similarity:0.5}]);
 assert.deepEqual(fallbackFocusMerges(candidates),fallbackFocusMerges(structuredClone(candidates)));
});
test('fallback ties keep the stored order and at most ten pairs are returned',()=>{
 // 回答太短, 回答太長, 回答太慢 pairwise share {回答,答太} of four bigrams: each 2/4 = 0.5.
 const three=['回答太短','回答太長','回答太慢'].map((text,i)=>({id:`x${i+1}`,text,categories:['behavioral']}));
 assert.deepEqual(fallbackFocusMerges(three).map(pair=>pair.ids),[['x1','x2'],['x1','x3'],['x2','x3']]);
 // Six texts xxa? pairwise share {xx,xa} of four bigrams: 15 pairs at 2/4 = 0.5. A seventh pair
 // later in stored order, 說明取捨 / 說明取捨理由 at 0.6, still comes first.
 const six=['xxab','xxac','xxad','xxae','xxaf','xxag'].map((text,i)=>({id:`y${i+1}`,text,categories:['role-fit']}));
 const pairs=fallbackFocusMerges([...six,{id:'z1',text:'說明取捨',categories:['role-fit']},{id:'z2',text:'說明取捨理由',categories:['role-fit']}]);
 assert.equal(pairs.length,10);
 assert.deepEqual(pairs[0],{ids:['z1','z2'],similarity:0.6});
 assert.deepEqual(pairs.slice(1).map(pair=>pair.ids),[['y1','y2'],['y1','y3'],['y1','y4'],['y1','y5'],['y1','y6'],['y2','y3'],['y2','y4'],['y2','y5'],['y2','y6']]);
 assert.deepEqual(fallbackFocusMerges([]),[]);
 assert.deepEqual(fallbackFocusMerges([six[0]]),[]);
});

// Hand-built completed records: only the fields Focus Point grouping reads.
const record=(id,focusPoint,category,completedAt,transcript='I built it.')=>({id,snapshotId:'job',status:'completed',focusPoint,completedAt,question:{id:`q-${id}`,text:`Question ${id}`,category,capabilityIds:['c1']},attempts:[{transcript,feedback:{priorityImprovement:{text:'Name one trade-off.',quote:'I built it.'}}}]});
const workspace=records=>({version:1,snapshots:{},analyses:{},records:Object.fromEntries(records.map(r=>[r.id,r]))});
test('candidates are the live Focus Point items as exactly id, text and categories, a cluster once under its canonical id',async()=>{
 const {focusGroups}=await import('../src/focus-merging.js');
 const data=workspace([
  record('r1','Explain trade-offs','technical-communication','2026-12-01T00:00:00.000Z'),
  record('r2','Compare alternatives','behavioral','2026-12-02T00:00:00.000Z'),
  record('r3','explain trade offs!','role-fit','2026-12-03T00:00:00.000Z'),
  record('r4','Quantify the impact','experience-depth','2026-12-04T00:00:00.000Z'),
 ]);
 const [a,b,c]=[...focusGroups(data).keys()];
 data.focusMerges={[b]:{members:[b,c],origin:'manual',createdAt:'2026-12-05T00:00:00.000Z'}};
 const candidates=focusCandidates(data);
 // The canonical member of b+c is b (equal evidence, earlier first completion).
 assert.deepEqual(candidates,[
  {id:a,text:'Explain trade-offs',categories:['role-fit','technical-communication']},
  {id:b,text:'Compare alternatives',categories:['experience-depth','behavioral']},
 ]);
});
test('candidates leave out resolved items and keep at most the 40 most recently practised, in stored order',()=>{
 const records=Array.from({length:45},(_,i)=>record(`r${i}`,`Focus point number ${i}`,'behavioral',new Date(Date.UTC(2026,10,1)+(45-i)*3600000).toISOString()));
 const data=workspace(records);
 // r0 is the most recent completion and r44 the oldest: the five oldest (r40–r44) drop out.
 let candidates=focusCandidates(data);
 assert.equal(candidates.length,40);
 assert.deepEqual(candidates.map(c=>c.text),records.slice(0,40).map(r=>r.focusPoint));
 assert.ok(candidates.every(c=>Object.keys(c).join()==='id,text,categories'));
 const resolved=candidates[0].id;
 data.progressDecisions={[resolved]:{confirmed:true,rejected:false,status:'resolved',history:[]}};
 candidates=focusCandidates(data);
 assert.equal(candidates.length,40);
 assert.ok(!candidates.some(c=>c.id===resolved));
 assert.equal(candidates.at(-1).text,'Focus point number 40');
});

// A fresh application on a workspace written from `data`, with an optional model.
const TRANSCRIPT_SENTINEL='TRANSCRIPT-SENTINEL-7f3a';
async function open(t,data,languageModel=new FakeLanguageModel(),options={}){
 const directory=await mkdtemp(join(tmpdir(),'coach-suggest-'));
 await writeFile(join(directory,'workspace.json'),JSON.stringify(data));
 const {server}=await createApplication({directory,languageModel,...options});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await new Promise(r=>server.close(r));await rm(directory,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${server.address().port}/api`;
 const api=async(path,body,{method,requestId}={})=>{const res=await fetch(url+path,{method:method||(body===undefined?'GET':'POST'),headers:{'Content-Type':'application/json',...(requestId&&{'X-Request-Id':requestId})},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,data:await res.json()};};
 const file=()=>readFile(join(directory,'workspace.json'),'utf8');
 return {api,file,directory};
}
// Six single-evidence Focus Points; every answer carries the transcript sentinel.
function suggestionFixture(){
 const at=day=>`2026-12-0${day}T00:00:00.000Z`;
 return workspace([
  record('r1','說明取捨','technical-communication',at(1),`${TRANSCRIPT_SENTINEL} one`),
  record('r2','回答太短','behavioral',at(2),`${TRANSCRIPT_SENTINEL} two`),
  record('r3','說明取捨理由','technical-communication',at(3),`${TRANSCRIPT_SENTINEL} three`),
  record('r4','回答太長','behavioral',at(4),`${TRANSCRIPT_SENTINEL} four`),
  record('r5','量化成果','experience-depth',at(5),`${TRANSCRIPT_SENTINEL} five`),
  record('r6','量化影響','experience-depth',at(6),`${TRANSCRIPT_SENTINEL} six`),
 ]);
}
const idOf=(progress,text)=>progress.find(item=>item.focusPoint===text).id;
const suggest=(api,requestId)=>api('/focus-merges/suggest',{},{requestId});
test('on the demonstration provider suggesting stores a fallback proposal of same-category pairs',async t=>{
 const {api}=await open(t,suggestionFixture());
 const progress=(await api('/progress')).data;
 const response=await suggest(api);assert.equal(response.status,200);
 const proposal=response.data;
 assert.deepEqual(Object.keys(proposal).sort(),['createdAt','id','source','suggestions']);
 assert.equal(proposal.source,'fallback');assert.ok(Date.parse(proposal.createdAt));
 assert.deepEqual(proposal.suggestions.map(s=>s.ids),[[idOf(progress,'說明取捨'),idOf(progress,'說明取捨理由')],[idOf(progress,'回答太短'),idOf(progress,'回答太長')]]);
 for(const s of proposal.suggestions){
  assert.deepEqual(Object.keys(s).sort(),['ids','reason','reasonZh','suggestionId']);
  assert.match(s.suggestionId,/^[A-Za-z0-9_-]{8,100}$/);assert.match(s.reason,/\p{Script=Latin}/u);assert.match(s.reasonZh,/\p{Script=Han}/u);
 }
 assert.equal(new Set(proposal.suggestions.map(s=>s.suggestionId)).size,2);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal,proposal);
});
test('with fewer than two candidates the suggestion completes with an empty proposal',async t=>{
 for(const records of [[],[record('r1','說明取捨','technical-communication','2026-12-01T00:00:00.000Z')]]){
  const {api}=await open(t,workspace(records));
  const response=await suggest(api);assert.equal(response.status,200);
  assert.equal(response.data.source,'fallback');assert.deepEqual(response.data.suggestions,[]);
  assert.deepEqual((await api('/workspace')).data.focusMergeProposal,response.data);
 }
});
test('suggesting leaves /api/progress and every workspace key but the proposal and operation records byte-identical',async t=>{
 const data=suggestionFixture();
 const {api,file}=await open(t,data);
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 await api(`/progress/${a}`,{action:'confirm'});await api('/focus-merges/decide',{action:'merge',ids:[a,b]});
 const progress=JSON.stringify((await api('/progress')).data),before=JSON.parse(await file());
 assert.equal((await suggest(api)).status,200);
 assert.equal(JSON.stringify((await api('/progress')).data),progress);
 const after=JSON.parse(await file());
 const operational=['focusMergeProposal','operations','operationReceipts'];
 assert.deepEqual(Object.keys(after).filter(key=>!operational.includes(key)),Object.keys(before).filter(key=>!operational.includes(key)));
 for(const key of Object.keys(before).filter(key=>!operational.includes(key)))assert.equal(JSON.stringify(after[key]),JSON.stringify(before[key]),key);
 assert.ok(after.focusMergeProposal);
});
test('two fallback runs on the same workspace give the same suggestions apart from ids and times',async t=>{
 const {api}=await open(t,suggestionFixture());
 const strip=proposal=>proposal.suggestions.map(({suggestionId,...rest})=>rest);
 const first=(await suggest(api)).data,second=(await suggest(api)).data;
 assert.notEqual(first.id,second.id);
 assert.deepEqual(strip(second),strip(first));assert.equal(strip(first).length,2);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal,second);
});
test('a repeated suggestion request with the same request id returns the stored proposal',async t=>{
 const {api,file}=await open(t,suggestionFixture());
 const first=await suggest(api,'suggest-request-0001');
 const stored=await file();
 const again=await suggest(api,'suggest-request-0001');
 assert.equal(again.status,200);assert.deepEqual(again.data,first.data);
 assert.equal(await file(),stored);
});
test('the suggestion operation record holds no answer, transcript or Focus Point text',async t=>{
 const {api,file}=await open(t,suggestionFixture());
 assert.equal((await suggest(api,'suggest-request-0002')).status,200);
 const {operations,operationReceipts}=JSON.parse(await file());
 const operation=operations['suggest-request-0002'];
 assert.equal(operation.kind,'focus-merge');assert.equal(operation.targetId,'workspace');assert.equal(operation.state,'succeeded');
 const kept=JSON.stringify({operation,receipt:operationReceipts['suggest-request-0002']});
 for(const text of [TRANSCRIPT_SENTINEL,'說明','回答','量化','I built it.'])assert.ok(!kept.includes(text),text);
});
