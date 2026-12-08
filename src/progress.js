import {requireValue} from './domain.js';
import {focusGroups, focusClusters, pruneFocusMerges, pruneFocusMergeProposal, followedDecisions, followDecisions, decisionOf} from './focus-merging.js';
import {unlinkRedo} from './spaced-redo.js';
// One item per Focus Point group, except that the members of a merge (focusMerges)
// form one item keyed by their canonical member, holding their evidence in record
// order and listing them as `members`. Only the canonical member's decision applies;
// the others' decisions stay stored for an unmerge. Unmerged items have no `members`.
// A cluster re-keyed because its stored key lost all evidence shows the old key's
// decision until a write stores it under the new key (see followedDecisions).
export function progressView(data) {
  const groups=focusGroups(data),clusters=focusClusters(data.focusMerges,groups),followed=followedDecisions(data,groups);
  const items=new Map(),order=new Map(Object.keys(data.records).map((id,index)=>[id,index]));
  for(const group of groups.values()){
    const cluster=clusters.get(group.id);
    if(!cluster){items.set(group.id,group);continue;}
    if(items.has(cluster.key))continue;
    const evidence=cluster.members.flatMap(id=>groups.get(id).evidence).sort((a,b)=>order.get(a.recordId)-order.get(b.recordId));
    items.set(cluster.key,{id:cluster.key,focusPoint:groups.get(cluster.key).focusPoint,evidence,members:cluster.members.map(id=>({id,focusPoint:groups.get(id).focusPoint}))});
  }
  return [...items.values()].map(({members,...group})=>{
    const decision=decisionOf(data,group.id,followed);
    const recurring=!decision?.rejected && (decision?.confirmed===true || group.evidence.length>=2);
    return {...group,recurring,confirmed:decision?.confirmed===true,rejected:decision?.rejected===true,status:recurring?(decision?.status||'active'):null,history:decision?.history||[],...(members&&{members})};
  });
}
export function cleanDerivedState(data) {
  // Every live group keeps its decision, merged or not, so an unmerge can restore it; a
  // decision following a re-keyed cluster moves to its new key before the prune.
  const groups=focusGroups(data),valid=new Set(groups.keys());
  followDecisions(data,groups);
  for(const id of Object.keys(data.progressDecisions||{}))if(!valid.has(id))delete data.progressDecisions[id];
  pruneFocusMerges(data,groups);
  pruneFocusMergeProposal(data,groups);
}
export function decideProgress(data,id,input) {
  followDecisions(data);
  const pattern=progressView(data).find(p=>p.id===id);requireValue(pattern,'Focus Point not found',404);
  requireValue(['confirm','reject','status'].includes(input.action),'Choose confirm, reject or status');
  data.progressDecisions??={};const decision=data.progressDecisions[id]??{confirmed:false,rejected:false,status:'active',history:[]};
  if(input.action==='confirm'){decision.confirmed=true;decision.rejected=false;}
  if(input.action==='reject'){decision.confirmed=false;decision.rejected=true;}
  if(input.action==='status'){requireValue(pattern.recurring,'Confirm a one-off Focus Point before changing recurring status',409);requireValue(['active','improving','resolved'].includes(input.status),'Invalid progress status');decision.status=input.status;}
  decision.history.push({action:input.action,status:decision.status,at:new Date().toISOString()});data.progressDecisions[id]=decision;
  return progressView(data).find(p=>p.id===id);
}
export function removeRecord(data,id) {
  requireValue(data.records[id],'Practice Record not found',404);delete data.records[id];
  // Deleting a practice deletes its Answer Recordings with it (ADR 0019).
  for(const entry of Object.values(data.recordings||{}))if(entry.recordId===id)delete data.recordings[entry.id];
  for(const [claimId,claim]of Object.entries(data.evidenceClaims||{}))if(claim.recordId===id)delete data.evidenceClaims[claimId];
  // A deleted original forgets its redo start; a deleted redo keeps it (see unlinkRedo).
  unlinkRedo(data,id);
  cleanDerivedState(data);return {deleted:id};
}
// The question to recommend for a Job Snapshot's question set, or null: the generated
// question linked (same capability in this job, or same category) to the most unresolved,
// unrejected progress items, a cluster counting once; ties go to the least practised.
export function focusCandidate(view,data,snapshotId) {
  const followed=followedDecisions(data);
  const active=progressView(data).filter(p=>!p.rejected && decisionOf(data,p.id,followed)?.status!=='resolved');
  if(!active.length)return null;
  const score=q=>active.filter(p=>p.evidence.some(e=>(e.snapshotId===snapshotId&&e.capabilityIds.some(id=>q.capabilityIds.includes(id)))||e.category===q.category)).length;
  const sorted=view.questions.filter(question => question.source !== 'common').sort((a,b)=>score(b)-score(a)||view.history[a.id].length-view.history[b.id].length);
  return score(sorted[0])>0?{questionId:sorted[0].id,score:score(sorted[0])}:null;
}
