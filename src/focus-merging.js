import {createHash} from 'node:crypto';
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
