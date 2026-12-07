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
// focusMerges and each `replaced` are hand-editable JSON: a value that is not a plain
// object holds no entries, and an entry that is not an object with an array of members
// is dissolved (members that are not strings are ignored). Only own keys are read.
const isPlainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const storedEntries=merges=>isPlainObject(merges)?Object.keys(merges).map(key=>[key,merges[key]]):[];
const storedMembers=entry=>isPlainObject(entry)&&Array.isArray(entry.members)?entry.members.filter(id=>typeof id==='string'):null;
// A stored merge as it stands against live groups: members without evidence, or already
// claimed by an earlier entry, drop out; fewer than two live members dissolve it (null);
// and a canonical member with no evidence left re-keys it to the live member chosen by
// the creation rule.
function liveCluster(key,entry,groups,claimed) {
  const stored=storedMembers(entry);if(!stored)return null;
  const members=[...groups.keys()].filter(id=>stored.includes(id)&&!claimed.has(id));
  if(members.length<2)return null;
  return {key:members.includes(key)?key:canonicalMember(members,groups),members};
}
// Member id → its cluster, for every live stored merge.
export function focusClusters(merges,groups) {
  const clusters=new Map();
  for(const [key,{members}]of Object.entries(liveMerges(merges,groups))){
    const cluster={key,members};
    for(const id of members)clusters.set(id,cluster);
  }
  return clusters;
}
// Stored merges restated by liveCluster, the entries each one replaced included, so
// that no member belongs to two clusters at one level (the earlier entry wins). A
// replaced entry left with the same members as its cluster would make unmerge a no-op,
// so it is dropped.
function liveMerges(merges,groups) {
  const kept={},claimed=new Set();
  for(const [key,entry]of storedEntries(merges)){
    const cluster=liveCluster(key,entry,groups,claimed);if(!cluster)continue;
    for(const id of cluster.members)claimed.add(id);
    const {replaced:earlier,...rest}=entry;
    const replaced=Object.fromEntries(Object.entries(liveMerges(earlier,groups)).filter(([,old])=>old.members.length<cluster.members.length));
    kept[cluster.key]={...rest,members:cluster.members,...(Object.keys(replaced).length&&{replaced})};
  }
  return kept;
}
const save=(data,merges)=>{if(Object.keys(merges).length)data.focusMerges=merges;else delete data.focusMerges;};
// Prunes focusMerges after records change (see cleanDerivedState), malformed parts
// included; absent means none.
export function pruneFocusMerges(data,groups=focusGroups(data)) {
  if(Object.hasOwn(data,'focusMerges'))save(data,liveMerges(data.focusMerges,groups));
}
// Manual merge and unmerge (no model call). No record, Focus Point text or progress
// decision changes: only focusMerges.
// - merge {ids:[a,b]}: each id is a live Focus Point group, merged or not. Merging into
//   an existing cluster, or two clusters, makes one cluster of all their members whose
//   canonical member is chosen again by the creation rule; the entries it replaces are
//   kept under `replaced`.
// - unmerge {clusterId}: the id of a merged item (its canonical member). The cluster
//   goes and the entries it replaced come back, so merge then unmerge restores the
//   previous state exactly; a cluster made from two unmerged groups leaves both unmerged.
export function decideFocusMerge(data,input,now) {
  requireValue(['merge','unmerge'].includes(input.action),'Choose merge or unmerge');
  const groups=focusGroups(data),merges=liveMerges(data.focusMerges,groups);
  if(input.action==='unmerge'){
    requireValue(typeof input.clusterId==='string','Choose a merged Focus Point to unmerge');
    requireValue(Object.hasOwn(merges,input.clusterId),'Merged Focus Point not found',404);
    const {[input.clusterId]:entry,...rest}=merges;
    save(data,{...rest,...entry.replaced});
    return {unmerged:input.clusterId};
  }
  const ids=input.ids;
  requireValue(Array.isArray(ids)&&ids.length===2&&ids.every(id=>typeof id==='string'),'Choose two Focus Points to merge');
  requireValue(ids[0]!==ids[1],'Choose two different Focus Points');
  requireValue(ids.every(id=>groups.has(id)),'Focus Point not found',404);
  const clusters=focusClusters(merges,groups);
  const [left,right]=ids.map(id=>clusters.get(id));
  requireValue(!left||left!==right,'These Focus Points are already merged',409);
  const members=[...groups.keys()].filter(id=>ids.includes(id)||left?.members.includes(id)||right?.members.includes(id));
  const replaced={};
  for(const cluster of [left,right])if(cluster){replaced[cluster.key]=merges[cluster.key];delete merges[cluster.key];}
  const key=canonicalMember(members,groups);
  save(data,{...merges,[key]:{members,origin:'manual',createdAt:now,...(Object.keys(replaced).length&&{replaced})}});
  return {merged:key};
}
