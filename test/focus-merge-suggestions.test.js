import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {focusMergeContract,focusMergeSchema} from '../src/focus-merge-schema.js';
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

// A scripted in-process stand-in for a real provider (never a live one): external, with
// the json(instructions, context, signal) call of the OpenAI and Claude classes. Each
// call records its arguments and returns the next scripted output (or runs it, if it is
// a function).
function scriptedModel(...outputs){
 const calls=[];
 return {name:'Scripted / test',external:true,calls,async json(instructions,context,signal){calls.push({instructions,context,signal});const next=outputs.length>1?outputs.shift():outputs[0];return typeof next==='function'?next({instructions,context,signal}):structuredClone(next);}};
}
const pairOutput=(a,b,reason='Both ask for the reasoning behind a choice.',reasonZh='兩者都要求說明選擇背後的理由。')=>({suggestions:[{ids:[a,b],reason,reasonZh}]});
async function fixtureIds(t){
 const probe=await open(t,suggestionFixture());const progress=(await probe.api('/progress')).data;
 return Object.fromEntries(['說明取捨','回答太短','說明取捨理由','回答太長','量化成果','量化影響'].map((text,i)=>[`g${i+1}`,idOf(progress,text)]));
}
test('a real provider gets the candidates through its JSON call and its pairs become a model proposal',async t=>{
 const ids=await fixtureIds(t);
 const model=scriptedModel(pairOutput(ids.g1,ids.g3));
 const {api}=await open(t,suggestionFixture(),model);
 const response=await suggest(api);assert.equal(response.status,200);
 assert.equal(model.calls.length,1);
 const [call]=model.calls;
 assert.equal(call.instructions,focusMergeContract);assert.ok(call.signal instanceof AbortSignal);
 assert.deepEqual(Object.keys(call.context),['candidates']);
 assert.equal(response.data.source,'model');
 assert.deepEqual(response.data.suggestions.map(({ids,reason,reasonZh})=>({ids,reason,reasonZh})),pairOutput(ids.g1,ids.g3).suggestions);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal,response.data);
});
test('the provider payload holds only id, text and categories, never a transcript, and a cluster once',async t=>{
 const ids=await fixtureIds(t);
 const data=suggestionFixture();data.focusMerges={[ids.g5]:{members:[ids.g5,ids.g6],origin:'manual',createdAt:'2026-12-07T00:00:00.000Z'}};
 const model=scriptedModel({suggestions:[]});
 const {api}=await open(t,data,model);
 assert.equal((await suggest(api)).status,200);
 const {candidates}=model.calls[0].context;
 assert.ok(candidates.every(c=>Object.keys(c).join()==='id,text,categories'));
 assert.deepEqual(candidates.map(c=>c.id),[ids.g1,ids.g2,ids.g3,ids.g4,ids.g5]);
 assert.deepEqual(candidates.at(-1),{id:ids.g5,text:'量化成果',categories:['experience-depth']});
 const sent=JSON.stringify(model.calls[0]);
 for(const leaked of [TRANSCRIPT_SENTINEL,'r1','r6','I built it.','Name one trade-off.'])assert.ok(!sent.includes(leaked),leaked);
});
test('the provider payload holds at most 40 candidates',async t=>{
 const records=Array.from({length:45},(_,i)=>record(`r${i}`,`Focus point number ${i}`,'behavioral',new Date(Date.UTC(2026,10,1)+(45-i)*3600000).toISOString(),`${TRANSCRIPT_SENTINEL} ${i}`));
 const model=scriptedModel({suggestions:[]});
 const {api}=await open(t,workspace(records),model);
 assert.equal((await suggest(api)).status,200);
 assert.equal(model.calls[0].context.candidates.length,40);
 assert.ok(!JSON.stringify(model.calls[0].context).includes(TRANSCRIPT_SENTINEL));
});
test('with fewer than two candidates a real provider is not called',async t=>{
 for(const records of [[],[record('r1','說明取捨','technical-communication','2026-12-01T00:00:00.000Z')]]){
  const model=scriptedModel(pairOutput('x','y'));
  const {api}=await open(t,workspace(records),model);
  const response=await suggest(api);assert.equal(response.status,200);
  assert.equal(model.calls.length,0);assert.equal(response.data.source,'model');assert.deepEqual(response.data.suggestions,[]);
 }
});
test('the OpenAI and Claude classes carry the merge contract and candidates through their own JSON call',async t=>{
 const {OpenAILanguageModel,ClaudeLanguageModel}=await import('../src/cloud.js');
 const ids=await fixtureIds(t),output=JSON.stringify(pairOutput(ids.g2,ids.g4));
 const bodies=[];
 const openai=new OpenAILanguageModel({apiKey:'test-key',fetcher:async(_url,options)=>{bodies.push(JSON.parse(options.body));return new Response(JSON.stringify({choices:[{message:{content:output}}]}));}});
 const claude=new ClaudeLanguageModel({apiKey:'test-key',fetcher:async(_url,options)=>{bodies.push(JSON.parse(options.body));return new Response(JSON.stringify({content:[{type:'text',text:output}]}));}});
 for(const model of [openai,claude]){
  const {api}=await open(t,suggestionFixture(),model);
  const response=await suggest(api);assert.equal(response.status,200);
  assert.deepEqual(response.data.suggestions.map(s=>s.ids),[[ids.g2,ids.g4]]);assert.equal(response.data.source,'model');
 }
 const [openaiBody,claudeBody]=bodies;
 assert.ok(openaiBody.messages[0].content.endsWith(focusMergeContract));assert.ok(claudeBody.system.endsWith(focusMergeContract));
 for(const sent of [JSON.parse(openaiBody.messages[1].content),JSON.parse(claudeBody.messages[0].content)]){
  assert.deepEqual(Object.keys(sent),['candidates']);assert.equal(sent.candidates.length,6);
 }
 assert.ok(!JSON.stringify(bodies).includes(TRANSCRIPT_SENTINEL));
});
test('the Codex class is asked with the merge schema as the third argument of its JSON call',async t=>{
 const {CodexLanguageModel}=await import('../src/codex-language.js');
 const ids=await fixtureIds(t),calls=[];
 // Scripted: json is replaced, so no Codex process is started.
 class ScriptedCodex extends CodexLanguageModel{async json(...args){calls.push(args);return pairOutput(ids.g1,ids.g3);}}
 const {api}=await open(t,suggestionFixture(),new ScriptedCodex({verifyVersion:false}));
 const response=await suggest(api);assert.equal(response.status,200);
 assert.equal(calls.length,1);
 const [instructions,context,schema,signal]=calls[0];
 assert.equal(instructions,focusMergeContract);assert.equal(context.candidates.length,6);
 assert.equal(schema,focusMergeSchema);assert.ok(signal instanceof AbortSignal);
 assert.deepEqual(response.data.suggestions.map(s=>s.ids),[[ids.g1,ids.g3]]);
});
test('an external provider without a JSON call fails the suggestion as not supported and stores nothing',async t=>{
 const {api,file}=await open(t,suggestionFixture(),{name:'No JSON / test',external:true});
 const response=await suggest(api);
 assert.equal(response.status,501);assert.match(response.data.error,/not supported by this provider/);
 assert.equal('focusMergeProposal' in JSON.parse(await file()),false);
});
test('the merge schema requires exactly suggestions of two ids and two reasons, at most ten',()=>{
 const item=focusMergeSchema.properties.suggestions;
 assert.deepEqual(focusMergeSchema.required,['suggestions']);assert.equal(focusMergeSchema.additionalProperties,false);
 assert.equal(item.maxItems,10);assert.deepEqual(item.items.required,['ids','reason','reasonZh']);assert.equal(item.items.additionalProperties,false);
 assert.equal(item.items.properties.ids.minItems,2);assert.equal(item.items.properties.ids.maxItems,2);
 // The same 500-character cap as validateFocusMerges.
 assert.equal(item.items.properties.reason.maxLength,500);assert.equal(item.items.properties.reasonZh.maxLength,500);
});
test('invalid provider output is retried once and a second rejection fails the suggestion and stores no proposal',async t=>{
 const ids=await fixtureIds(t);
 const clustered=suggestionFixture();clustered.focusMerges={[ids.g5]:{members:[ids.g5,ids.g6],origin:'manual',createdAt:'2026-12-07T00:00:00.000Z'}};
 const reason='Both ask for the reasoning behind a choice.',reasonZh='兩者都要求說明選擇背後的理由。';
 const cases=[
  ['an unknown id',pairOutput(ids.g1,'0'.repeat(64)),/ids unknown id/],
  ['a repeated pair',{suggestions:[{ids:[ids.g1,ids.g3],reason,reasonZh},{ids:[ids.g3,ids.g1],reason,reasonZh}]},/ids repeated pair/],
  ['a pair of the same id',pairOutput(ids.g1,ids.g1),/ids names one Focus Point twice/],
  ['a pair already in one cluster',pairOutput(ids.g5,ids.g6),/ids already merged/,clustered],
  ['a reason without Latin letters',pairOutput(ids.g1,ids.g3,'兩者相同。'),/reason has no Latin characters/],
  ['a reasonZh without Han characters',pairOutput(ids.g1,ids.g3,reason,'Same thing.'),/reasonZh has no Han characters/],
  ['an extra field',{suggestions:[{ids:[ids.g1,ids.g3],reason,reasonZh,score:3}]},/missing or extra fields/],
  ['more than ten suggestions',{suggestions:Array.from({length:11},()=>({ids:[ids.g1,ids.g3],reason,reasonZh}))},/too many/],
  ['no suggestions list',{pairs:[]},/missing or extra fields/],
 ];
 for(const [label,bad,reasonPattern,data=suggestionFixture()] of cases){
  const model=scriptedModel(bad);
  const {api,file}=await open(t,data,model);
  const response=await suggest(api,'suggest-reject-0001');
  assert.equal(response.status,502,label);assert.match(response.data.error,/^Invalid provider output:/,label);assert.match(response.data.error,reasonPattern,label);
  assert.equal(model.calls.length,2,label);
  const stored=JSON.parse(await file());
  assert.equal('focusMergeProposal' in stored,false,label);
  assert.equal(stored.operations['suggest-reject-0001'].state,'failed',label);assert.equal(stored.operations['suggest-reject-0001'].validationRetries,1,label);
 }
});
test('a rejected first output followed by a valid one gives the valid proposal',async t=>{
 const ids=await fixtureIds(t);
 const model=scriptedModel(pairOutput(ids.g1,ids.g1),pairOutput(ids.g1,ids.g3));
 const {api,file}=await open(t,suggestionFixture(),model);
 const response=await suggest(api,'suggest-retry-0001');
 assert.equal(response.status,200);assert.equal(model.calls.length,2);
 assert.deepEqual(response.data.suggestions.map(s=>s.ids),[[ids.g1,ids.g3]]);
 assert.equal(JSON.parse(await file()).operations['suggest-retry-0001'].validationRetries,1);
});
test('a real-provider rate limit or timeout is the suggestion error and the fallback is not used',async t=>{
 const {AppError}=await import('../src/domain.js');
 const limited=scriptedModel(()=>{throw new AppError('Provider rate limit; retry later',429);});
 let opened=await open(t,suggestionFixture(),limited);
 let response=await suggest(opened.api,'suggest-busy-0001');
 assert.equal(response.status,429);
 let stored=JSON.parse(await opened.file());
 assert.equal('focusMergeProposal' in stored,false);assert.equal(stored.operations['suggest-busy-0001'].errorCode,'RATE_LIMIT');assert.equal(limited.calls.length,1);
 const hanging=scriptedModel(({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
 opened=await open(t,suggestionFixture(),hanging,{operationTimeoutMs:50});
 response=await suggest(opened.api,'suggest-timeout-01');
 assert.equal(response.status,504);
 stored=JSON.parse(await opened.file());
 assert.equal('focusMergeProposal' in stored,false);assert.equal(stored.operations['suggest-timeout-01'].errorCode,'TIMEOUT');
});
test('a repeated request id returns the stored model proposal without a second provider call',async t=>{
 const ids=await fixtureIds(t);
 const model=scriptedModel(pairOutput(ids.g1,ids.g3));
 const {api}=await open(t,suggestionFixture(),model);
 const first=await suggest(api,'suggest-replay-0001'),again=await suggest(api,'suggest-replay-0001');
 assert.equal(again.status,200);assert.deepEqual(again.data,first.data);assert.equal(model.calls.length,1);
 assert.equal((await suggest(api,'suggest-replay-0002')).status,200);assert.equal(model.calls.length,2);
});
test('the provider disclosure names the Focus Point texts and categories sent for merge suggestions',async t=>{
 const external=await open(t,suggestionFixture(),scriptedModel({suggestions:[]}));
 const outbound=(await external.api('/providers')).data.languageModel.outbound;
 assert.ok(outbound.some(entry=>/Focus Point texts/.test(entry)&&/categories/.test(entry)&&/merge suggestions/.test(entry)),JSON.stringify(outbound));
 const demonstration=await open(t,suggestionFixture());
 assert.deepEqual((await demonstration.api('/providers')).data.languageModel.outbound,[]);
});

const decide=(api,input)=>api('/focus-merges/decide',input);
test('accepting a fallback suggestion merges its pair as suggested-fallback and unmerge restores /api/progress',async t=>{
 const {api}=await open(t,suggestionFixture());
 const before=(await api('/progress')).data;
 const proposal=(await suggest(api)).data;const [first,second]=proposal.suggestions;
 const accepted=await decide(api,{action:'accept',suggestionId:first.suggestionId});
 assert.equal(accepted.status,200);
 const items=(await api('/progress')).data;assert.equal(items.length,before.length-1);
 const cluster=items.find(item=>item.members);
 assert.deepEqual(accepted.data,cluster);
 assert.deepEqual(cluster.members.map(m=>m.id).sort(),[...first.ids].sort());assert.equal(cluster.recurring,true);
 const stored=(await api('/workspace')).data;
 assert.equal(stored.focusMerges[cluster.id].origin,'suggested-fallback');
 assert.deepEqual(stored.focusMergeProposal,{...proposal,suggestions:[second]});
 assert.equal((await decide(api,{action:'unmerge',clusterId:cluster.id})).status,200);
 assert.deepEqual((await api('/progress')).data,before);
});
test('accepting a model suggestion merges its pair as suggested-model',async t=>{
 const ids=await fixtureIds(t);
 const {api}=await open(t,suggestionFixture(),scriptedModel(pairOutput(ids.g2,ids.g4)));
 const before=(await api('/progress')).data;
 const proposal=(await suggest(api)).data;
 const accepted=await decide(api,{action:'accept',suggestionId:proposal.suggestions[0].suggestionId});
 assert.equal(accepted.status,200);assert.deepEqual(accepted.data.members.map(m=>m.id),[ids.g2,ids.g4]);
 const stored=(await api('/workspace')).data;
 assert.equal(stored.focusMerges[accepted.data.id].origin,'suggested-model');
 assert.deepEqual(stored.focusMergeProposal.suggestions,[]);
 await decide(api,{action:'unmerge',clusterId:accepted.data.id});
 assert.deepEqual((await api('/progress')).data,before);
});
test('dismissing a suggestion merges nothing and removes only that suggestion',async t=>{
 const {api}=await open(t,suggestionFixture());
 const before=(await api('/progress')).data;
 const proposal=(await suggest(api)).data;const [first,second]=proposal.suggestions;
 const dismissed=await decide(api,{action:'dismiss',suggestionId:first.suggestionId});
 assert.equal(dismissed.status,200);assert.deepEqual(dismissed.data,{dismissed:first.suggestionId});
 assert.deepEqual((await api('/progress')).data,before);
 const stored=(await api('/workspace')).data;
 assert.equal('focusMerges' in stored,false);assert.deepEqual(stored.focusMergeProposal,{...proposal,suggestions:[second]});
 // Dismissed pairs are not remembered: the next run suggests the pair again.
 assert.deepEqual((await suggest(api)).data.suggestions.map(s=>s.ids),proposal.suggestions.map(s=>s.ids));
});
test('a stale, unknown, used, merged or deleted suggestion gives 409 and leaves the workspace file byte-identical',async t=>{
 const {api,file}=await open(t,suggestionFixture());
 const stale=(await suggest(api)).data.suggestions[0];
 const proposal=(await suggest(api)).data;const [first,second]=proposal.suggestions;
 await decide(api,{action:'dismiss',suggestionId:second.suggestionId});
 const expectConflict=async(label,suggestionId)=>{
  const before=await file();
  for(const action of ['accept','dismiss']){
   const response=await decide(api,{action,suggestionId});
   assert.equal(response.status,409,`${label} ${action}`);assert.equal(typeof response.data.error,'string');
   assert.equal(await file(),before,`${label} ${action}`);
  }
 };
 await expectConflict('from an earlier proposal',stale.suggestionId);
 await expectConflict('unknown','unknown-suggestion-0001');
 await expectConflict('already dismissed',second.suggestionId);
 // The pair was merged by hand since the suggestion was made.
 assert.equal((await decide(api,{action:'merge',ids:first.ids})).status,200);
 await expectConflict('merged since',first.suggestionId);
 const [clusterId]=Object.keys((await api('/workspace')).data.focusMerges);
 await decide(api,{action:'unmerge',clusterId});
 // One of its Focus Points no longer exists (its only record was deleted).
 const third=(await suggest(api)).data.suggestions[1];
 const progress=(await api('/progress')).data;const gone=progress.find(item=>item.id===third.ids[1]).evidence[0].recordId;
 assert.equal((await api(`/records/${gone}`,undefined,{method:'DELETE'})).status,200);
 await expectConflict('deleted since',third.suggestionId);
});
test('accept and dismiss refuse a missing or malformed suggestion id with 400 and write nothing',async t=>{
 const {api,file}=await open(t,suggestionFixture());
 await suggest(api);const before=await file();
 for(const input of [{action:'accept'},{action:'dismiss',suggestionId:42},{action:'accept',suggestionId:'x'},{action:'dismiss',suggestionId:'has spaces in it'},{action:'accept',suggestionId:['a'.repeat(10)]}]){
  const response=await decide(api,input);assert.equal(response.status,400,JSON.stringify(input));
  assert.equal(await file(),before,JSON.stringify(input));
 }
});
test('deleting a record prunes the suggestions naming a Focus Point that no longer exists',async t=>{
 const {api}=await open(t,suggestionFixture());
 const proposal=(await suggest(api)).data;const [first,second]=proposal.suggestions;
 const progress=(await api('/progress')).data;
 const gone=progress.find(item=>item.id===second.ids[0]).evidence[0].recordId;
 assert.equal((await api(`/records/${gone}`,undefined,{method:'DELETE'})).status,200);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal,{...proposal,suggestions:[first]});
 // A record that names no suggested Focus Point leaves the proposal as it was.
 const unrelated=progress.find(item=>item.focusPoint==='量化成果').evidence[0].recordId;
 assert.equal((await api(`/records/${unrelated}`,undefined,{method:'DELETE'})).status,200);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal,{...proposal,suggestions:[first]});
});
test('delete all removes the merge proposal',async t=>{
 const {api}=await open(t,suggestionFixture());
 assert.equal((await suggest(api)).status,200);
 assert.equal((await api('/workspace/delete',{confirmation:'DELETE ALL LOCAL DATA'})).status,200);
 assert.deepEqual((await api('/workspace')).data,{version:1,snapshots:{},analyses:{},records:{}});
});
// A focusMergeProposal hand-edited or damaged in the workspace file, and what a prune
// keeps of it (undefined: no proposal).
function damagedProposals(ids){
 const valid={suggestionId:'suggestion-valid-01',ids:[ids.g1,ids.g3],reason:'Both ask for reasons.',reasonZh:'兩者都要求理由。'};
 const head={id:'proposal-0001',source:'fallback',createdAt:'2026-12-07T00:00:00.000Z'};
 const ownProto=value=>JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);
 return [
  ['a string','proposal',undefined],
  ['an array',[valid],undefined],
  ['a number',7,undefined],
  ['null',null,undefined],
  ['an empty object',{},undefined],
  ['a numeric id',{...head,id:5,suggestions:[valid]},undefined],
  ['an unknown source',{...head,source:'oracle',suggestions:[valid]},undefined],
  ['suggestions is a string',{...head,suggestions:'all'},{...head,suggestions:[]}],
  ['suggestions is missing',head,{...head,suggestions:[]}],
  ['odd entries beside a valid suggestion',{...head,suggestions:[null,7,'x',[],{},valid]},{...head,suggestions:[valid]}],
  ['a suggestion with one id',{...head,suggestions:[{...valid,ids:[ids.g1]},valid]},{...head,suggestions:[valid]}],
  ['a suggestion naming one id twice',{...head,suggestions:[{...valid,ids:[ids.g1,ids.g1]}]},{...head,suggestions:[]}],
  ['a suggestion with numeric ids',{...head,suggestions:[{...valid,ids:[1,2]}]},{...head,suggestions:[]}],
  ['a suggestion with a short id',{...head,suggestions:[{...valid,suggestionId:'x'}]},{...head,suggestions:[]}],
  ['a suggestion without reasonZh',{...head,suggestions:[{suggestionId:'suggestion-novalue',ids:valid.ids,reason:'x'}]},{...head,suggestions:[]}],
  ['a suggestion naming a missing Focus Point',{...head,suggestions:[{...valid,suggestionId:'suggestion-gone-01',ids:[ids.g1,'0'.repeat(64)]},valid]},{...head,suggestions:[valid]}],
  ['an own __proto__ suggestion list',{...head,...ownProto([valid]),suggestions:[valid]},{...head,suggestions:[valid]}],
 ];
}
test('a malformed stored proposal never fails a read, a suggestion, an accept, a dismiss or a delete, and the prune stores it clean',async t=>{
 const ids=await fixtureIds(t);
 for(const [label,damaged,clean] of damagedProposals(ids)){
  let {api,file}=await open(t,{...suggestionFixture(),focusMergeProposal:damaged});
  assert.equal((await api('/progress')).status,200,label);assert.equal((await api('/workspace')).status,200,label);
  for(const action of ['accept','dismiss']){
   const before=await file();
   const response=await decide(api,{action,suggestionId:'suggestion-unknown-1'});
   assert.equal(response.status,409,`${label} ${action}`);assert.equal(await file(),before,`${label} ${action}`);
  }
  const usable=clean?.suggestions.find(s=>s.suggestionId==='suggestion-valid-01');
  if(usable)assert.equal((await decide(api,{action:'dismiss',suggestionId:usable.suggestionId})).status,200,label);
  assert.equal((await api(`/records/r6`,undefined,{method:'DELETE'})).status,200,label);
  const stored=JSON.parse(await file());
  if(clean===undefined)assert.equal('focusMergeProposal' in stored,false,label);
  else assert.deepEqual(stored.focusMergeProposal,usable?{...clean,suggestions:clean.suggestions.filter(s=>s!==usable)}:clean,label);
  ({api}=await open(t,{...suggestionFixture(),focusMergeProposal:damaged}));
  const replaced=await suggest(api);assert.equal(replaced.status,200,label);
  assert.deepEqual((await api('/workspace')).data.focusMergeProposal,replaced.data,label);
 }
});
test('a replay whose stored proposal was damaged since gives 409, not a server error',async t=>{
 const {api,directory}=await open(t,suggestionFixture());
 assert.equal((await suggest(api,'suggest-damaged-01')).status,200);
 const data=JSON.parse(await readFile(join(directory,'workspace.json'),'utf8'));
 for(const damaged of ['x',null,{id:data.focusMergeProposal.id,source:'oracle',createdAt:'now'}]){
  const reopened=await open(t,{...data,focusMergeProposal:damaged});
  const response=await suggest(reopened.api,'suggest-damaged-01');
  assert.equal(response.status,409,JSON.stringify(damaged));
 }
});
test('the offline v3-3 review still finds every protected model-contract file as the saved run captured it',async()=>{
 // Read only: the saved v3-3 artifacts and the current repository files; nothing is written.
 const {reviewArtifacts,captureCurrentSource}=await import('../evaluation/review-report.js');
 const {fileURLToPath}=await import('node:url');
 const root=join(fileURLToPath(new URL('..',import.meta.url)));
 const paths={raw:'results/codex-v3-3.json',frozen:'v3-3/codex-analysis.json',audit:'v3-3/codex-bilingual-audit.json',reviewPacket:'v3-3/codex-review-packet.json',semanticReviews:'v3-3/semantic-reviews.json',manifest:'v1/manifest.json',humanLabels:'v3-3/human-labels.json',creator:'v3-3/creator-validation.json',blindPacket:'v3-3/codex-label-blind-packet.json',labelFreeze:'v3-3/codex-label-freeze.json',source:'provenance/codex-v3-3-model-run-source.json'};
 const artifacts=Object.fromEntries(await Promise.all(Object.entries(paths).map(async([name,path])=>[name,JSON.parse(await readFile(join(root,'evaluation',path),'utf8'))])));
 let failure;
 try{reviewArtifacts({...artifacts,currentSource:await captureCurrentSource({codeRoot:root})});}catch(error){failure=error;}
 assert.doesNotMatch(String(failure?.message??''),/Model-contract source changed after the live run/);
});
test('a Focus Point deleted while the model call runs is pruned from the new proposal before it is stored',async t=>{
 const ids=await fixtureIds(t);
 const reason='Both ask for the reasoning behind a choice.',reasonZh='兩者都要求說明選擇背後的理由。';
 let started,release;const calling=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 const model=scriptedModel(async()=>{started();await gate;return {suggestions:[{ids:[ids.g1,ids.g3],reason,reasonZh},{ids:[ids.g2,ids.g4],reason,reasonZh}]};});
 const {api,file}=await open(t,suggestionFixture(),model);
 const pending=suggest(api,'suggest-deleted-01');
 await calling;
 // r4 is the only record of g4 (回答太長).
 assert.equal((await api('/records/r4',undefined,{method:'DELETE'})).status,200);
 release();
 const response=await pending;
 assert.equal(response.status,200);
 assert.deepEqual(response.data.suggestions.map(s=>s.ids),[[ids.g1,ids.g3]]);
 assert.ok(!JSON.stringify(response.data).includes(ids.g4));
 assert.deepEqual(JSON.parse(await file()).focusMergeProposal,response.data);
});
test('a suggestion whose pair a merge or an accept has put in one cluster leaves the proposal, and the rest still work',async t=>{
 const ids=await fixtureIds(t),[a,b,c]=[ids.g1,ids.g3,ids.g5];
 const reason='Both ask for the reasoning behind a choice.',reasonZh='兩者都要求說明選擇背後的理由。';
 const model=scriptedModel({suggestions:[{ids:[a,b],reason,reasonZh},{ids:[b,c],reason,reasonZh},{ids:[a,c],reason,reasonZh}]});
 const {api,file}=await open(t,suggestionFixture(),model);
 const [ab,bc,ac]=(await suggest(api)).data.suggestions;
 assert.equal((await decide(api,{action:'merge',ids:[a,b]})).status,200);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal.suggestions,[bc,ac]);
 const merged=(await api('/progress')).data;
 // The (a,b) suggestion is gone, so it is now stale.
 let before=await file();
 assert.equal((await decide(api,{action:'accept',suggestionId:ab.suggestionId})).status,409);assert.equal(await file(),before);
 // Accepting (b,c) extends the cluster; (a,c) is then in one cluster and leaves too.
 const accepted=await decide(api,{action:'accept',suggestionId:bc.suggestionId});
 assert.equal(accepted.status,200);assert.deepEqual(accepted.data.members.map(m=>m.id),[a,b,c]);
 assert.deepEqual((await api('/workspace')).data.focusMergeProposal.suggestions,[]);
 before=await file();
 assert.equal((await decide(api,{action:'dismiss',suggestionId:ac.suggestionId})).status,409);assert.equal(await file(),before);
 assert.equal((await decide(api,{action:'unmerge',clusterId:accepted.data.id})).status,200);
 assert.deepEqual((await api('/progress')).data,merged);
});
test('a fallback suggestion explains itself without a number or a percentage, in both languages',async t=>{
 const {api}=await open(t,suggestionFixture());
 const {suggestions}=(await suggest(api)).data;
 assert.equal(suggestions.length,2);
 for(const s of suggestions){
  assert.equal(s.reason,'Same question category and largely the same wording (a demonstration rule, not a judgement of meaning).');
  assert.equal(s.reasonZh,'同一題型類別，且用字高度重疊（示範規則，並非語意判斷）。');
  for(const text of [s.reason,s.reasonZh])assert.doesNotMatch(text,/[\p{Nd}%％]/u);
 }
});
test('a same-category pair whose similarity lies between 0.4 and 0.5 is not suggested',()=>{
 // 說明取捨理由 → {說明,明取,取捨,捨理,理由}; 說明取捨原因 → {說明,明取,取捨,捨原,原因}:
 // 3 shared of 5 + 5 − 3 = 7 → 3/7 ≈ 0.4286, above 0.4 and below 0.5.
 assert.equal(focusSimilarity('說明取捨理由','說明取捨原因'),3/7);
 assert.deepEqual(fallbackFocusMerges([{id:'a',text:'說明取捨理由',categories:['behavioral']},{id:'b',text:'說明取捨原因',categories:['behavioral']}]),[]);
});
test('items practised in two categories pair when they share one category and not when they share none',async t=>{
 const at=day=>`2026-12-0${day}T00:00:00.000Z`;
 const data=workspace([
  record('r1','說明取捨','role-fit',at(1)),record('r2','說明取捨','behavioral',at(2)),
  record('r3','說明取捨理由','behavioral',at(3)),record('r4','說明取捨理由','technical-communication',at(4)),
  record('r5','回答太短','role-fit',at(5)),record('r6','回答太短','experience-depth',at(6)),
  record('r7','回答太長','behavioral',at(7)),record('r8','回答太長','technical-communication',at(8)),
 ]);
 const {api}=await open(t,data);
 const progress=(await api('/progress')).data;
 // 說明取捨 [role-fit, behavioral] and 說明取捨理由 [behavioral, technical-communication] share
 // behavioral (similarity 3/5 = 0.6); 回答太短 [role-fit, experience-depth] and 回答太長
 // [behavioral, technical-communication] share none (similarity 2/4 = 0.5).
 assert.deepEqual((await suggest(api)).data.suggestions.map(s=>s.ids),[[idOf(progress,'說明取捨'),idOf(progress,'說明取捨理由')]]);
});
test('a provider reason or reasonZh of 501 characters is rejected and one of 500 is accepted',async t=>{
 const ids=await fixtureIds(t);
 for(const [label,output,status] of [
  ['reason of 500',pairOutput(ids.g1,ids.g3,'a'.repeat(500)),200],
  ['reasonZh of 500',pairOutput(ids.g1,ids.g3,undefined,'理'.repeat(500)),200],
  ['reason of 501',pairOutput(ids.g1,ids.g3,'a'.repeat(501)),502],
  ['reasonZh of 501',pairOutput(ids.g1,ids.g3,undefined,'理'.repeat(501)),502],
 ]){
  const model=scriptedModel(output);
  const {api,file}=await open(t,suggestionFixture(),model);
  const response=await suggest(api);
  assert.equal(response.status,status,label);
  if(status===502){assert.match(response.data.error,/too long/,label);assert.equal('focusMergeProposal' in JSON.parse(await file()),false,label);}
 }
});
test('a hand-edited suggestion naming a Focus Point that does not exist is refused with 409 and writes nothing',async t=>{
 const ids=await fixtureIds(t);
 const focusMergeProposal={id:'proposal-0001',source:'fallback',createdAt:'2026-12-07T00:00:00.000Z',suggestions:[{suggestionId:'suggestion-gone-01',ids:[ids.g1,'0'.repeat(64)],reason:'Both ask for reasons.',reasonZh:'兩者都要求理由。'}]};
 const {api,file}=await open(t,{...suggestionFixture(),focusMergeProposal});
 for(const action of ['accept','dismiss']){
  const before=await file();
  const response=await decide(api,{action,suggestionId:'suggestion-gone-01'});
  assert.equal(response.status,409,action);assert.equal(await file(),before,action);
 }
});
test('accepting a suggestion naming a resolved Focus Point is refused with 409, merges nothing and drops that suggestion; dismiss still works',async t=>{
 const {api}=await open(t,suggestionFixture());
 const proposal=(await suggest(api)).data;const [first,second]=proposal.suggestions;
 // Each suggestion names a single-evidence Focus Point: confirm it, then resolve it.
 for(const id of [first.ids[0],second.ids[1]]){
  assert.equal((await api(`/progress/${id}`,{action:'confirm'})).status,200);
  assert.equal((await api(`/progress/${id}`,{action:'status',status:'resolved'})).data.status,'resolved');
 }
 const before=(await api('/progress')).data;
 const refused=await decide(api,{action:'accept',suggestionId:first.suggestionId});
 assert.equal(refused.status,409);assert.equal(typeof refused.data.error,'string');
 assert.deepEqual((await api('/progress')).data,before);
 let stored=(await api('/workspace')).data;
 assert.equal('focusMerges' in stored,false);assert.deepEqual(stored.focusMergeProposal,{...proposal,suggestions:[second]});
 // The refused suggestion is gone, so a second accept is refused as no longer available.
 assert.equal((await decide(api,{action:'accept',suggestionId:first.suggestionId})).status,409);
 const dismissed=await decide(api,{action:'dismiss',suggestionId:second.suggestionId});
 assert.equal(dismissed.status,200);assert.deepEqual(dismissed.data,{dismissed:second.suggestionId});
 stored=(await api('/workspace')).data;
 assert.equal('focusMerges' in stored,false);assert.deepEqual(stored.focusMergeProposal,{...proposal,suggestions:[]});
 assert.deepEqual((await api('/progress')).data,before);
});
test('a cluster\'s status decision survives another cluster being accepted or unmerged and a restart on the same workspace',async t=>{
 const ids=await fixtureIds(t);
 const {api,directory}=await open(t,suggestionFixture());
 // 量化成果 and 量化影響 are never suggested (similarity 0.2): merge them by hand and mark the cluster improving.
 const kept=(await decide(api,{action:'merge',ids:[ids.g5,ids.g6]})).data;assert.equal(kept.id,ids.g5);
 assert.equal((await api(`/progress/${kept.id}`,{action:'status',status:'improving'})).data.status,'improving');
 const status=async(call=api)=>(await call('/progress')).data.find(item=>item.id===kept.id).status;
 const [first,second]=(await suggest(api)).data.suggestions;
 const accepted=await decide(api,{action:'accept',suggestionId:first.suggestionId});assert.equal(accepted.status,200);
 assert.equal(await status(),'improving','after another cluster is created by accept');
 assert.equal((await decide(api,{action:'accept',suggestionId:second.suggestionId})).status,200);
 assert.equal(await status(),'improving','after a second cluster is created by accept');
 assert.equal((await decide(api,{action:'unmerge',clusterId:accepted.data.id})).status,200);
 assert.equal(await status(),'improving','after another cluster is unmerged');
 const expected=(await api('/progress')).data;
 const {server}=await createApplication({directory,languageModel:new FakeLanguageModel()});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const restarted=async path=>({data:await(await fetch(`http://127.0.0.1:${server.address().port}/api${path}`)).json()});
 assert.equal(await status(restarted),'improving','after a restart on the same workspace file');
 assert.deepEqual((await restarted('/progress')).data,expected);
});
test('accepting a suggestion that pairs a cluster with a Focus Point holding more evidence keeps the cluster\'s key and status',async t=>{
 const at=day=>`2026-12-0${day}T00:00:00.000Z`;
 const data=workspace([
  record('r1','說明取捨','technical-communication',at(1)),record('r2','回答太短','behavioral',at(2)),
  record('r3','說明取捨理由','technical-communication',at(3)),record('r4','說明取捨理由','technical-communication',at(4)),record('r5','說明取捨理由。','technical-communication',at(5)),
  record('r6','量化成果','experience-depth',at(6)),
 ]);
 const {api,directory}=await open(t,data);
 const progress=(await api('/progress')).data;
 const [kept,short,heavy]=['說明取捨','回答太短','說明取捨理由'].map(text=>idOf(progress,text));
 assert.equal((await decide(api,{action:'merge',ids:[kept,short]})).data.id,kept);
 assert.equal((await api(`/progress/${kept}`,{action:'status',status:'improving'})).data.status,'improving');
 const before=JSON.stringify((await api('/progress')).data);
 // The fallback pairs the cluster (說明取捨) with 說明取捨理由, which has three records to its two.
 const [suggestion]=(await suggest(api)).data.suggestions;assert.deepEqual(suggestion.ids,[kept,heavy]);
 const accepted=await decide(api,{action:'accept',suggestionId:suggestion.suggestionId});
 assert.equal(accepted.status,200);assert.equal(accepted.data.id,kept);assert.equal(accepted.data.status,'improving');
 assert.deepEqual(accepted.data.members.map(m=>m.id),[kept,short,heavy]);
 assert.equal((await api('/workspace')).data.focusMerges[kept].origin,'suggested-fallback');
 const items=(await api('/progress')).data;
 const {server}=await createApplication({directory,languageModel:new FakeLanguageModel()});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 assert.deepEqual(await(await fetch(`http://127.0.0.1:${server.address().port}/api/progress`)).json(),items);
 assert.equal((await decide(api,{action:'unmerge',clusterId:kept})).status,200);
 assert.equal(JSON.stringify((await api('/progress')).data),before);
});
