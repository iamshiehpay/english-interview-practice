import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../src/server.js';
import {DemonstrationRatingModel} from '../src/demonstration-rating.js';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const work=await mkdtemp(join(tmpdir(),'coach-demo-seed-'));
const {server}=await createApplication({directory:work,languageModel:new DemonstrationRatingModel()});

async function api(path,data,method=data===undefined?'GET':'POST') {
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{
    method,
    headers:{'Content-Type':'application/json'},
    body:data===undefined?undefined:JSON.stringify(data)
  });
  const result=await response.json();
  assert.equal(response.status,200,`${method} ${path}: ${result.error || response.status}`);
  return result;
}

try {
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const snapshot=await api('/snapshots',{text:`Synthetic Backend Engineer Demo\n\nResponsibilities\n- Build reliable Node.js APIs for a fictional interview practice product.\n- Explain engineering trade-offs and validate changes with automated tests.\n- Collaborate with product and design partners.\n\nRequirements\n- Experience with JavaScript, HTTP APIs, testing, and cloud deployment.\n- Clear written and spoken communication.`,useResume:false,difficulty:'standard'});
  await api(`/snapshots/${snapshot.id}/title`,{title:'Synthetic Backend Engineer'});
  const analysis=await api(`/snapshots/${snapshot.id}/analysis`,{});
  const question=analysis.questions.find(item=>item.source!=='common');
  const record=await api('/records',{snapshotId:snapshot.id,questionId:question.id});
  await api(`/records/${record.id}/attempts`,{transcript:'I would begin by defining the reliability target, add an integration test for the riskiest request path, and deploy a small revision. I would compare errors and latency before expanding traffic.'});
  await api(`/records/${record.id}/feedback`,{});
  await api(`/records/${record.id}/complete`,{focusPoint:'補上一個具體的驗證結果與數字'});
  // Five role-fit answers of growing length, so the demonstration rating model gives the
  // skill model movement and a trend. Bands: under 15 words 2, 15 to 39 words 3, 40 or more 4.
  // The second and third Focus Points are paraphrases, stored exactly as written, close
  // enough in wording (similarity 0.6) for the demonstration merge rule to suggest them.
  const roleFit=analysis.questions.filter(item=>item.source!=='common'&&item.category==='role-fit');
  const demonstrations=[
    {level:2,focusPoint:'把回答延伸成完整的情境、行動與結果',transcript:'I like this role because I enjoy building useful things.'},
    {level:3,focusPoint:'先說結論，再補充理由',transcript:'This role interests me because reliable APIs matter to the people who use them, and I want to learn how a small team tests every change.'},
    {level:3,focusPoint:'先講結論，再補充理由',transcript:'I am drawn to this role because it joins backend work with clear communication. In my practice projects I enjoyed explaining trade-offs to classmates, and here I would aim to learn safer release habits.'},
    {level:4,focusPoint:'說明這個職位如何連結我的職涯方向',transcript:'This role fits the direction I want to grow in. I have built small practice services and written tests for them, but I have not yet worked on a shared product with real traffic. Here I would aim to learn how the team decides what to measure, how it reviews changes, and how it rolls back safely when something fails.'},
    {level:4,focusPoint:'提到一個我想向團隊請教的問題',transcript:'My main reason is that this role asks for both reliable engineering and clear explanation, which are the two skills I most want to build. In a fictional practice project I designed a small HTTP service, added integration tests for the riskiest path, and wrote a short note explaining the trade-off between speed and safety. In this team I would want to learn how releases are planned, how incidents are reviewed without blame, and how product partners are kept informed. Before deciding, I would ask how new engineers receive feedback during their first months.'}
  ];
  const wordCount=text=>text.trim().split(/\s+/).filter(Boolean).length;
  const added=[];
  // The first, weak answer is the seed's one due redo, so it sits alone on its own question
  // (roleFit[1]); the others share roleFit[0] with the original record. A newer record on
  // the same question would supersede it and the demo would list no due redo.
  for(const [index,item] of demonstrations.entries()){
    const opened=await api('/records',{snapshotId:snapshot.id,questionId:roleFit[index===0?1:0].id});
    await api(`/records/${opened.id}/attempts`,{transcript:item.transcript});
    const rated=await api(`/records/${opened.id}/feedback`,{});
    assert.equal(rated.attempts[0].feedback.ratings.relevance.level,item.level,`demonstration answer ${index+1} has ${wordCount(item.transcript)} words`);
    await api(`/records/${opened.id}/complete`,{focusPoint:item.focusPoint});
    added.push(opened.id);
  }
  assert.ok(added.every((id,index)=>index===0||wordCount(demonstrations[index].transcript)>wordCount(demonstrations[index-1].transcript)),'demonstration answers must grow longer');
  const workspace=await api('/workspace');
  // The API stamps "now". Move the shortest, weak answer back so it was completed exactly
  // eight days before the newest completedAt of the other records (W), the whole record
  // together, so its attempt is never submitted after the record was completed. It is then
  // a due redo on the day the seed is written; each demo visitor's copy is re-dated at
  // session start, so it stays due there (demo/seed/README.md).
  const weak=workspace.records[added[0]];
  const newest=Math.max(...Object.values(workspace.records).filter(record=>record!==weak).map(record=>Date.parse(record.completedAt)));
  const shift=newest-8*24*60*60*1000-Date.parse(weak.completedAt);
  const back=value=>new Date(Date.parse(value)+shift).toISOString();
  for(const key of ['createdAt','updatedAt','completedAt'])if(weak[key])weak[key]=back(weak[key]);
  for(const attempt of weak.attempts)attempt.submittedAt=back(attempt.submittedAt);
  assert.equal(Object.values(workspace.records).filter(record=>record.question.id===weak.question.id).length,1,'no other record may share the weak answer\'s question');
  assert.equal(weak.completedAt,new Date(newest-8*24*60*60*1000).toISOString(),'the weak answer must be completed exactly eight days before the newest completedAt');
  const output=join(root,'demo','seed','workspace.json');
  await mkdir(dirname(output),{recursive:true});
  await writeFile(output,`${JSON.stringify(workspace,null,2)}\n`,{mode:0o600});
  console.log(`Wrote synthetic public-demo seed to ${output}`);
} finally {
  await new Promise(resolve=>server.close(resolve));
  await rm(work,{recursive:true,force:true});
}
