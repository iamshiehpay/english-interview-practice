import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {harness,setup} from './helpers.js';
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
