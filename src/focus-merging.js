import {createHash} from 'node:crypto';
import {requireValue} from './domain.js';
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]+/gu,' ').replace(/\s+/g,' ').trim();
// Focus Point groups: completed records whose Focus Points share one normalised text,
// keyed by the SHA-256 of that text, in the order their first record appears.
export function focusGroups(data) {
  const groups=new Map();
  for(const r of Object.values(data.records)){
    if(r.status!=='completed'||!r.focusPoint)continue;
    const key=normalize(r.focusPoint);if(!key)continue;
    const id=createHash('sha256').update(key).digest('hex');
    if(!groups.has(id))groups.set(id,{id,focusPoint:r.focusPoint,evidence:[]});
    groups.get(id).evidence.push({recordId:r.id,snapshotId:r.snapshotId,questionId:r.question.id,questionText:r.question.text,completedAt:r.completedAt,category:r.question.category,capabilityIds:r.question.capabilityIds,focusPoint:r.focusPoint,priorityImprovement:r.attempts.at(-1).feedback.priorityImprovement.text,quote:r.attempts.at(-1).feedback.priorityImprovement.quote});
  }
  return groups;
}
// The canonical member of a cluster: most evidence, ties to the earlier first
// completion, then to the earlier group. Chosen when a cluster is created and again
// only when the canonical member has no evidence left (see liveCluster).
function canonicalMember(ids,groups) {
  const order=[...groups.keys()];
  const firstAt=id=>Math.min(...groups.get(id).evidence.map(e=>Date.parse(e.completedAt)||Infinity));
  return [...ids].sort((a,b)=>groups.get(b).evidence.length-groups.get(a).evidence.length||firstAt(a)-firstAt(b)||order.indexOf(a)-order.indexOf(b))[0];
}
// A stored merge as it stands against live groups: members without evidence drop out,
// fewer than two live members dissolve it (null), and a canonical member with no
// evidence left re-keys it to the live member chosen by the creation rule.
function liveCluster(key,entry,groups) {
  const members=[...groups.keys()].filter(id=>entry.members.includes(id));
  if(members.length<2)return null;
  return {key:members.includes(key)?key:canonicalMember(members,groups),stored:key,members};
}
// Member id → its cluster, for every live stored merge.
export function focusClusters(data,groups) {
  const clusters=new Map();
  for(const [key,entry]of Object.entries(data.focusMerges||{})){
    const cluster=liveCluster(key,entry,groups);
    if(cluster)for(const id of cluster.members)if(!clusters.has(id))clusters.set(id,cluster);
  }
  return clusters;
}
// Manual merge (no model call). Each id is a live Focus Point group, merged or not.
// Merging into an existing cluster, or two clusters, makes one cluster of all their
// members whose canonical member is chosen again by the creation rule; the entries it
// replaces are kept under `replaced` so an unmerge restores them exactly. No record,
// Focus Point text or progress decision changes.
export function decideFocusMerge(data,input,now) {
  requireValue(input.action==='merge','Choose merge or unmerge');
  const groups=focusGroups(data);
  const ids=input.ids;
  requireValue(Array.isArray(ids)&&ids.length===2&&ids.every(id=>typeof id==='string'),'Choose two Focus Points to merge');
  requireValue(ids[0]!==ids[1],'Choose two different Focus Points');
  requireValue(ids.every(id=>groups.has(id)),'Focus Point not found',404);
  const clusters=focusClusters(data,groups);
  const [left,right]=ids.map(id=>clusters.get(id));
  requireValue(!left||left!==right,'These Focus Points are already merged',409);
  const members=[...groups.keys()].filter(id=>ids.includes(id)||left?.members.includes(id)||right?.members.includes(id));
  const replaced={};
  for(const cluster of [left,right])if(cluster){replaced[cluster.stored]=data.focusMerges[cluster.stored];delete data.focusMerges[cluster.stored];}
  const key=canonicalMember(members,groups);
  data.focusMerges??={};
  data.focusMerges[key]={members,origin:'manual',createdAt:now,...(Object.keys(replaced).length&&{replaced})};
  return {merged:key};
}
