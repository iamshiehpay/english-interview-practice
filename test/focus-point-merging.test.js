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
