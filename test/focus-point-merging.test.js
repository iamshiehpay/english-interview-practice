import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {harness,setup} from './helpers.js';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
import {progressView,focusCandidate} from '../src/progress.js';
async function complete(api,record,focus){
 for(const transcript of ['I built a prototype.','I built a prototype and compared alternatives.']){await api(`/records/${record.id}/attempts`,{transcript});await api(`/records/${record.id}/feedback`,{});}
 return (await api(`/records/${record.id}/complete`,{focusPoint:focus})).data;
}
async function loop(api,{snapshot,analysis},questionId,focus){
 const record=(await api('/records',{snapshotId:snapshot.id,questionId})).data;return complete(api,record,focus);
}
const byFocus=(items,text)=>items.find(item=>item.focusPoint===text);
const decide=(api,input)=>api('/focus-merges/decide',input);
test('merging two single-evidence Focus Points gives one recurring item holding both members',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 const first=await complete(api,s.record,'Explain trade-offs');const second=await loop(api,s,'q2','Compare the alternatives you rejected');
 const before=(await api('/progress')).data;assert.equal(before.length,2);assert.ok(before.every(item=>!item.recurring&&!('members' in item)));
 const a=byFocus(before,'Explain trade-offs'),b=byFocus(before,'Compare the alternatives you rejected');
 const merged=await decide(api,{action:'merge',ids:[b.id,a.id]});assert.equal(merged.status,200);
 const items=(await api('/progress')).data;assert.equal(items.length,1);
 // Equal evidence: the earlier first completion is the canonical member and keys the item.
 const [cluster]=items;assert.equal(cluster.id,a.id);assert.equal(cluster.focusPoint,'Explain trade-offs');assert.equal(cluster.recurring,true);assert.equal(cluster.status,'active');
 assert.deepEqual(cluster.evidence.map(e=>e.recordId).sort(),[first.id,second.id].sort());
 assert.deepEqual(cluster.members,[{id:a.id,focusPoint:'Explain trade-offs'},{id:b.id,focusPoint:'Compare the alternatives you rejected'}]);
 assert.deepEqual(merged.data,cluster);
});
test('an invalid merge is refused with 4xx and leaves the workspace file byte-identical',async t=>{
 const {api,directory}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','Quantify the impact');
 const [a,b,c]=(await api('/progress')).data.map(item=>item.id);
 assert.equal((await decide(api,{action:'merge',ids:[a,b]})).status,200);
 const file=()=>readFile(join(directory,'workspace.json'));const before=await file();
 for(const [input,status] of [
  [{action:'merge',ids:[a,'0'.repeat(64)]},404],
  [{action:'merge',ids:[c,c]},400],
  [{action:'merge',ids:[a,b]},409],
  [{action:'merge',ids:[b,a]},409],
  [{action:'merge',ids:[a]},400],
  [{action:'merge',ids:[a,b,c]},400],
  [{action:'merge',ids:'a,b'},400],
  [{action:'merge',ids:[a,42]},400],
  [{action:'accept',suggestionId:'x'},400],
  [{action:'split',ids:[a,c]},400],
  [{ids:[a,c]},400],
 ]){
  const response=await decide(api,input);assert.equal(response.status,status,JSON.stringify(input));assert.equal(typeof response.data.error,'string');
  assert.deepEqual(await file(),before,JSON.stringify(input));
 }
});
test('merge then unmerge returns /api/progress to the body before the merge',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','Quantify the impact');
 const before=(await api('/progress')).data;const [a,b]=before.map(item=>item.id);
 const cluster=(await decide(api,{action:'merge',ids:[a,b]})).data;
 const unmerged=await decide(api,{action:'unmerge',clusterId:cluster.id});assert.equal(unmerged.status,200);assert.deepEqual(unmerged.data,{unmerged:cluster.id});
 assert.deepEqual((await api('/progress')).data,before);
 assert.equal('focusMerges' in (await api('/workspace')).data,false);
});
test('a decision on the canonical member applies to the cluster and unmerge restores each member\'s own decision',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 await api(`/progress/${b}`,{action:'confirm'});await api(`/progress/${b}`,{action:'status',status:'improving'});
 const memberBefore=(await api('/progress')).data.find(item=>item.id===b);assert.equal(memberBefore.status,'improving');
 const cluster=(await decide(api,{action:'merge',ids:[b,a]})).data;assert.equal(cluster.id,a);
 // The cluster follows the canonical member's (absent) decision, not b's.
 assert.equal(cluster.status,'active');assert.equal(cluster.confirmed,false);assert.deepEqual(cluster.history,[]);
 assert.equal((await api(`/progress/${b}`,{action:'status',status:'resolved'})).status,404);
 let decided=(await api(`/progress/${a}`,{action:'confirm'})).data;assert.equal(decided.confirmed,true);assert.deepEqual(decided.members.map(m=>m.id),[a,b]);
 decided=(await api(`/progress/${a}`,{action:'status',status:'resolved'})).data;assert.equal(decided.status,'resolved');
 assert.deepEqual((await api('/progress')).data,[decided]);
 assert.deepEqual((await api('/workspace')).data.progressDecisions[b],{confirmed:true,rejected:false,status:'improving',history:memberBefore.history});
 await decide(api,{action:'unmerge',clusterId:a});
 const items=(await api('/progress')).data;
 assert.deepEqual(items.find(item=>item.id===b),memberBefore);
 const canonical=items.find(item=>item.id===a);assert.equal(canonical.confirmed,true);assert.equal(canonical.status,'resolved');assert.equal(canonical.evidence.length,1);
});
test('extending a cluster or merging two clusters makes one cluster, and unmerge restores the clusters it replaced',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 await loop(api,s,'q3','Quantify the impact');await loop(api,s,'q4','quantify the IMPACT.');
 await loop(api,s,'q5','State the decision first');await loop(api,s,'q6','Close with the result');
 const singles=(await api('/progress')).data;const [a,b,c,d,e]=singles.map(item=>item.id);
 assert.equal(singles.find(item=>item.id===c).evidence.length,2);
 await decide(api,{action:'merge',ids:[a,b]});const pair=(await api('/progress')).data;
 // c has the most evidence, so it becomes the canonical member of the extended cluster.
 const extended=(await decide(api,{action:'merge',ids:[c,b]})).data;
 assert.equal(extended.id,c);assert.deepEqual(extended.members.map(m=>m.id),[a,b,c]);assert.equal(extended.evidence.length,4);
 assert.equal((await api('/progress')).data.length,3);
 await decide(api,{action:'unmerge',clusterId:c});assert.deepEqual((await api('/progress')).data,pair);
 await decide(api,{action:'merge',ids:[d,e]});const twoClusters=(await api('/progress')).data;assert.equal(twoClusters.length,3);
 const joined=(await decide(api,{action:'merge',ids:[e,b]})).data;assert.equal(joined.id,a);assert.deepEqual(joined.members.map(m=>m.id),[a,b,d,e]);
 assert.equal((await api('/progress')).data.length,2);
 await decide(api,{action:'unmerge',clusterId:a});assert.deepEqual((await api('/progress')).data,twoClusters);
 await decide(api,{action:'unmerge',clusterId:a});await decide(api,{action:'unmerge',clusterId:d});
 assert.deepEqual((await api('/progress')).data,singles);
});
test('an invalid unmerge is refused with 4xx and leaves the workspace file byte-identical',async t=>{
 const {api,directory}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','Quantify the impact');
 const [a,b,c]=(await api('/progress')).data.map(item=>item.id);
 await decide(api,{action:'merge',ids:[a,b]});
 const file=()=>readFile(join(directory,'workspace.json'));const before=await file();
 for(const [input,status] of [
  [{action:'unmerge',clusterId:b},404],
  [{action:'unmerge',clusterId:c},404],
  [{action:'unmerge',clusterId:'0'.repeat(64)},404],
  [{action:'unmerge',clusterId:'__proto__'},404],
  [{action:'unmerge'},400],
  [{action:'unmerge',clusterId:[a]},400],
  [{action:'unmerge',ids:[a,b]},400],
 ]){
  const response=await decide(api,input);assert.equal(response.status,status,JSON.stringify(input));assert.equal(typeof response.data.error,'string');
  assert.deepEqual(await file(),before,JSON.stringify(input));
 }
});
test('a new completed record whose normalised text equals a member\'s joins the cluster',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');const second=await loop(api,s,'q2','Compare the alternatives you rejected');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 const cluster=(await decide(api,{action:'merge',ids:[a,b]})).data;
 const third=await loop(api,s,'q3','COMPARE the alternatives, you rejected!');
 const items=(await api('/progress')).data;assert.equal(items.length,1);
 assert.equal(items[0].id,a);assert.deepEqual(items[0].members,cluster.members);
 assert.deepEqual(items[0].evidence.map(e=>e.recordId),[...cluster.evidence.map(e=>e.recordId),third.id]);
 assert.equal(items[0].evidence.filter(e=>[second.id,third.id].includes(e.recordId)).length,2);
});
test('deleting records dissolves a cluster below two live members and the stored merge goes with it',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');const second=await loop(api,s,'q2','Compare the alternatives you rejected');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 await decide(api,{action:'merge',ids:[a,b]});
 assert.equal((await api(`/records/${second.id}`,undefined,'DELETE')).status,200);
 const items=(await api('/progress')).data;assert.deepEqual(items.map(item=>item.id),[a]);assert.equal('members' in items[0],false);assert.equal(items[0].recurring,false);
 assert.equal('focusMerges' in (await api('/workspace')).data,false);
 // The merge is gone, so the same text completed again stays a separate item.
 await loop(api,s,'q3','Compare the alternatives you rejected');assert.equal((await api('/progress')).data.length,2);
});
test('a cluster whose canonical member loses all evidence re-keys to the live member with the most evidence',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','compare the alternatives you rejected');
 const cRecords=[await loop(api,s,'q4','Quantify the impact'),await loop(api,s,'q5','Quantify the impact.'),await loop(api,s,'q6','QUANTIFY the impact')];
 const [a,b,c]=(await api('/progress')).data.map(item=>item.id);
 await api(`/progress/${b}`,{action:'status',status:'improving'});
 // b has two records and a one, so the pair is keyed by b; c has three, so the extended cluster is keyed by c.
 assert.equal((await decide(api,{action:'merge',ids:[a,b]})).data.id,b);
 assert.equal((await decide(api,{action:'merge',ids:[c,a]})).data.id,c);
 await api(`/progress/${c}`,{action:'status',status:'resolved'});
 for(const record of cRecords.slice(0,2))await api(`/records/${record.id}`,undefined,'DELETE');
 assert.equal((await api('/progress')).data[0].id,c,'c keeps one record, so it stays canonical');
 await api(`/records/${cRecords[2].id}`,undefined,'DELETE');
 const items=(await api('/progress')).data;assert.equal(items.length,1);
 assert.equal(items[0].id,b);assert.deepEqual(items[0].members.map(m=>m.id),[a,b]);assert.equal(items[0].evidence.length,3);assert.equal(items[0].status,'improving');
 const workspace=(await api('/workspace')).data;
 assert.deepEqual(Object.keys(workspace.focusMerges),[b]);assert.deepEqual(workspace.focusMerges[b].members,[a,b]);assert.equal(c in workspace.progressDecisions,false);
 // The entry the cluster replaced held the same two members, so unmerge leaves both unmerged.
 await decide(api,{action:'unmerge',clusterId:b});
 assert.deepEqual((await api('/progress')).data.map(item=>[item.id,item.status]),[[a,null],[b,'improving']]);
});
test('delete all clears focusMerges',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);await decide(api,{action:'merge',ids:[a,b]});
 assert.ok((await api('/workspace')).data.focusMerges);
 assert.equal((await api('/workspace/delete',{confirmation:'DELETE ALL LOCAL DATA'})).status,200);
 assert.deepEqual((await api('/workspace')).data,{version:1,snapshots:{},analyses:{},records:{}});assert.deepEqual((await api('/progress')).data,[]);
});
test('a new application on the same workspace directory serves the same cluster',async t=>{
 const {api,directory}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','Quantify the impact');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);await decide(api,{action:'merge',ids:[b,a]});await api(`/progress/${a}`,{action:'status',status:'improving'});
 const expected=(await api('/progress')).data;assert.equal(expected.length,2);
 const {server}=await createApplication({directory,languageModel:new FakeLanguageModel()});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const restarted=await(await fetch(`http://127.0.0.1:${server.address().port}/api/progress`)).json();
 assert.deepEqual(restarted,expected);assert.equal(restarted[0].members.length,2);assert.equal(restarted[0].status,'improving');
});
const fixtureRecord=(id,focusPoint,question,completedAt)=>({id,snapshotId:'job',status:'completed',focusPoint,completedAt,question:{text:`Question ${question.id}`,...question},attempts:[{feedback:{priorityImprovement:{text:'Name one trade-off.',quote:'I built it.'}}}]});
function fixture(){
 const questions=[{id:'q1',category:'role-fit',capabilityIds:['c1']},{id:'q2',category:'experience-depth',capabilityIds:['c2']},{id:'q3',category:'behavioral',capabilityIds:['c1']},{id:'q4',category:'technical-communication',capabilityIds:['c2']},{id:'q5',category:'role-fit',capabilityIds:['c1']}];
 const records={r1:fixtureRecord('r1','Explain trade-offs',questions[0],'2026-12-01T00:00:00.000Z'),r2:fixtureRecord('r2','Compare the alternatives you rejected',questions[2],'2026-12-02T00:00:00.000Z'),r3:fixtureRecord('r3','Quantify the impact',questions[1],'2026-12-03T00:00:00.000Z')};
 const view={questions:[{id:'self-introduction',source:'common',category:'role-fit',capabilityIds:[]},...questions],history:{q1:['r1'],q2:['r3'],q3:['r2'],q4:[],q5:[]}};
 return {data:{version:1,snapshots:{},analyses:{},records},view};
}
test('focusCandidate scores each Focus Point once and a cluster as one item',()=>{
 const {data,view}=fixture();const items=progressView(data);const [a,b]=items.map(item=>item.id);
 // Unmerged: q1, q3 and q5 share capability c1 with two Focus Points, q2 and q4 share c2 with one; q5 is the least practised of the top.
 assert.deepEqual(focusCandidate(view,data,'job'),{questionId:'q5',score:2});
 const merged={...data,focusMerges:{[a]:{members:[a,b],origin:'manual',createdAt:'2026-12-04T00:00:00.000Z'}}};
 // Merged: every question now scores one, so the least practised question, q4, comes first.
 assert.deepEqual(focusCandidate(view,merged,'job'),{questionId:'q4',score:1});
 assert.deepEqual(view.recommendation,undefined,'the question set view is not changed');
 const resolved={...merged,progressDecisions:Object.fromEntries(progressView(data).map(item=>[item.id,{confirmed:true,rejected:false,status:'resolved',history:[]}]))};
 assert.equal(focusCandidate(view,resolved,'job'),null);
 assert.equal(focusCandidate(view,{version:1,records:{}},'job'),null);
});
test('the recommended next question scores a merged cluster as one Focus Point',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q3','Compare the alternatives you rejected');await loop(api,s,'q2','Quantify the impact');
 const reason='Practise a capability or category linked to an unresolved Focus Point; choose any other question if you prefer.';
 const unmerged=(await api(`/snapshots/${s.snapshot.id}/analysis`)).data.recommendation;
 assert.deepEqual(unmerged,{questionId:'q5',reason,reasonZh:'優先練習與尚未解決的練習重點相關的能力或題型；你也可以選擇其他題目。'});
 const [a,b]=(await api('/progress')).data.map(item=>item.id);await decide(api,{action:'merge',ids:[a,b]});
 assert.deepEqual((await api(`/snapshots/${s.snapshot.id}/analysis`)).data.recommendation,{...unmerged,questionId:'q4'});
});
test('merge, unmerge and /api/progress make no model call and change no record, Focus Point or decision',async t=>{
 let calls=0;const model=new FakeLanguageModel();
 const counted=new Proxy(model,{get(target,key){const value=Reflect.get(target,key);return typeof value==='function'?(...args)=>{calls++;return value.apply(target,args);}:value;}});
 const {api}=await harness(t,counted);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 assert.ok(calls>0,'the counting wrapper sees model calls');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);await api(`/progress/${b}`,{action:'confirm'});
 const before=(await api('/workspace')).data;calls=0;
 await api('/progress');const cluster=(await decide(api,{action:'merge',ids:[a,b]})).data;await api('/progress');
 const merged=(await api('/workspace')).data;
 assert.deepEqual(merged.records,before.records);assert.deepEqual(merged.progressDecisions,before.progressDecisions);
 assert.deepEqual(cluster.members.map(m=>m.focusPoint),['Explain trade-offs','Compare the alternatives you rejected']);
 await decide(api,{action:'unmerge',clusterId:cluster.id});await api('/progress');
 assert.equal(calls,0);assert.deepEqual((await api('/workspace')).data,before);
});
test('a workspace without focusMerges lists items with exactly the fields of the base view and no members',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Explain trade-offs!');await loop(api,s,'q3','Quantify the impact');
 const items=(await api('/progress')).data;assert.equal(items.length,2);
 for(const item of items)assert.deepEqual(Object.keys(item),['id','focusPoint','evidence','recurring','confirmed','rejected','status','history']);
});
test('with equal evidence the canonical member is the one completed first, not the one opened first',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 const sooner=(await api('/records',{snapshotId:s.snapshot.id,questionId:'q2'})).data;
 await complete(api,sooner,'Close with the result');await complete(api,s.record,'State the decision first');
 const items=(await api('/progress')).data;
 assert.deepEqual(items.map(item=>item.focusPoint),['State the decision first','Close with the result'],'list order follows the record opened first');
 assert.equal((await decide(api,{action:'merge',ids:[items[0].id,items[1].id]})).data.id,items[1].id);
});
// A workspace whose focusMerges was hand-edited or damaged: built once with four
// single-evidence Focus Points a, b, c, d, then copied with the given focusMerges into
// a fresh directory before a new application opens it (or with `text` as the whole file).
async function damagedBase(t){
 const {api,directory}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','Quantify the impact');await loop(api,s,'q4','State the decision first');
 const [a,b,c,d]=(await api('/progress')).data.map(item=>item.id);
 const base=JSON.parse(await readFile(join(directory,'workspace.json'),'utf8'));
 const dRecord=Object.values(base.records).find(r=>r.focusPoint==='State the decision first').id;
 const open=async(t,focusMerges,text=JSON.stringify({...base,focusMerges}))=>{
  const dir=await mkdtemp(join(tmpdir(),'coach-damaged-'));
  await writeFile(join(dir,'workspace.json'),text);
  const {server}=await createApplication({directory:dir,languageModel:new FakeLanguageModel()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${server.address().port}/api`;
  return async(path,data,method)=>{const res=await fetch(url+path,{method:method||(data===undefined?'GET':'POST'),headers:{'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});return {status:res.status,data:await res.json()};};
 };
 return {ids:{a,b,c,d},base,dRecord,snapshotId:s.snapshot.id,open};
}
async function assertStoredMerges(api,clean,label){
 const stored=(await api('/workspace')).data;
 if(clean===undefined)assert.equal('focusMerges' in stored,false,label);else assert.deepEqual(stored.focusMerges,clean,label);
}
function damagedCases({a,b,c}){
 const valid={members:[a,b],origin:'manual',createdAt:'2026-12-04T00:00:00.000Z'};
 const wide={members:[a,b,c],origin:'manual',createdAt:'2026-12-05T00:00:00.000Z'};
 const ownProto=value=>JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);
 return [
  ['focusMerges is a string','merged',undefined],
  ['focusMerges is an array',[{members:[a,b]}],undefined],
  ['focusMerges is a number',42,undefined],
  ['focusMerges is null',null,undefined],
  ['focusMerges is false',false,undefined],
  ['a null entry beside a valid cluster',{[a]:valid,[c]:null},{[a]:valid}],
  ['a number entry beside a valid cluster',{[a]:valid,[c]:7},{[a]:valid}],
  ['a string entry beside a valid cluster',{[a]:valid,[c]:'c'},{[a]:valid}],
  ['an empty entry beside a valid cluster',{[a]:valid,[c]:{}},{[a]:valid}],
  ['null members beside a valid cluster',{[a]:valid,[c]:{members:null}},{[a]:valid}],
  ['object members beside a valid cluster',{[a]:valid,[c]:{members:{0:b,1:c}}},{[a]:valid}],
  ['string members beside a valid cluster',{[a]:valid,[c]:{members:`${b},${c}`}},{[a]:valid}],
  ['non-string members are ignored',{[a]:{...valid,members:[a,42,null,{},[c],b]}},{[a]:valid}],
  ['non-string members leave one live member',{[a]:{members:[a,7,null]}},undefined],
  ['a malformed __proto__ entry beside a valid cluster',Object.assign(ownProto({members:'x'}),{[a]:valid}),{[a]:valid}],
  ['replaced is a string',{[a]:{...wide,replaced:'x'}},{[a]:wide}],
  ['replaced is an array',{[a]:{...wide,replaced:[{members:[a,b]}]}},{[a]:wide}],
  ['replaced holds a null entry',{[a]:{...wide,replaced:{[a]:valid,[c]:null}}},{[a]:{...wide,replaced:{[a]:valid}}}],
  ['replaced holds numeric members',{[a]:{...wide,replaced:{[a]:{members:5}}}},{[a]:wide}],
  ['replaced is malformed deeper down',{[a]:{...wide,replaced:{[a]:{...valid,replaced:{x:null,y:{members:7},z:'z'}}}}},{[a]:{...wide,replaced:{[a]:valid}}}],
  ['replaced holds an own __proto__ key',{[a]:{...wide,replaced:ownProto({members:[a,b]})}},{[a]:{...wide,replaced:{[a]:{members:[a,b]}}}}],
 ];
}
test('a malformed focusMerges never fails a read, a decision or a merge, and merge then unmerge stores it clean',async t=>{
 const {ids,base,snapshotId,open}=await damagedBase(t);
 for(const [label,damaged,clean] of damagedCases(ids)){
  const api=await open(t,damaged);
  const progress=await api('/progress');assert.equal(progress.status,200,label);
  assert.deepEqual(progress.data,JSON.parse(JSON.stringify(progressView({...base,focusMerges:clean}))),label);
  assert.equal((await api(`/snapshots/${snapshotId}/analysis`)).status,200,label);
  assert.equal((await api(`/progress/${progress.data[0].id}`,{action:'confirm'})).status,200,label);
  const merged=await decide(api,{action:'merge',ids:[ids.d,progress.data[0].id]});assert.equal(merged.status,200,label);
  assert.equal((await decide(api,{action:'unmerge',clusterId:merged.data.id})).status,200,label);
  assert.equal((await decide(api,{action:'unmerge',clusterId:'__proto__'})).status,404,label);
  await assertStoredMerges(api,clean,label);
  assert.equal(({}).members,undefined,label);
 }
});
test('completing or deleting a record on a malformed focusMerges succeeds and the prune stores it clean',async t=>{
 const {ids,dRecord,snapshotId,open}=await damagedBase(t);
 for(const [label,damaged,clean] of damagedCases(ids)){
  let api=await open(t,damaged);
  const record=(await api('/records',{snapshotId,questionId:'q5'})).data;
  for(const transcript of ['I built a prototype.','I built a prototype and compared alternatives.']){await api(`/records/${record.id}/attempts`,{transcript});await api(`/records/${record.id}/feedback`,{});}
  assert.equal((await api(`/records/${record.id}/complete`,{focusPoint:'Close with the result'})).status,200,label);
  await assertStoredMerges(api,clean,label);assert.equal((await api('/progress')).status,200,label);
  api=await open(t,damaged);
  assert.equal((await api(`/records/${dRecord}`,undefined,'DELETE')).status,200,label);
  await assertStoredMerges(api,clean,label);assert.equal((await api('/progress')).status,200,label);
 }
});
test('overlapping stored merges let the earlier entry win, in the view and in the stored state after a prune',async t=>{
 const {ids:{a,b,c,d},base,snapshotId,open}=await damagedBase(t);
 for(const [label,damaged,clean] of [
  ['the later entry dissolves below two members',{[a]:{members:[a,b]},[b]:{members:[b,c]}},{[a]:{members:[a,b]}}],
  ['the later entry keeps its other members and re-keys',{[a]:{members:[a,b]},[b]:{members:[b,c,d]}},{[a]:{members:[a,b]},[c]:{members:[c,d]}}],
 ]){
  const api=await open(t,damaged);
  const items=(await api('/progress')).data;const recordIds=items.flatMap(item=>item.evidence.map(e=>e.recordId));
  assert.equal(new Set(recordIds).size,recordIds.length,`${label}: no evidence is listed in two items`);
  assert.equal(recordIds.length,Object.keys(base.records).length,label);
  assert.deepEqual(items,JSON.parse(JSON.stringify(progressView({...base,focusMerges:clean}))),label);
  const record=(await api('/records',{snapshotId,questionId:'q5'})).data;
  for(const transcript of ['I built a prototype.','I built a prototype and compared alternatives.']){await api(`/records/${record.id}/attempts`,{transcript});await api(`/records/${record.id}/feedback`,{});}
  assert.equal((await api(`/records/${record.id}/complete`,{focusPoint:'Close with the result'})).status,200,label);
  await assertStoredMerges(api,clean,label);
 }
});
test('a cluster whose canonical member is not its first member shows the canonical member\'s Focus Point',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');await loop(api,s,'q3','compare the alternatives you rejected!');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 // b has two records and a one, so b is canonical although a comes first in group order.
 const cluster=(await decide(api,{action:'merge',ids:[a,b]})).data;
 assert.equal(cluster.id,b);assert.deepEqual(cluster.members.map(m=>m.id),[a,b]);
 assert.equal(cluster.focusPoint,'Compare the alternatives you rejected');
 assert.equal((await api('/progress')).data[0].focusPoint,'Compare the alternatives you rejected');
});
test('a cluster whose members\' records interleave in time lists its evidence in record order',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 const first=await complete(api,s.record,'Explain trade-offs');const second=await loop(api,s,'q2','Compare the alternatives you rejected');const third=await loop(api,s,'q3','explain trade-offs!');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 const cluster=(await decide(api,{action:'merge',ids:[a,b]})).data;
 assert.deepEqual(cluster.evidence.map(e=>e.recordId),[first.id,second.id,third.id]);
 assert.deepEqual((await api('/progress')).data[0].evidence.map(e=>e.recordId),[first.id,second.id,third.id]);
});
test('a stored merge records when it was made as an ISO time from the application clock',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 const [a,b]=(await api('/progress')).data.map(item=>item.id);
 const before=Date.now();await decide(api,{action:'merge',ids:[a,b]});const after=Date.now();
 const {createdAt}=(await api('/workspace')).data.focusMerges[a];
 assert.equal(typeof createdAt,'string');assert.equal(new Date(createdAt).toISOString(),createdAt);
 assert.ok(Date.parse(createdAt)>=before&&Date.parse(createdAt)<=after,`${createdAt} is the time of the merge`);
});
test('a replaced entry that stays a smaller cluster after a deletion is kept, and unmerge restores it',async t=>{
 const {api}=await harness(t);const s=await setup(api);
 await complete(api,s.record,'Explain trade-offs');await loop(api,s,'q2','Compare the alternatives you rejected');
 const cRecord=await loop(api,s,'q3','Quantify the impact');await loop(api,s,'q4','State the decision first');
 const [a,b,c,d]=(await api('/progress')).data.map(item=>item.id);
 await decide(api,{action:'merge',ids:[a,b]});await decide(api,{action:'merge',ids:[c,a]});
 assert.deepEqual((await decide(api,{action:'merge',ids:[d,a]})).data.members.map(m=>m.id),[a,b,c,d]);
 assert.equal((await api(`/records/${cRecord.id}`,undefined,'DELETE')).status,200);
 const stored=(await api('/workspace')).data.focusMerges;
 // The cluster is now a, b, d; the entry it replaced (a, b, c) is now a, b: smaller, so kept.
 assert.deepEqual(Object.keys(stored),[a]);assert.deepEqual(stored[a].members,[a,b,d]);
 assert.deepEqual(Object.keys(stored[a].replaced),[a]);assert.deepEqual(stored[a].replaced[a].members,[a,b]);
 assert.equal((await decide(api,{action:'unmerge',clusterId:a})).status,200);
 const items=(await api('/progress')).data;
 assert.deepEqual(items.map(item=>[item.id,item.members?.map(m=>m.id)]),[[a,[a,b]],[d,undefined]]);
});
test('a hand-edited replaced history 20,000 levels deep never fails a read, and its levels past the bound read as absent',async t=>{
 const {ids:{a,b,c},base,snapshotId,open}=await damagedBase(t);
 // Built as text: each level holds a, b, c and replaces the next, down to a valid a, b entry.
 const depth=20000,valid={members:[a,b],origin:'manual',createdAt:'2026-12-04T00:00:00.000Z'};
 const level=`{"members":${JSON.stringify([a,b,c])},"origin":"manual","createdAt":"2026-12-05T00:00:00.000Z","replaced":{${JSON.stringify(a)}:`;
 const focusMerges=`{${JSON.stringify(a)}:${level.repeat(depth)}${JSON.stringify(valid)}${'}}'.repeat(depth)}}`;
 const api=await open(t,undefined,JSON.stringify({...base,focusMerges:'DEEP'}).replace('"DEEP"',focusMerges));
 const progress=await api('/progress');assert.equal(progress.status,200,JSON.stringify(progress.data));
 // Every replaced level holds the same three members as its cluster, so none is kept.
 const wide={members:[a,b,c],origin:'manual',createdAt:'2026-12-05T00:00:00.000Z'};
 assert.deepEqual(progress.data,JSON.parse(JSON.stringify(progressView({...base,focusMerges:{[a]:wide}}))));
 assert.equal((await api(`/snapshots/${snapshotId}/analysis`)).status,200);
});
