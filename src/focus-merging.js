import {createHash, randomUUID} from 'node:crypto';
import {requireValue, categories} from './domain.js';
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
// The canonical member of a cluster keys it, and the cluster's status decision is the one
// stored under that key (progressDecisions). Ordering rule: most evidence, ties to the
// earlier first completion, then to the earlier group. A merged card keeps its status, so
// a merge moves the key only where it must (see merge): a cluster made from unmerged
// Focus Points takes the first of all its members by this rule; a cluster extended by
// unmerged Focus Points keeps its key whatever their evidence; and two or more clusters
// joined take the first of their canonical members only, so the result keeps a decision
// made on one of those cards. On read the key changes only when the stored key is no
// longer a live member of its cluster, e.g. it has no evidence left: the first live member
// by this rule takes it (see liveCluster), and the old key's decision follows it (see
// followedDecisions).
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
// and a canonical member with no evidence left re-keys it to the first live member by the
// ordering rule (see canonicalMember).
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
// so it is dropped. Each kept level is smaller than the one above it, so real history is
// shallow; `replaced` nested more than MAX_REPLACED_DEPTH levels down is malformed and
// read as absent, so a hand-edited chain cannot exhaust the stack. `rekeys` lists, per
// kept entry, every re-key {from, to, depth} in it and in the history it keeps.
const MAX_REPLACED_DEPTH=50;
function restate(merges,groups,depth=0) {
  const kept={},rekeys={},claimed=new Set();
  for(const [key,entry]of storedEntries(merges)){
    const cluster=liveCluster(key,entry,groups,claimed);if(!cluster)continue;
    for(const id of cluster.members)claimed.add(id);
    const {replaced:earlier,...rest}=entry;
    const below=depth<MAX_REPLACED_DEPTH?restate(earlier,groups,depth+1):{kept:{},rekeys:{}};
    const older=Object.keys(below.kept).filter(old=>below.kept[old].members.length<cluster.members.length);
    const replaced=Object.fromEntries(older.map(old=>[old,below.kept[old]]));
    kept[cluster.key]={...rest,members:cluster.members,...(older.length&&{replaced})};
    rekeys[cluster.key]=[...(cluster.key!==key?[{from:key,to:cluster.key,depth}]:[]),...older.flatMap(old=>below.rekeys[old])];
  }
  return {kept,rekeys};
}
const liveMerges=(merges,groups)=>restate(merges,groups).kept;
// A decision follows its card when the card is re-keyed on read (see liveCluster): the
// stored decision of an old key K becomes that of the new key N, only when K is no longer
// a Focus Point group (it has no evidence of its own) and N has no stored decision of its
// own; an existing decision is never replaced and none is invented. Where one K was
// re-keyed at several history levels, the outermost (the card shown) takes its decision.
// Returns {[N]: decision}, read without changing anything.
function followedKeys(data,groups) {
  const decisions=isPlainObject(data.progressDecisions)?data.progressDecisions:{};
  const moves=Object.values(restate(data.focusMerges,groups).rekeys).flat().sort((x,y)=>x.depth-y.depth);
  const follows={},taken=new Set();
  for(const {from,to}of moves){
    if(groups.has(from)||taken.has(from)||Object.hasOwn(follows,to)||Object.hasOwn(decisions,to)||!Object.hasOwn(decisions,from)||!isPlainObject(decisions[from]))continue;
    follows[to]=from;taken.add(from);
  }
  return follows;
}
export function followedDecisions(data,groups=focusGroups(data)) {
  return Object.fromEntries(Object.entries(followedKeys(data,groups)).map(([to,from])=>[to,data.progressDecisions[from]]));
}
// The decision an item keyed `id` shows: the one that follows it, else its own.
export const decisionOf=(data,id,followed)=>Object.hasOwn(followed,id)?followed[id]:data.progressDecisions?.[id];
// Stores what followedDecisions reads: each followed decision moves from K to N. Run in
// every transaction that restates focusMerges (a prune, a merge decision) or writes a
// decision, before it does, so the page and the stored state agree.
export function followDecisions(data,groups=focusGroups(data)) {
  for(const [to,from]of Object.entries(followedKeys(data,groups))){data.progressDecisions[to]=data.progressDecisions[from];delete data.progressDecisions[from];}
}
const save=(data,merges)=>{if(Object.keys(merges).length)data.focusMerges=merges;else delete data.focusMerges;};
// Prunes focusMerges after records change (see cleanDerivedState), malformed parts
// included; absent means none.
export function pruneFocusMerges(data,groups=focusGroups(data)) {
  if(Object.hasOwn(data,'focusMerges'))save(data,liveMerges(data.focusMerges,groups));
}
// Merge decisions (no model call). No record or Focus Point text changes, and no
// progress decision except that a decision following a re-keyed card is stored under its
// new key first (see followDecisions): only focusMerges and focusMergeProposal.
// - merge {ids:[a,b]}: each id is a live Focus Point group, merged or not. Merging into
//   an existing cluster, or two clusters, makes one cluster of all their members, keyed
//   as canonicalMember describes (an extended cluster keeps its key; joined clusters take
//   one of their keys), so the merged card keeps a status the learner chose; the entries
//   it replaces are kept under `replaced`.
// - unmerge {clusterId}: the id of a merged item (its canonical member). The cluster
//   goes and the entries it replaced come back, so merge then unmerge restores the
//   previous state exactly; a cluster made from two unmerged groups leaves both unmerged.
// - accept {suggestionId}: merges the suggestion's pair as merge does, with origin
//   suggested-model or suggested-fallback after the proposal's source, and removes the
//   suggestion from the proposal.
// - dismiss {suggestionId}: removes the suggestion and merges nothing. Dismissed pairs
//   are not remembered.
// A suggestion that is not in the current proposal, or whose Focus Points no longer
// exist or are already together, is refused with 409 and nothing is written. An accept
// of a suggestion naming a resolved item (see resolvedItem) merges nothing and removes
// the suggestion, and returns {refused} for the caller to answer 409 after storing it.
export function decideFocusMerge(data,input,now) {
  requireValue(['merge','unmerge','accept','dismiss'].includes(input.action),'Choose merge, unmerge, accept or dismiss');
  const groups=focusGroups(data);followDecisions(data,groups);
  const merges=liveMerges(data.focusMerges,groups);
  if(input.action==='unmerge'){
    requireValue(typeof input.clusterId==='string','Choose a merged Focus Point to unmerge');
    requireValue(Object.hasOwn(merges,input.clusterId),'Merged Focus Point not found',404);
    const {[input.clusterId]:entry,...rest}=merges;
    save(data,{...rest,...entry.replaced});
    return {unmerged:input.clusterId};
  }
  if(input.action==='merge'){
    const ids=input.ids;
    requireValue(Array.isArray(ids)&&ids.length===2&&ids.every(id=>typeof id==='string'),'Choose two Focus Points to merge');
    requireValue(ids[0]!==ids[1],'Choose two different Focus Points');
    requireValue(ids.every(id=>groups.has(id)),'Focus Point not found',404);
    const result=merge(data,ids,merges,groups,now,'manual');
    pruneFocusMergeProposal(data,groups);
    return result;
  }
  requireValue(typeof input.suggestionId==='string'&&SUGGESTION_ID.test(input.suggestionId),'Choose a merge suggestion');
  const proposal=storedProposal(data.focusMergeProposal),suggestion=proposal?.suggestions.find(s=>s.suggestionId===input.suggestionId);
  requireValue(suggestion,'This merge suggestion is no longer available; ask for suggestions again',409);
  requireValue(suggestion.ids.every(id=>groups.has(id)),'A Focus Point in this suggestion no longer exists',409);
  const clusters=focusClusters(merges,groups);
  requireValue(!clusters.has(suggestion.ids[0])||clusters.get(suggestion.ids[0])!==clusters.get(suggestion.ids[1]),'These Focus Points are already merged',409);
  const refused=input.action==='accept'&&suggestion.ids.some(id=>resolvedItem(data,id,clusters,{}));
  const result=refused?{refused:'A Focus Point in this suggestion is resolved, so the suggestion was removed'}:input.action==='accept'?merge(data,suggestion.ids,merges,groups,now,proposal.source==='model'?'suggested-model':'suggested-fallback'):{dismissed:suggestion.suggestionId};
  data.focusMergeProposal={...proposal,suggestions:proposal.suggestions.filter(s=>s!==suggestion)};
  if(result.merged)pruneFocusMergeProposal(data,groups);
  return result;
}
function merge(data,ids,merges,groups,now,origin) {
  const clusters=focusClusters(merges,groups);
  const [left,right]=ids.map(id=>clusters.get(id));
  requireValue(!left||left!==right,'These Focus Points are already merged',409);
  const members=[...groups.keys()].filter(id=>ids.includes(id)||left?.members.includes(id)||right?.members.includes(id));
  const joined=[left,right].filter(Boolean),replaced={};
  for(const cluster of joined){replaced[cluster.key]=merges[cluster.key];delete merges[cluster.key];}
  // The key comes from the existing clusters if there are any (see canonicalMember).
  const key=canonicalMember(joined.length?joined.map(cluster=>cluster.key):members,groups);
  save(data,{...merges,[key]:{members,origin,createdAt:now,...(Object.keys(replaced).length&&{replaced})}});
  return {merged:key};
}
// What a merge suggestion may see: one item per live Focus Point item (a cluster once,
// under its canonical id and text) as exactly {id,text,categories}, never a transcript,
// answer or record id. Items whose stored decision is resolved are left out. At most
// MAX_CANDIDATES: those whose latest evidence was completed most recently, listed in
// stored order. Categories are those of the item's evidence, in the fixed category order.
export const MAX_CANDIDATES=40,MAX_SUGGESTIONS=10;
// Whether the item holding Focus Point group `id` (its cluster, keyed by the canonical
// member, or the group alone) has a decision whose status is resolved (see decisionOf).
const resolvedItem=(data,id,clusters,followed)=>decisionOf(data,clusters.get(id)?.key??id,followed)?.status==='resolved';
export function focusCandidates(data) {
  const groups=focusGroups(data),clusters=focusClusters(data.focusMerges,groups),followed=followedDecisions(data,groups),items=[];
  for(const group of groups.values()){
    const cluster=clusters.get(group.id);
    if(cluster&&cluster.key!==group.id)continue;
    if(resolvedItem(data,group.id,clusters,followed))continue;
    const evidence=(cluster?cluster.members:[group.id]).flatMap(id=>groups.get(id).evidence);
    items.push({item:{id:group.id,text:group.focusPoint,categories:categories.filter(category=>evidence.some(e=>e.category===category))},latest:Math.max(...evidence.map(e=>Date.parse(e.completedAt)||0))});
  }
  const kept=new Set(items.map((entry,index)=>({...entry,index})).sort((a,b)=>b.latest-a.latest||b.index-a.index).slice(0,MAX_CANDIDATES).map(entry=>entry.item));
  return items.filter(entry=>kept.has(entry.item)).map(entry=>entry.item);
}
// Character-bigram Jaccard similarity of two Focus Point texts normalised as grouping
// normalises them, with spaces removed. A text under two characters has no bigrams and
// scores 0.
const bigrams=text=>{const chars=[...normalize(text).replace(/ /g,'')];return new Set(chars.slice(1).map((char,i)=>chars[i]+char));};
export function focusSimilarity(a,b) {
  const left=bigrams(a),right=bigrams(b);if(!left.size||!right.size)return 0;
  const shared=[...left].filter(pair=>right.has(pair)).length;
  return shared/(left.size+right.size-shared);
}
// The demonstration rule (no model call): pairs of candidates sharing a category whose
// similarity is at least 0.5, most similar first, ties in stored order, at most ten.
export function fallbackFocusMerges(candidates) {
  const pairs=[];
  for(let i=0;i<candidates.length;i++)for(let j=i+1;j<candidates.length;j++){
    const [a,b]=[candidates[i],candidates[j]];
    if(!a.categories.some(category=>b.categories.includes(category)))continue;
    const similarity=focusSimilarity(a.text,b.text);
    if(similarity>=0.5)pairs.push({ids:[a.id,b.id],similarity});
  }
  return pairs.map((pair,index)=>({pair,index})).sort((x,y)=>y.pair.similarity-x.pair.similarity||x.index-y.index).slice(0,MAX_SUGGESTIONS).map(({pair})=>pair);
}
// The reason names the rule, never a figure: no score or percentage is shown.
export const fallbackSuggestions=candidates=>fallbackFocusMerges(candidates).map(({ids})=>({ids,reason:'Same question category and largely the same wording (a demonstration rule, not a judgement of meaning).',reasonZh:'同一題型類別，且用字高度重疊（示範規則，並非語意判斷）。'}));
// A model's merge suggestions against the candidates it was sent: exactly
// {suggestions: [{ids: [a, b], reason, reasonZh}]}, at most ten; a and b are two
// different candidate ids not already in one cluster, no pair is repeated in either
// order, reason has Latin and reasonZh Han characters. A rejection names the field and
// the check only, never a Focus Point text.
const hasLatin=value=>typeof value==='string'&&value.trim().length>0&&/\p{Script=Latin}/u.test(value);
const hasHan=value=>typeof value==='string'&&value.trim().length>0&&/\p{Script=Han}/u.test(value);
const exactly=(value,names)=>isPlainObject(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
export function validateFocusMerges(value,candidates,data) {
  const invalid=(at,check)=>requireValue(false,`Invalid provider output: ${at} ${check}`,502);
  if(!exactly(value,['suggestions'])||!Array.isArray(value.suggestions))invalid('suggestions','missing or extra fields');
  if(value.suggestions.length>MAX_SUGGESTIONS)invalid('suggestions','too many');
  const known=new Set(candidates.map(c=>c.id)),clusters=focusClusters(data.focusMerges,focusGroups(data)),seen=new Set();
  value.suggestions.forEach((s,i)=>{
    const at=`suggestions[${i}]`;
    if(!exactly(s,['ids','reason','reasonZh'])||!Array.isArray(s.ids)||s.ids.length!==2||!s.ids.every(id=>typeof id==='string'))invalid(at,'missing or extra fields');
    const [a,b]=s.ids;
    if(a===b)invalid(`${at}.ids`,'names one Focus Point twice');
    if(clusters.has(a)&&clusters.get(a)===clusters.get(b))invalid(`${at}.ids`,'already merged');
    if(!known.has(a)||!known.has(b))invalid(`${at}.ids`,'unknown id');
    const pair=[a,b].sort().join(' ');if(seen.has(pair))invalid(`${at}.ids`,'repeated pair');seen.add(pair);
    if(!hasLatin(s.reason))invalid(`${at}.reason`,'has no Latin characters');
    if(s.reason.length>500)invalid(`${at}.reason`,'too long');
    if(!hasHan(s.reasonZh))invalid(`${at}.reasonZh`,'has no Han characters');
    if(s.reasonZh.length>500)invalid(`${at}.reasonZh`,'too long');
  });
  return value.suggestions.map(({ids,reason,reasonZh})=>({ids:[...ids],reason,reasonZh}));
}
// focusMergeProposal = {id, source: 'model'|'fallback', createdAt, suggestions:
// [{suggestionId, ids: [a, b], reason, reasonZh}]}: the latest suggestion run, replaced
// by the next one. It merges nothing; accept and dismiss each remove one suggestion.
const SUGGESTION_ID=/^[A-Za-z0-9_-]{8,100}$/;
export function focusMergeProposal(source,suggestions,now) {
  return {id:randomUUID(),source,createdAt:now,suggestions:suggestions.map(({ids,reason,reasonZh})=>({suggestionId:randomUUID(),ids:[...ids],reason,reasonZh}))};
}
// The stored proposal is hand-editable JSON: anything but an object with a string id, a
// known source and a string createdAt is no proposal (null), and only well-formed
// suggestions are kept (two different string ids, string reasons, a usable id).
const storedSuggestion=s=>isPlainObject(s)&&typeof s.suggestionId==='string'&&SUGGESTION_ID.test(s.suggestionId)&&Array.isArray(s.ids)&&s.ids.length===2&&s.ids.every(id=>typeof id==='string')&&s.ids[0]!==s.ids[1]&&typeof s.reason==='string'&&typeof s.reasonZh==='string';
export function storedProposal(value) {
  if(!isPlainObject(value)||typeof value.id!=='string'||!['model','fallback'].includes(value.source)||typeof value.createdAt!=='string')return null;
  const suggestions=(Array.isArray(value.suggestions)?value.suggestions:[]).filter(storedSuggestion).map(({suggestionId,ids,reason,reasonZh})=>({suggestionId,ids:[...ids],reason,reasonZh}));
  return {id:value.id,source:value.source,createdAt:value.createdAt,suggestions};
}
// Prunes focusMergeProposal so that it never holds a suggestion that can do nothing:
// suggestions naming a Focus Point group that no longer exists, or whose two groups are
// now in one cluster, go, and malformed parts with them. Run after records change (see
// cleanDerivedState), after a merge or an accept, and on a new proposal before it is
// stored.
export function pruneFocusMergeProposal(data,groups=focusGroups(data)) {
  if(!Object.hasOwn(data,'focusMergeProposal'))return;
  const proposal=storedProposal(data.focusMergeProposal);
  if(!proposal){delete data.focusMergeProposal;return;}
  const clusters=focusClusters(data.focusMerges,groups);
  const together=([a,b])=>clusters.has(a)&&clusters.get(a)===clusters.get(b);
  data.focusMergeProposal={...proposal,suggestions:proposal.suggestions.filter(s=>s.ids.every(id=>groups.has(id))&&!together(s.ids))};
}
