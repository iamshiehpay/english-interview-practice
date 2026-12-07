import {test} from 'node:test';
import assert from 'node:assert/strict';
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
