import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createApplication} from '../src/server.js';
import {FakeLanguageModel} from '../src/providers.js';
const exec=promisify(execFile),directory=await mkdtemp(join(tmpdir(),'coach-browser-')),session=`coach-v3-${process.pid}`;
const browser=(...args)=>exec('agent-browser',['--session',session,...args],{timeout:60000,maxBuffer:2000000});
let server,lowConfidenceServer,lowConfidenceDirectory;
const helpers=`
const el=s=>document.querySelector(s), btn=t=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===t);
const wait=async(p,label)=>{for(let i=0;i<300;i++){if(p())return;await new Promise(r=>setTimeout(r,25));}throw Error(label+' / '+el('#error')?.textContent);};
const click=n=>{if(typeof n==='string')n=el(n);if(!n)throw Error('Missing button');n.click();};
const fill=(s,v)=>{const n=el(s);if(!n)throw Error('Missing '+s);n.value=v;n.dispatchEvent(new InputEvent('input',{bubbles:true}));};
const ws=()=>fetch('/api/workspace').then(r=>r.json());
// Synthetic microphone: no hardware, no recognition. Proves the recording workflow only.
const fakeMicrophone=()=>{
  window.__recorders=[];
  Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})}});
  window.MediaRecorder=class{
    static isTypeSupported(type){return type==='audio/webm';}
    constructor(stream,options){this.stream=stream;this.mimeType=options?.mimeType||'audio/webm';this.state='inactive';window.__recorders.push(this);}
    start(){this.state='recording';}
    stop(){this.state='inactive';this.ondataavailable?.({data:new Blob([new Uint8Array(2048)],{type:this.mimeType})});this.onstop?.();}
  };
};
`;
const run=code=>browser('eval',`(async()=>{${helpers}${code}})()`);
// Every server is closed through this: an open page polls /api/operations every 800 ms
// over a kept-alive connection, and close() alone waits for that socket. Before a fixture
// server is closed while the browser is still open, the page leaves it (about:blank) so
// the polling stops at its source.
const closeServer=app=>new Promise(r=>{app.close(r);app.closeAllConnections();});
const leavePage=()=>browser('open','about:blank').catch(()=>{});
// Full-page screenshots: the shell is sticky (rail, topbar) and the feedback pane scrolls
// inside itself, so a full-page capture would clip the feedback list and float the bars.
// For the capture only, a temporary style lays the shell and panes out statically; it is
// removed right after, so no assertion ever runs against it. It is a constructed
// stylesheet because the page's CSP (style-src 'self') blocks an injected <style>.
const staticShell='@media (min-width:1024px){.rail{position:static!important;height:auto!important}}.topbar,.wb-tabs,.fb-scroll,.fb-foot,.home-preview,.summary-overall{position:static!important}.fb-scroll{max-height:none!important;overflow:visible!important}body.workbench-mode .app-main{padding-bottom:0!important}';
const shot=async name=>{
  await run(`const sheet=new CSSStyleSheet();sheet.replaceSync(${JSON.stringify(staticShell)});window.__screenshotSheet=sheet;document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));`);
  try{await browser('screenshot',resolve(`docs/verification/learner-flow/${name}.png`),'--full');}
  finally{await run(`document.adoptedStyleSheets=document.adoptedStyleSheets.filter(s=>s!==window.__screenshotSheet);`);}
};
try {
 ({server}=await createApplication({directory}));await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`;
 await browser('set','viewport','1440','900');await browser('open',url);
 await mkdir('docs/verification/learner-flow',{recursive:true});
 await run(`await wait(()=>!el('#capture').disabled,'ready');if(el('#home-view .flow')?.children.length!==4||!el('#home-preview[inert] .transcript.annotated mark.mk')||!el('#home-preview .ratings .rating .bar')||!/範例/.test(el('.home-preview .preview-head')?.textContent))throw Error('Home hero flow or labelled static feedback preview missing');el('nav [data-view="evidence"]').focus();`);
 await browser('press','Enter');await run(`await wait(()=>el('#resume-text'),'keyboard resume navigation');el('nav [data-view="home"]').focus();`);await browser('press','Enter');
 // Only the Short Mock Session is dark; every other view keeps the light scheme.
 await run(`if(document.querySelector('.room')||document.body.classList.contains('room-mode')||el('meta[name="theme-color"]').content!=='#FAFAFA')throw Error('Home is not in the light scheme');`);
 await shot('home');
 await run(`
 click('[data-view="evidence"]');await wait(()=>el('#evidence-view').classList.contains('active')&&el('#resume-text'),'resume form');
 const originalExtractFetch=window.fetch.bind(window);
 window.fetch=async(...a)=>{if(String(a[0]).endsWith('/resume/extract')){const data=JSON.parse(a[1].body);await new Promise(r=>setTimeout(r,data.name==='A.txt'?500:30));return new Response(JSON.stringify({name:data.name,text:data.name+' Python developer'}),{headers:{'Content-Type':'application/json'}});}return originalExtractFetch(...a);};
 const pick=name=>{const dt=new DataTransfer();dt.items.add(new File(['Python developer'],name,{type:'text/plain'}));el('#resume-file').files=dt.files;el('#resume-file').dispatchEvent(new Event('change',{bubbles:true}));};
 pick('A.txt');pick('B.txt');await wait(()=>el('#resume-name').value==='B.txt','latest extraction');await new Promise(r=>setTimeout(r,650));if(el('#resume-name').value!=='B.txt')throw Error('Old extraction overwrote latest upload');
 pick('A.txt');const oversized=new DataTransfer();oversized.items.add(new File([new Uint8Array(5000001)],'large.txt'));el('#resume-file').files=oversized.files;el('#resume-file').dispatchEvent(new Event('change',{bubbles:true}));await wait(()=>!el('#save-resume').disabled,'oversize does not strand earlier extraction');if(el('#resume-name').value!=='A.txt')throw Error('Earlier valid extraction was stranded');window.fetch=originalExtractFetch;
 
 fill('#resume-name','Practice resume');fill('#resume-text','Built a Python task manager with PostgreSQL.');click('#save-resume');await wait(()=>el('#notice').textContent.includes('履歷已儲存'),'resume saved');
 click('nav [data-view="home"]');await wait(()=>el('#use-resume')?.checked,'default resume');
 fill('#jd','Build reliable Python APIs.\\nOperate Kubernetes services.');click('#capture');await wait(()=>el('#recommended-question'),'question');
 click('#view-all-questions');await wait(()=>el('#question-list'),'question list');
 const fixed=el('#question-list > .common-group .question-card');
 if(!fixed||fixed.dataset.questionId!=='self-introduction'||fixed.querySelector('.english')?.textContent!=='Tell me about yourself.'||!fixed.textContent.includes('固定題'))throw Error('Self-introduction is not pinned and labelled above job questions');
 if(el('#question-list .category-group:not(.common-group) .question-card[data-question-id="self-introduction"]'))throw Error('Fixed question was mixed into a job-grounded category');
 const behavioral=el('#question-list > .common-behavioral-group');
 if(!behavioral||behavioral.open||behavioral!==el('#question-list').lastElementChild||behavioral.querySelectorAll('.question-card').length!==5||!behavioral.querySelector('summary').textContent.includes('常見行為題'))throw Error('Common behavioral questions are not collapsed after job questions');
 if(!el('.list-summary').textContent.includes('常見題 6｜職缺題目 8')||document.querySelectorAll('#question-list .category-group:not(.common-group) .question-card').length!==8)throw Error('Common and job-grounded question counts are not separated');
 click(behavioral.querySelector('summary'));
 if(!behavioral.open||[...behavioral.querySelectorAll('.question-card')].some(card=>!card.textContent.includes('常見題')))throw Error('Common behavioral rows are not labelled as common');
 click(behavioral.querySelector('.question-card button'));await wait(()=>el('#recommended-question .question-text')?.textContent.includes('disagreed with a teammate'),'common behavioral detail');
 if(!el('#recommended-question').textContent.includes('常見題')||!el('#recommended-question details').textContent.includes('說一次你和隊友意見不同'))throw Error('Common behavioral detail has no source label or gloss');
 click('#view-all-questions');await wait(()=>el('#question-list'),'question list after behavioral detail');
 if(el('#question-list > .common-behavioral-group').open)throw Error('Common behavioral block did not start collapsed on return');
 const snapshotId=Object.keys((await ws()).snapshots)[0];
 const served=await fetch('/api/snapshots/'+snapshotId+'/analysis').then(response=>response.json());
 const lastGrounded=served.questions.filter(question=>question.source!=='common').at(-1);
 const firstBehavioral=served.questions.find(question=>question.group==='behavioral');
 click(el('#question-list [data-question-id="'+lastGrounded.id+'"] button'));await wait(()=>el('#recommended-question .question-text')?.textContent===lastGrounded.text,'last job question');
 click('#next-question');await wait(()=>el('#recommended-question .question-text')?.textContent===firstBehavioral.text,'last job question advances to common behavioral block');
 click('#view-all-questions');await wait(()=>el('#question-list'),'question list after boundary');
 click(el('#question-list > .common-group .question-card button'));await wait(()=>el('#recommended-question'),'fixed question');
 if(!el('#recommended-question').textContent.includes('固定題')||!el('#recommended-question details').textContent.includes('請用一到兩分鐘介紹自己'))throw Error('Fixed question detail has no source label or gloss');
 click('#next-question');await wait(()=>el('#recommended-question .question-text')?.textContent===served.questions[1].text,'self-introduction advances to first job question');
 if(el('#recommended-question').textContent.includes('常見題'))throw Error('Next question after self-introduction was not job-grounded');
 click('#view-all-questions');await wait(()=>el('#question-list'),'return to question list');click(btn('回到推薦題'));await wait(()=>el('#recommended-question'),'recommended question');
 if(document.body.innerText.includes('查看出題依據'))throw Error('Redundant evidence shown');
 const data=await ws();if(!Object.values(data.snapshots)[0].resume)throw Error('Resume not selected');
 if(!el('#question-read-aloud .read-aloud-play'))throw Error('Read-aloud control missing on the question screen');
 if(document.querySelector('audio'))throw Error('Audio element created before any learner action');
 window.__played=[];HTMLMediaElement.prototype.play=function(){window.__played.push(this.src);this.dispatchEvent(new Event('ended'));return Promise.resolve();};
 click('#question-read-aloud .read-aloud-play');await wait(()=>window.__played.length===1,'read aloud plays on click');
 el('#question-read-aloud .read-aloud-speed').value='slow';el('#question-read-aloud .read-aloud-speed').dispatchEvent(new Event('change',{bubbles:true}));
 click('#question-read-aloud .read-aloud-replay');await wait(()=>window.__played.length===2,'read aloud replays at the chosen speed');
 if(window.__played[0]===window.__played[1])throw Error('Speed change did not request different audio');
 // Rapid repeat clicks must never start two overlapping readings.
 const beforeBurst=window.__played.length;
 for(let i=0;i<4;i++){el('#question-read-aloud .read-aloud-replay').click();el('#question-read-aloud .read-aloud-play').click();}
 await new Promise(r=>setTimeout(r,600));
 if(window.__played.length>beforeBurst+1)throw Error('Overlapping readings started: '+(window.__played.length-beforeBurst));
 // Listening mode: off by default, hides the question on play, reveals in one click.
 const qText=()=>el('#recommended-question .question-text');
 const qMeaning=()=>el('#recommended-question details');
 if(!el('.listening-mode'))throw Error('Listening-mode toggle missing beside the question');
 if(el('.listening-mode').checked)throw Error('Listening mode must be off by default');
 if(qText().hidden)throw Error('Question hidden while listening mode is off');
 el('.listening-mode').checked=true;el('.listening-mode').dispatchEvent(new Event('change',{bubbles:true}));
 const playedBefore=window.__played.length;
 click('#question-read-aloud .read-aloud-play');
 await wait(()=>qText().hidden,'question hidden on play');
 if(!qMeaning().hidden)throw Error('Chinese meaning stayed visible in listening mode');
 if(el('.read-aloud-reveal').hidden)throw Error('No reveal control while the question is hidden');
 await wait(()=>window.__played.length>playedBefore,'audio played in listening mode');
 await new Promise(r=>setTimeout(r,300));
 if(!qText().hidden)throw Error('Question reappeared by itself when the audio ended');
 click('.read-aloud-reveal');
 await wait(()=>!qText().hidden,'one-click reveal');
 if(qMeaning().hidden)throw Error('Chinese meaning not revealed');
 if(!el('.read-aloud-reveal').hidden)throw Error('Reveal control still shown after revealing');
 if(document.activeElement!==qText())throw Error('Revealing the question dropped focus instead of moving it to the question');
 // A read-aloud failure must reveal the question rather than leave nothing.
 const realSpeech=window.fetch.bind(window);
 window.fetch=async(...a)=>{if(a[1]?.method==='POST'&&String(a[0]).endsWith('/api/speech'))return new Response(JSON.stringify({error:'synthetic failure'}),{status:503,headers:{'Content-Type':'application/json'}});return realSpeech(...a);};
 // Pick a speed whose audio is not already cached, so the request really is made.
 el('#question-read-aloud .read-aloud-speed').value='fast';el('#question-read-aloud .read-aloud-speed').dispatchEvent(new Event('change',{bubbles:true}));
 click('#question-read-aloud .read-aloud-play');
 await wait(()=>el('#question-read-aloud .read-aloud-status').textContent.includes('已顯示題目'),'failure reveals the question');
 if(qText().hidden)throw Error('Question stayed hidden after a read-aloud failure');
 window.fetch=realSpeech;
 el('.listening-mode').checked=false;el('.listening-mode').dispatchEvent(new Event('change',{bubbles:true}));
 if(qText().hidden)throw Error('Turning listening mode off did not reveal the question');
 sessionStorage.setItem('listening-checked','1');

 click('#question-actions button');await wait(()=>el('#answer'),'editor');
 if(!el('#retry-draft').hidden)throw Error('Retry visible before failure');

 // Voice: three-minute budget, visible clock, and a transcript that lands in the answer box.
 fakeMicrophone();
 if(!el('.voice-panel'))throw Error('Voice panel missing');
 const limits=await fetch('/api/providers').then(r=>r.json()).then(p=>p.speech);
 if(limits.recordingLimitSeconds!==180)throw Error('Recording limit is not three minutes: '+limits.recordingLimitSeconds);
 if(!el('.voice-panel').textContent.includes('3 分鐘'))throw Error('Panel does not state the three-minute limit');
 if(!el('.voice-panel').textContent.includes('不評發音'))throw Error('Panel does not say pronunciation is not assessed');
 if(!el('.voice-panel').textContent.includes('重新整理會失去'))throw Error('Panel does not warn that a reload loses an unsubmitted recording');
 if(el('.voice-panel').textContent.includes('90 秒')||el('.voice-panel').textContent.includes('6 MB'))throw Error('Stale 90-second / 6 MB wording still shown');
 click(btn('開始錄音'));await wait(()=>el('.recording-clock')&&!el('.recording-clock').hidden,'recording clock visible');
 if(!/已錄 \\d:\\d\\d \\/ 3:00/.test(el('.recording-clock').textContent))throw Error('Elapsed time not shown: '+el('.recording-clock').textContent);
 // Microphone evidence is local: which input is live and how loud it is, so a silent
 // recording can be spotted here instead of only after a failed transcription.
 if(el('.voice-level-box').hidden)throw Error('No input-level meter while recording');
 if(!el('.voice-input-label').textContent.includes('麥克風：'))throw Error('Selected microphone not named while recording');
 // Force the near-limit state without waiting three real minutes.
 const rec=window.__recorders.at(-1);
 click(btn('停止並轉成文字'));await wait(()=>el('#answer').value.includes('demonstration transcript'),'transcript lands in the answer box');
 if(el('#voice-choice'))throw Error('An empty answer box must not ask replace-or-append');
 await wait(()=>el('#draft-status').textContent.includes('草稿'),'transcript saved as a local draft');
 if(!el('.voice-preview audio'))throw Error('No local playback of the recording just transcribed');
 if(el('.voice-recording-summary').hidden)throw Error('No length/size/level summary after transcription');
 if(el('.voice-level-box').hidden===false)throw Error('Live level meter still running after recording stopped');
 // With different text already present the learner chooses; nothing is overwritten silently.
 const typed='I typed this sentence myself before recording.';
 fill('#answer',typed);await wait(()=>el('#draft-status').textContent.includes('已儲存'),'typed draft saved');
 // A transcribed recording is retained on the server, so starting a new one must not
 // claim an unsubmitted take is about to be lost. A blocking confirm() here also froze
 // this page entirely, so the count is asserted rather than left to a timeout.
 let confirms=0;const realConfirm=window.confirm;window.confirm=()=>{confirms++;return true;};
 click(btn('開始錄音'));await wait(()=>!el('.recording-clock').hidden,'second recording started');
 window.confirm=realConfirm;
 if(confirms)throw Error('Re-recording warned about losing an already-transcribed recording');
 click(btn('停止並轉成文字'));await wait(()=>el('#voice-choice'),'replace-or-append offered when text exists');
 if(el('#answer').value!==typed)throw Error('Existing text changed before the learner chose');
 if(el('#submit-answer').disabled)throw Error('Submitting the existing text must stay available while choosing');
 click(btn('接在後面'));await wait(()=>el('#answer').value.length>typed.length,'append keeps the existing text');
 if(!el('#answer').value.startsWith(typed))throw Error('Append lost the existing text');
 if(!el('#answer').value.includes('demonstration transcript'))throw Error('Append did not add the transcript');
 el('#answer').value='';el('#answer').dispatchEvent(new InputEvent('input',{bubbles:true}));
 await wait(()=>el('#draft-status').textContent.includes('已儲存'),'cleared draft settles; status='+el('#draft-status').textContent);
 // An unsubmitted recording is pending, not retained, and holds no answer.
 const pending=Object.values((await ws()).recordings||{});
 if(pending.length!==1||pending[0].state!=='pending')throw Error('Expected exactly one pending recording, got '+JSON.stringify(pending));
 const originalFetch=window.fetch.bind(window);let failDraft=true,failFeedback=true;
 window.fetch=async(...a)=>{const path=String(a[0]);if(a[1]?.method==='POST'&&((path.endsWith('/draft')&&failDraft)||(path.endsWith('/feedback')&&failFeedback))){if(path.endsWith('/draft'))failDraft=false;else failFeedback=false;return new Response(JSON.stringify({error:'synthetic failure'}),{status:503,headers:{'Content-Type':'application/json'}});}return originalFetch(...a);};
 fill('#answer','I would measure query latency and compare the execution plans.');await wait(()=>!el('#retry-draft').hidden,'draft failure');
 click('#retry-draft');await wait(()=>el('#draft-status').textContent.includes('已儲存'),'draft retry');
 click('#next-question');await wait(()=>el('#recommended-question'),'switch');click('#question-actions button');await wait(()=>el('#answer'),'new editor');
 click('[data-view="history"]');await wait(()=>el('[data-job-id]'),'job-centred history');
 const first=Object.values((await ws()).records).find(r=>r.writtenDraft);
 click('[data-job-id="'+first.snapshotId+'"] [aria-expanded]');await wait(()=>el('[data-record-id="'+first.id+'"]'),'job detail');
 click('[data-record-id="'+first.id+'"] button');await wait(()=>el('#answer')?.value.includes('measure'),'restored draft');
 sessionStorage.setItem('record',first.id);
 `);
 await browser('open',url);
 await run(`
 await wait(()=>el('[data-view="history"]'),'load');click('[data-view="history"]');await wait(()=>el('[data-job-id]'),'job-centred history');
 const savedId=sessionStorage.getItem('record');const savedRec=(await ws()).records[savedId];
 click('[data-job-id="'+savedRec.snapshotId+'"] [aria-expanded]');await wait(()=>el('[data-record-id="'+savedId+'"]'),'job detail reload');
 click('[data-record-id="'+savedId+'"] button');await wait(()=>el('#answer')?.value.includes('measure'),'reload draft');
 const real=window.fetch.bind(window);let failed=false;window.fetch=async(...a)=>{if(!failed&&a[1]?.method==='POST'&&String(a[0]).endsWith('/feedback')){failed=true;return new Response(JSON.stringify({error:'synthetic failure'}),{status:503,headers:{'Content-Type':'application/json'}});}return real(...a);};
 click('#submit-answer');await wait(()=>btn('重試取得回饋'),'feedback failure');click(btn('重試取得回饋'));await wait(()=>el('#complete-practice'),'feedback retry');
 await wait(()=>el('#corrections .correction-card')||el('#corrections .corrections-none'),'key-sentence corrections surface after feedback');
 if(el('#corrections .correction-card')){const saved=(await ws()).records[sessionStorage.getItem('record')],answer=saved.attempts.at(-1);if(!saved.corrections[answer.id].corrections.every(c=>answer.transcript.includes(c.original))||[...document.querySelectorAll('#corrections .correction-card')].some(card=>!card.querySelector('.ref')||!el('#wb-answer mark[data-notes~="'+card.dataset.noteId+'"]')))throw Error('Correction original is not a verbatim substring of the learner answer');}
 if((await ws()).records[sessionStorage.getItem('record')].attempts.length!==1)throw Error('Corrections became an Answer Attempt');
 if((await ws()).records[sessionStorage.getItem('record')].attempts[0].corrections)throw Error('Corrections must be stored separately from Answer Attempts');
 if(el('#answer'))throw Error('Revision is forced');
 click(btn('幫我講得更自然'));await wait(()=>el('#rewrite-result .coaching-text'),'rewrite');
 if((await ws()).records[sessionStorage.getItem('record')].attempts.length!==1)throw Error('AI assistance became attempt');
 click(btn('自己再試一次'));await wait(()=>el('#answer'),'optional revision');
 fill('#answer','I would inspect the execution plan, measure latency, then check the cost of adding an index.');
 click('#submit-answer');await wait(()=>el('#complete-practice'),'revision feedback');
 if(document.querySelector('.low-confidence')||[...document.querySelectorAll('details.rate > summary')].some(s=>s.children.length!==4))throw Error('A rating without consensus gained low-confidence markup');
 if(!document.body.innerText.includes('關鍵句前後對照'))throw Error('Missing concise comparison');
 if([...document.querySelectorAll('summary')].some(n=>n.textContent==='英文說明'))throw Error('English feedback explanations still displayed');
 el('#attempt-history').open=true;
 el('#attempt-version').value='0';el('#attempt-version').dispatchEvent(new Event('change',{bubbles:true}));
 if(el('#attempt-detail').querySelector('blockquote').textContent!=='I would measure query latency and compare the execution plans.')throw Error('History did not select first answer');
 el('#attempt-version').value='1';el('#attempt-version').dispatchEvent(new Event('change',{bubbles:true}));
 if(el('#attempt-detail').querySelectorAll('h3').length!==1||el('#attempt-detail').textContent.includes('I would measure query latency'))throw Error('History stacked multiple versions');
 el('#attempt-history').open=false;

 `);
 await shot('feedback');
 await run(`
 click('#complete-practice');await wait(()=>el('#practice-complete'),'saved');
 const completedId=sessionStorage.getItem('record');const completedSnapshot=(await ws()).records[completedId].snapshotId;
 click(btn('針對這個重點再練一次'));await wait(()=>el('.focus-origin-banner'),'focus-point practice started');
 const focusRec=Object.values((await ws()).records).find(r=>r.focusOrigin&&r.focusOrigin.recordId===completedId);
 if(!focusRec)throw Error('Focus-point practice did not create a new record');
 if(focusRec.snapshotId!==completedSnapshot)throw Error('Focus-point practice left the same job');
 const src=(await ws()).records[completedId];if(src.status!=='completed'||src.attempts.length!==2)throw Error('Focus-point practice overwrote the source record');
 await wait(()=>el('#answer'),'focus practice editor');
 fill('#answer','This time I add a concrete indexing example with its trade-offs to support the plan.');click('#submit-answer');await wait(()=>el('#complete-practice'),'focus practice feedback');
 click('#complete-practice');await wait(()=>el('.focus-progress'),'focus progress shown');
 if(!el('.focus-progress').textContent.includes('系統不會替你宣稱進步'))throw Error('Focus progress must not fabricate improvement');
 // 我的進步 is reached from the rail and shows its four counts over the Focus Points.
 click('nav [data-view="progress"]');await wait(()=>el('#progress-view').classList.contains('active')&&el('#progress .stat-strip'),'progress view from the nav');
 if(el('#crumb-view').textContent!=='我的進步'||el('nav [data-view="progress"]').getAttribute('aria-current')!=='page')throw Error('Progress view not marked as the current destination');
 const progressItems=await fetch('/api/progress').then(r=>r.json());
 const statLabels=[...document.querySelectorAll('#progress .stat-strip dt')].map(n=>n.textContent),statTotal=[...document.querySelectorAll('#progress .stat-strip dd')].reduce((sum,n)=>sum+Number(n.textContent),0);
 if(statLabels.join()!=='需加強,改善中,已解決,單次重點'||!progressItems.length||statTotal!==progressItems.length)throw Error('Progress counts do not match the Focus Points: '+statLabels.join()+' '+statTotal+'/'+progressItems.length);
 `);
 // 能力變化 (issue 0065): one row per Question Category, one cell per dimension, read
 // against GET /api/skill-model in the same page session. Values, trend marks and
 // counts only: no overall figure, no claim of improvement, null as the spec's text.
 const skillHelpers=`
 const skillMarks={up:'↑',down:'↓',flat:'→'},skillWords={up:'上升',down:'下降',flat:'持平'};
 const skillCategories=['職務動機與適配','經驗與專案深度','行為與情境判斷','技術說明'],skillDimensions=['切題程度','論據與例子','回答結構','英文表達'];
 const checkSkillModel=async label=>{
  await wait(()=>el('#progress .skill-model .skill-cell'),label+': 能力變化 section');
  const view=await fetch('/api/skill-model').then(r=>r.json()),providers=await fetch('/api/providers').then(r=>r.json());
  if(document.querySelectorAll('#progress .skill-model').length!==1)throw Error(label+': expected one 能力變化 section');
  const section=el('#progress .skill-model'),rows=[...section.querySelectorAll('.skill-row')],cells=[...section.querySelectorAll('.skill-cell')];
  if(rows.length!==4||cells.length!==16)throw Error(label+': expected 4 rows and 16 cells, got '+rows.length+'/'+cells.length);
  if(section.querySelector('h2')?.textContent.trim()!=='能力變化')throw Error(label+': section is not headed 能力變化');
  const rowHeads=rows.map(row=>row.querySelector('th[scope="row"]')?.textContent.trim());
  if(rowHeads.join()!==skillCategories.join())throw Error(label+': row headers are not the Question Categories: '+rowHeads.join());
  const colHeads=[...section.querySelectorAll('th[scope="col"]')].map(th=>th.textContent.trim());
  if(colHeads.slice(-4).join()!==skillDimensions.join())throw Error(label+': column headers are not the four dimensions: '+colHeads.join());
  if(rows.some(row=>row.querySelectorAll('.skill-cell').length!==4))throw Error(label+': a row does not hold four dimension cells');
  cells.forEach((cell,i)=>{
   const want=view.cells[i],at=label+' cell '+want.category+'/'+want.dimension+': ',text=cell.textContent.replace(/\\s+/g,' ').trim();
   if(want.estimate===null){
    if(text!=='練習次數還不夠'||/\\d/.test(text)||/[↑↓→]/.test(text)||cell.hasAttribute('data-trend'))throw Error(at+'a null estimate must read only "練習次數還不夠": '+text);
    return;
   }
   if(cell.querySelector('.skill-estimate')?.textContent!==want.estimate.toFixed(2))throw Error(at+'estimate '+cell.querySelector('.skill-estimate')?.textContent+' is not '+want.estimate.toFixed(2));
   const counted=cell.querySelector('.skill-count:not(.skill-prompted)')?.textContent.trim();
   if(counted!==want.attemptCount+' 次回答')throw Error(at+'attempt count should read "'+want.attemptCount+' 次回答": '+counted);
   const prompted=cell.querySelector('.skill-prompted');
   if(want.promptedCount>0?!prompted?.textContent.includes(String(want.promptedCount)):prompted)throw Error(at+'prompted count '+want.promptedCount+' shown wrongly: '+text);
   const varied=cell.querySelector('.skill-low-confidence');
   if(want.lowConfidenceCount>0?varied?.textContent.trim()!=='其中 '+want.lowConfidenceCount+' 次評分不一致':varied)throw Error(at+'low-confidence count '+want.lowConfidenceCount+' shown wrongly: '+text);
   if(want.trend===null){if(cell.hasAttribute('data-trend')||/[↑↓→]/.test(text))throw Error(at+'a null trend must carry no mark: '+text);return;}
   const mark=cell.querySelector('.skill-trend');
   if(cell.dataset.trend!==want.trend||!mark?.textContent.includes(skillMarks[want.trend])||Object.values(skillMarks).filter(m=>text.includes(m)).length!==1)throw Error(at+'trend '+want.trend+' needs data-trend and only the '+skillMarks[want.trend]+' mark: '+text);
   const word=mark.textContent.replace(/[↑↓→]/g,'').trim();
   if(word!==skillWords[want.trend])throw Error(at+'trend '+want.trend+' must be named '+skillWords[want.trend]+', not '+word);
  });
  const all=section.textContent;
  if(!all.includes('近期評分'))throw Error(label+': lead copy does not say 近期評分');
  const banned=['整體','平均','總分','準備度','overall','average','score'].filter(word=>all.toLowerCase().includes(word));
  if(banned.length)throw Error(label+': 能力變化 uses forbidden wording: '+banned.join());
  if(/獨立|independent/i.test(all))throw Error(label+': 能力變化 calls an attempt independent');
  if(!providers.languageModel.external&&!all.includes('示範'))throw Error(label+': a demonstration provider is not named as 示範 in 能力變化');
  const firstGroup=el('#progress .progress-group');
  if(firstGroup&&section.compareDocumentPosition(firstGroup)!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error(label+': 能力變化 is not above the Focus Point groups');
  if(section.querySelector('canvas,svg:not([aria-hidden="true"]),progress,meter'))throw Error(label+': 能力變化 must show no chart');
  return view;
 };
 `;
 await run(skillHelpers+`await checkSkillModel('learner flow');`);
 await browser('set','viewport','390','844');
 await run(`const s=el('#progress .skill-model');if(!s||s.scrollWidth>s.clientWidth)throw Error('能力變化 overflows at 390 px: '+s?.scrollWidth+'/'+s?.clientWidth);`);
 await run(`
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow');
 if(btn('查看參考表達'))throw Error('Old reference outline shown');
 click('nav [data-view="home"]');await wait(()=>el('#use-resume'),'home');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on home');
 if(getComputedStyle(el('#provider')).display!=='none')throw Error('Full provider status crowds the mobile context bar');
 const recent=el('[data-resume-record]');if(!recent)throw Error('No recent-practice CTA on home');
 const recentId=recent.dataset.resumeRecord;
 const recentRecord=await fetch('/api/records/'+recentId).then(response=>response.json());
 click(recent);await wait(()=>el('#practice-view').classList.contains('active')&&el('#practice-complete'),'recent practice opens');
 if(el('#practice-view .question-text')?.textContent!==recentRecord.question.text||!el('#feedback-heading'))throw Error('Recent-practice CTA opened the wrong record');
 if(getComputedStyle(el('.fb-foot')).position==='fixed')throw Error('Completed-record actions cover mobile feedback');
 click('nav [data-view="home"]');await wait(()=>el('#use-resume'),'home after recent practice');
 el('#use-resume').checked=false;fill('#jd','Build services and discuss engineering trade-offs.');click('#capture');await wait(()=>el('#recommended-question'),'JD only');click('#question-actions button');await wait(()=>el('#answer'),'editor');
 `);
 await shot('mobile');
 await run(`
 click(btn('看一個示範回答'));await wait(()=>el('#hint-result .coaching-text'),'illustrative');
 if(!el('#hint-result .coaching-caveat')||!el('#hint-result .coaching-caveat').textContent.includes('這是假設示範，請替換成你自己的經驗'))throw Error('Illustrative caveat missing');
 if(!el('#illustrative-read-aloud .read-aloud-play'))throw Error('Illustrative Answer cannot be read aloud');
 fill('#ideas','I would compare two approaches.');click(btn('幫我整理成英文'));await wait(()=>el('#ideas-result .coaching-text'),'ideas');
 const before=await ws();const fresh=Object.values(before.records).find(r=>r.attempts.length===0&&before.snapshots[r.snapshotId].resume===null);if(!fresh)throw Error('JD-only record missing');
 if(fresh.attempts.length)throw Error('Ideas counted as answer');
 const realCorr=window.fetch.bind(window);let corrFail=true,corrEmpty=true;
 window.fetch=async(...a)=>{const p=String(a[0]);if(a[1]?.method==='POST'&&p.endsWith('/corrections')){if(corrFail){corrFail=false;return new Response(JSON.stringify({error:'synthetic failure',retryable:true}),{status:503,headers:{'Content-Type':'application/json'}});}if(corrEmpty){corrEmpty=false;return new Response(JSON.stringify({id:'x',corrections:[],createdAt:new Date().toISOString()}),{headers:{'Content-Type':'application/json'}});}}return realCorr(...a);};
 fill('#answer','I would compare the cost and failure modes of both approaches.');click('#submit-answer');await wait(()=>btn('讓面試官追問'),'primary feedback');
 await wait(()=>document.activeElement&&document.activeElement.id==='feedback-heading','feedback heading focused after submit');
 await wait(()=>btn('重試取得關鍵句修正'),'corrections retry offered after failure');click(btn('重試取得關鍵句修正'));await wait(()=>el('#corrections .corrections-none'),'corrections no-change path');
 window.fetch=realCorr;
 if(btn('直接結束並保存'))throw Error('Duplicate end button still present after primary feedback');
 const endButtons=[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='結束並保存');
 if(endButtons.length!==1||!el('#complete-practice'))throw Error('Expected exactly one completion button before follow-up, got '+endButtons.length);
 const dimCount=document.querySelectorAll('#practice-view .ratings .rating').length;
 if(dimCount!==4)throw Error('Expected four assessment dimensions, got '+dimCount);
 // Annotated feedback: the answer is shown once with the quotes marked on it, and the
 // notes link to those marks instead of repeating the learner's sentence.
 if(!document.querySelectorAll('#wb-answer .transcript.annotated mark.mk').length)throw Error('Feedback quotes are not marked on the transcript');
 if(document.querySelectorAll('#wb-feedback .fb-section blockquote').length)throw Error('Feedback repeats the learner sentence in quote blocks');
 if(![...document.querySelectorAll('#practice-view .ratings .rating')].every(r=>r.querySelector('.bar')&&(r.querySelector('.ref')||r.querySelector('.note-quote'))))throw Error('A rating lacks its 1-4 bar or its transcript reference');
 const noteRef=el('#wb-feedback .fb-section .note .ref'),linkedId=noteRef.dataset.jump;click(noteRef);
 await wait(()=>document.activeElement?.matches?.('mark.mk')&&document.activeElement.dataset.notes.split(' ').includes(linkedId),'a note reference moves focus to its transcript mark');
 if(!el('[data-note-id="'+linkedId+'"]').classList.contains('is-active'))throw Error('A focused transcript mark does not highlight its note');
 const markFirstId=document.activeElement.dataset.notes.split(' ')[0];document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
 await wait(()=>document.activeElement?.closest?.('[data-note-id]')?.dataset.noteId===markFirstId,'Enter on a transcript mark moves focus to its note');
 if((await ws()).records[fresh.id].attempts.length!==1)throw Error('Primary feedback changed formal-answer count');
 click(btn('讓面試官追問'));await wait(()=>el('#follow-up-answer'),'first optional follow-up');
 if((await ws()).records[fresh.id].attempts.length!==1)throw Error('Follow-up generation became a primary answer');
 // A follow-up is answerable by voice, and its recording belongs to the follow-up.
 fakeMicrophone();
 if(!el('#follow-up-voice-entry .voice-panel'))throw Error('No recording panel on the follow-up answer');
 click(btn('開始錄音'));await wait(()=>!el('.recording-clock').hidden,'follow-up recording started');
 click(btn('停止並轉成文字'));await wait(()=>el('#follow-up-answer').value.includes('demonstration transcript'),'follow-up transcript lands in its own box');
 const midFollowUp=(await ws()).records[fresh.id];
 if(midFollowUp.transcriptDraft)throw Error('Follow-up recording created a primary transcript draft');
 if(!midFollowUp.followUps[0].transcriptDraft)throw Error('Follow-up transcript draft was not saved on the follow-up');
 fill('#follow-up-answer','I would begin with the highest-risk failure mode and validate it with a small test.');click('#submit-follow-up');await wait(()=>btn('繼續追問'),'first follow-up feedback');
 const spokenFollowUp=(await ws()).records[fresh.id].followUps[0].attempt;
 if(spokenFollowUp.inputMode!=='voice'||!spokenFollowUp.recordingId)throw Error('Follow-up answer did not keep its recording');
 if(spokenFollowUp.transcriptEdited!==true)throw Error('Edited follow-up transcript is not labelled');
 if((await ws()).records[fresh.id].attempts[0].recordingId===spokenFollowUp.recordingId)throw Error('Follow-up recording landed on the primary attempt');
 if(!el('.follow-up-feedback')?.closest('section')?.querySelector('.answer-recording audio')&&!el('.answer-recording audio'))throw Error('No player for the spoken follow-up answer');
 const afterFirstFollowUp=(await ws()).records[fresh.id];if(afterFirstFollowUp.attempts.length!==1||afterFirstFollowUp.followUps?.length!==1||!afterFirstFollowUp.followUps[0].attempt?.feedback)throw Error('First follow-up was not saved with Chinese feedback');
 if(![...el('#follow-up-actions').querySelectorAll('button')].some(button=>button.textContent.trim()==='結束並保存'))throw Error('Early finish was unavailable after first follow-up feedback');
 click(btn('繼續追問'));await wait(()=>el('#follow-up-answer'),'second optional follow-up');
 const realFollowUpFetch=window.fetch.bind(window);let followUpFeedbackStarted=false,releaseFollowUpFeedback;
 window.fetch=async(...a)=>{if(a[1]?.method==='POST'&&/\\/follow-ups\\/[^/]+\\/feedback$/.test(String(a[0]))){followUpFeedbackStarted=true;await new Promise(resolve=>{releaseFollowUpFeedback=resolve;});}return realFollowUpFetch(...a);};
 fill('#follow-up-answer','I would document the decision and monitor the result after release.');click('#submit-follow-up');await wait(()=>followUpFeedbackStarted,'pending second follow-up feedback');
 if([...el('#follow-up-actions').querySelectorAll('button')].some(button=>button.textContent.trim()==='結束並保存'))throw Error('Follow-up can be ended while its Chinese feedback is pending');if(el('#complete-practice')&&!el('#complete-practice').disabled)throw Error('Practice can be ended while follow-up Chinese feedback is pending');releaseFollowUpFeedback();await wait(()=>el('#follow-up-feedback-title'),'second follow-up feedback');window.fetch=realFollowUpFetch;
 const afterSecondFollowUp=(await ws()).records[fresh.id];if(afterSecondFollowUp.attempts.length!==1||afterSecondFollowUp.followUps?.length!==2||!afterSecondFollowUp.followUps.every(node=>node.attempt?.feedback))throw Error('Second follow-up was not saved with Chinese feedback');
 if(btn('繼續追問'))throw Error('A third follow-up was offered');click(btn('結束並保存'));await wait(()=>el('#practice-complete'),'follow-up completion');
 const final=(await ws()).records[fresh.id];if(final.attempts.length!==1||final.status!=='completed')throw Error('Follow-up completion changed primary answer or did not save');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow');
 return 'pass';`);
 await run(`
 click(btn('再練一題'));await wait(()=>el('#recommended-question'),'early-end question');click('#question-actions button');await wait(()=>el('#answer'),'early-end editor');
 fill('#answer','I would identify the riskiest assumption and test it first.');click('#submit-answer');await wait(()=>btn('讓面試官追問'),'early-end primary feedback');click(btn('讓面試官追問'));await wait(()=>el('#follow-up-answer'),'early-end follow-up');
 fill('#follow-up-answer','I would measure the outcome and adjust the plan.');click('#submit-follow-up');await wait(()=>btn('繼續追問'),'early-end follow-up feedback');click(btn('結束並保存'));await wait(()=>el('#practice-complete'),'early-end completion');
 const earlyEnded=Object.values((await ws()).records).find(r=>r.attempts[0]?.transcript==='I would identify the riskiest assumption and test it first.');if(earlyEnded?.status!=='completed'||earlyEnded.followUps?.length!==1||!earlyEnded.followUps[0].attempt?.feedback)throw Error('Early end after first follow-up feedback did not preserve the completed follow-up');
 `);
 await run(`
 click(btn('再練一題'));await wait(()=>el('#recommended-question'),'another question');click('#question-actions button');await wait(()=>el('#answer'),'another editor');
 const realFetch=window.fetch.bind(window);let started=false;
 window.fetch=async(...a)=>{if(a[1]?.method==='POST'&&String(a[0]).endsWith('/feedback')){started=true;await new Promise(r=>setTimeout(r,800));return new Response(JSON.stringify({error:'synthetic delayed failure'}),{status:503,headers:{'Content-Type':'application/json'}});}return realFetch(...a);};
 fill('#answer','I would start by checking the logs.');click('#submit-answer');await wait(()=>started,'background feedback');click('#next-question');await wait(()=>el('#recommended-question'),'background switch');click('#question-actions button');await wait(()=>el('#answer'),'background new editor');fill('#answer','This new draft must survive the previous feedback failure.');await wait(()=>el('#draft-status').textContent.includes('已儲存'),'background draft save');await new Promise(r=>setTimeout(r,1000));
 const records=Object.values((await ws()).records);if(!records.some(r=>r.writtenDraft?.transcript==='This new draft must survive the previous feedback failure.'))throw Error('Background feedback destroyed new draft');window.fetch=realFetch;
 `);
 await run(`
 click('[data-view="history"]');await wait(()=>el('[data-job-id]'),'mobile job-centred history');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on job list');
 const toggle=el('[data-job-id] [aria-expanded]');if(!toggle)throw Error('No job with practice records to expand');
 toggle.click();await wait(()=>el('.job-detail .record-card'),'mobile job detail');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on job detail');
 // A long job title (here a rename) is shown truncated, with the full title as its tooltip.
 const longTitle='Senior Staff Machine Learning Platform Engineer, Retrieval and Evaluation Infrastructure (Taipei)';
 const renamedJob=el('[data-job-id]').dataset.jobId,jobCard=()=>el('[data-job-id="'+renamedJob+'"]');
 jobCard().querySelector('.more-menu summary').click();click([...jobCard().querySelectorAll('button')].find(b=>b.textContent.trim()==='重新命名'));
 await wait(()=>el('#rename-input'),'rename input');fill('#rename-input',longTitle);click(btn('儲存名稱'));await wait(()=>el('#notice').textContent.includes('職缺名稱已更新'),'job renamed');
 const longHead=jobCard().querySelector('h3');
 if(longHead.getAttribute('title')!==longTitle||longHead.textContent.length>61||!longHead.textContent.endsWith('…'))throw Error('Long job title not truncated with a full-title tooltip: '+longHead.textContent);
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow with a long job title');
 fill('#job-search','zzz-no-match');await wait(()=>el('.job-list .empty'),'search filters job list');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on filtered job list');
 `);
 // Natural-language search criteria: describe it, confirm what was understood.
 await browser('set','viewport','360','800');
 await run(`
 click('nav [data-view="discovery"]');await wait(()=>el('#search-request'),'job search view');
 const sourceNote=el('.search-ask .job-source-note');
 if(sourceNote?.textContent.trim()!=='目前只搜尋 Greenhouse；104、LinkedIn、Cake 的職缺請直接貼上 JD。')throw Error('Job search source note missing or incorrect');
 if(getComputedStyle(sourceNote).color!==getComputedStyle(el('#interpret-disclosure')).color)throw Error('Job source note does not use secondary text colour');
 if(sourceNote.scrollWidth>sourceNote.clientWidth||document.documentElement.scrollWidth>innerWidth)throw Error('Job source note overflows at 360px');
 if(!el('#interpret-disclosure').textContent.trim())throw Error('Outbound disclosure missing for the request text');
 const before=await fetch('/api/job-search-profile').then(r=>r.json());
 fill('#search-request','根據我的履歷，幫我找台灣適合轉職的 AI 職缺，最好能遠端');
 click('#interpret-request');await wait(()=>el('.interpreted-list'),'criteria proposed');
 const shown=el('.interpreted-list').textContent;
 if(!shown.includes('AI'))throw Error('Stated role not understood: '+shown);
 if(shown.includes('排除條件'))throw Error('An unstated field was guessed: '+shown);
 if(JSON.stringify(await fetch('/api/job-search-profile').then(r=>r.json()))!==JSON.stringify(before))throw Error('Interpreting saved the profile before the learner confirmed');
 click('#apply-interpreted');await wait(()=>el('#notice').textContent.includes('搜尋條件已更新'),'criteria applied on confirmation');
 if(!el('#profile-roles').value.includes('AI'))throw Error('Confirmed criteria did not reach the editable fields');
 // Every field stays editable before searching.
 fill('#profile-exclusions','Manager');
 click(btn('儲存搜尋條件'));await new Promise(r=>setTimeout(r,200));
 const saved=await fetch('/api/job-search-profile').then(r=>r.json());
 if(!saved.exclusions.includes('Manager'))throw Error('Edited criteria were not saved');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on the job search view');
 // No qualifying result: name the blocking condition and offer a one-click relaxation.
 fill('#profile-roles','Nothing Matches This');fill('#profile-exclusions','');
 click(btn('搜尋公開職缺'));await wait(()=>el('#discovery-results .provider-warning'),'no-results guidance');
 if(!document.body.innerText.includes('沒有符合的職缺'))throw Error('Empty result is not explained');
 if(!btn('放寬「想找的職務」'))throw Error('No one-click relaxation offered');
 click(btn('放寬「想找的職務」'));await wait(()=>el('#profile-roles').value==='','relaxation applied');
 // A curated shortlist: at most five, with all four Fit Breakdown parts and a source link.
 fill('#profile-roles','Engineer');fill('#profile-locations','Taiwan');fill('#profile-workArrangements','');fill('#profile-seniority','');fill('#profile-salary','');fill('#profile-priorities','');
 click(btn('搜尋公開職缺'));await wait(()=>el('.shortlist-card'),'curated shortlist');
 const cards=[...document.querySelectorAll('.shortlist-card')];
 if(cards.length>5)throw Error('More than five curated results: '+cards.length);
 if(!document.body.innerText.includes('查詢時間'))throw Error('Retrieval time not shown');
 if(!document.body.innerText.includes('不是雇主的評估'))throw Error('Shortlist does not disclaim an employer assessment');
 for(const card of cards){
   const parts=[...card.querySelectorAll('.fit-part h4')].map(n=>n.textContent);
   for(const label of ['已符合','可轉移','需補足','職缺未說明'])if(!parts.includes(label))throw Error('Missing Fit Breakdown part: '+label);
   if(!card.querySelector('.why-fit').textContent.trim())throw Error('No fit rationale');
   if(!card.querySelector('.location-tag').textContent.trim())throw Error('No location tag');
   const link=card.querySelector('a[href]');if(!link||!/^https?:/.test(link.getAttribute('href')))throw Error('No link to the original posting');
   if(!card.querySelector('details'))throw Error('Retrieved job description not available in place');
 }
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on the shortlist');
 // Saving a result carries the resume choice and depth into practice.
 cards[0].querySelector('.shortlist-depth').value='deeper';
 click(cards[0].querySelector('.button-row button'));await wait(()=>el('#recommended-question'),'practising a discovered job');
 const discovered=Object.values((await ws()).snapshots).find(s=>s.sourceType==='job-source');
 if(!discovered)throw Error('Discovered job was not saved as a Job Snapshot');
 if(discovered.difficulty!=='deeper')throw Error('Question depth was not carried into the snapshot');
 if(!discovered.resume)throw Error('Resume choice was not carried into the snapshot');
 if(!discovered.sourceUrl)throw Error('Snapshot lost its source link');
 `);
 await browser('set','viewport','390','844');
 // Short Mock Session: three questions in a row, no coaching during, summary at the end.
 await run(`
 click('[data-view="history"]');await wait(()=>el('#job-search'),'history for the mock session');
 fill('#job-search','');await wait(()=>el('[data-job-id]'),'job list restored after clearing the search');
 const jobId=el('[data-job-id]').dataset.jobId;sessionStorage.setItem('mock-job',jobId);
 click('[data-job-id="'+jobId+'"] #mock-'+jobId);await wait(()=>el('#mock-answer'),'mock session started');
 if(!el('.mock-progress').textContent.includes('第 1 / 3 題'))throw Error('Session progress not shown: '+el('.mock-progress').textContent);
 // The session runs in the dark room: scoped to the mock view, with its own theme colour.
 if(!el('#mock-view .room')||[...document.querySelectorAll('.room')].some(r=>!r.closest('#mock-view')))throw Error('Dark room missing or outside the mock view');
 if(getComputedStyle(el('#mock-view .room')).colorScheme!=='dark'||el('meta[name="theme-color"]').content==='#FAFAFA')throw Error('Mock room is not dark or theme-color was not switched');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow in the mock room');
 `);
 await shot('mock');
 await run(`
 const jobId=sessionStorage.getItem('mock-job');
 // Listening mode in the room: play hides the question, 顯示題目 reveals it and focuses it.
 HTMLMediaElement.prototype.play=function(){this.dispatchEvent(new Event('ended'));return Promise.resolve();};
 const listen=el('#mock-read-aloud .listening-mode');if(!listen)throw Error('No listening-mode switch in the mock room');
 listen.checked=true;listen.dispatchEvent(new Event('change',{bubbles:true}));
 click('#mock-read-aloud .read-aloud-play');await wait(()=>el('#mock-question').hidden,'mock question hidden on play');
 click('#mock-read-aloud .read-aloud-reveal');await wait(()=>!el('#mock-question').hidden,'mock question revealed');
 if(document.activeElement!==el('#mock-question'))throw Error('Revealing the mock question did not focus it');
 listen.checked=false;listen.dispatchEvent(new Event('change',{bubbles:true}));
 const mockBtn=t=>[...document.querySelectorAll('#mock-view button')].find(b=>b.textContent.trim()===t);
 if(mockBtn('看一個示範回答')||mockBtn('給我一個提示')||mockBtn('幫我整理成英文')||mockBtn('幫我講得更自然'))throw Error('Assistance offered during a mock session');
 if(!document.body.innerText.includes('整場結束後才會給回饋'))throw Error('Session does not explain that feedback comes at the end');
 const sess=()=>fetch('/api/mock-sessions').then(r=>r.json()).then(list=>list[0]);
 let s=await sess();
 if(s.entries.length!==3)throw Error('Session does not have three questions');
 if(s.entries[0].question.id!=='self-introduction'||el('#mock-question').textContent!=='Tell me about yourself.')throw Error('Mock session did not open with the fixed self-introduction');
 if(new Set(s.entries.map(e=>e.question.category)).size!==3)throw Error('Session questions do not span three categories');
 fill('#mock-answer','I would restate the problem, then name the assumption I am least sure about.');
 click('#mock-submit');await wait(()=>el('.mock-progress').textContent.includes('第 2 / 3 題'),'advanced to the second question');
 if(document.body.innerText.includes('本次做得好的地方'))throw Error('A Feedback Report appeared between questions');
 // Voice works inside a session too.
 fakeMicrophone();
 const recName=()=>el('#mock-record').getAttribute('aria-label')||el('#mock-record').textContent.trim();
 if(recName()!=='開始錄音')throw Error('Record control not named 開始錄音: '+recName());
 click('#mock-record');await wait(()=>el('#mock-view .recording-clock')&&!el('#mock-view .recording-clock').hidden,'session recording started');
 await wait(()=>recName()==='停止並轉成文字','record control renamed while recording');
 click('#mock-record');await wait(()=>el('#mock-answer').value.includes('demonstration transcript'),'session transcript lands in the answer box');
 click('#mock-submit');await wait(()=>el('.mock-progress').textContent.includes('第 3 / 3 題'),'advanced to the third question');
 // Skipping is honest: recorded as skipped, never assessed.
 window.confirm=()=>true;
 click('#mock-skip');await wait(()=>el('#mock-summary-heading'),'session summary');
 s=await sess();
 if(s.status!=='completed')throw Error('Session did not complete');
 if(s.entries[1].answer.inputMode!=='voice'||!s.entries[1].answer.recordingId)throw Error('Session answer kept no recording');
 if(!s.entries[2].skipped||s.entries[2].feedback)throw Error('Skipped question was assessed');
 if(s.entries.some(e=>e.feedback))throw Error('Per-question feedback was generated without being opened');
 const strengths=document.querySelectorAll('#mock-summary-heading ~ .feedback-feature .feedback-card');
 if(strengths.length!==2)throw Error('Expected exactly one strength and one priority, got '+strengths.length);
 if(!document.body.innerText.includes('不是分數'))throw Error('Summary does not disclaim a score');
 if(!document.body.innerText.includes('已跳過'))throw Error('Skipped question is not shown as skipped');
 const answered=[...document.querySelectorAll('.mock-entry[data-entry-id]')];
 if(answered.length!==2)throw Error('Expected two answered questions in the per-question list');
 // The summary must quote one of the learner's own session answers.
 const transcripts=s.entries.filter(e=>e.answer).map(e=>e.answer.transcript);
 for(const f of [s.summary.strength,s.summary.priorityImprovement])if(!transcripts.some(t=>t.includes(f.quote)))throw Error('Session Summary quoted something the learner never said');
 // Per-question feedback and assistance become available only now.
 click(answered[0].querySelector('button'));await wait(()=>answered[0].querySelector('.mock-entry-feedback .note'),'per-question feedback on demand');
 if((await sess()).entries.filter(e=>e.feedback).length!==1)throw Error('Opening one question generated feedback for others');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow on the mock summary');
 // A completed session is listed under its job and never became a Practice Record.
 const wsNow=await ws();
 const sessionTexts=new Set(s.entries.filter(e=>e.answer).map(e=>e.answer.transcript));
 if(Object.values(wsNow.records).some(r=>(r.attempts||[]).some(a=>sessionTexts.has(a.transcript))))throw Error('Session answer leaked into a Practice Record');
 if(Object.values(wsNow.records).some(r=>r.focusPoint&&sessionTexts.has(r.focusPoint)))throw Error('Session produced a Focus Point');
 click('[data-view="history"]');await wait(()=>el('[data-job-id]'),'history after the session');
 if(el('meta[name="theme-color"]').content!=='#FAFAFA'||document.body.classList.contains('room-mode')||getComputedStyle(el('#history-view')).colorScheme.includes('dark'))throw Error('Dark scheme leaked out of the mock view');
 const jobToggle=el('[data-job-id="'+jobId+'"] [aria-expanded]');
 if(!jobToggle)throw Error('Job has no practice to expand after the session');
 if(jobToggle.getAttribute('aria-expanded')!=='true')jobToggle.click();
 await wait(()=>el('[data-session-id]'),'session listed under its job');
 if(!el('[data-session-id]').textContent.includes('三題短場模擬'))throw Error('Session is not distinguishable from a Practice Record');
 `);
 // Answer Recordings: submit a spoken answer, replay it, then delete the practice.
 await run(`
 fakeMicrophone();
 click('nav [data-view="home"]');await wait(()=>el('#jd'),'home for a recorded answer');
 fill('#jd','Investigate incidents and explain the root cause to stakeholders.');click('#capture');await wait(()=>el('#recommended-question'),'recording job question');
 click('#question-actions button');await wait(()=>el('#answer'),'recording editor');
 click(btn('開始錄音'));await wait(()=>!el('.recording-clock').hidden,'recording for retention');
 click(btn('停止並轉成文字'));await wait(()=>el('#answer').value.includes('demonstration transcript'),'transcript for retention');
 click('#submit-answer');await wait(()=>el('#feedback-heading'),'recorded answer feedback');
 const spoken=Object.values((await ws()).records).find(r=>r.attempts[0]?.inputMode==='voice');
 if(!spoken)throw Error('Spoken answer was not stored as a voice attempt');
 const rid=spoken.attempts[0].recordingId;
 if(!rid)throw Error('Submitted spoken answer kept no recording');
 if(spoken.attempts[0].transcriptEdited!==false)throw Error('Unedited transcript must not be marked edited');
 if((await ws()).recordings[rid].state!=='retained')throw Error('Recording was not promoted to retained');
 if(!el('.answer-recording audio'))throw Error('No player beside a submitted spoken answer');
 const played=await fetch(el('.answer-recording audio').getAttribute('src'));
 if(!played.ok||!played.headers.get('content-type').startsWith('audio/'))throw Error('Recording playback failed: '+played.status);
 if(played.headers.get('cache-control')!=='no-store')throw Error('Recording playback is cacheable');
 el('#attempt-history').open=true;
 if(!el('#attempt-detail .answer-recording audio'))throw Error('No player in the answer-version history');
 if(document.documentElement.scrollWidth>innerWidth)throw Error('Mobile overflow with a player');
 click('nav [data-view="settings"]');await wait(()=>el('#recording-storage'),'settings shows local recording size');
 if(!el('#recording-storage').textContent.includes('段回答錄音'))throw Error('Local recording size not disclosed: '+el('#recording-storage').textContent);
 await fetch('/api/records/'+spoken.id,{method:'DELETE'});
 if((await ws()).recordings[rid])throw Error('Deleting the practice left the recording behind');
 if((await fetch('/api/recordings/'+rid)).status!==404)throw Error('A deleted recording is still playable');
 `);
 await run(`
 click('nav [data-view="home"]');await wait(()=>el('#jd'),'home for fixed-question completion');
 fill('#jd','Design reliable APIs and explain their trade-offs.');click('#capture');await wait(()=>el('#recommended-question'),'new job questions');
 click('#view-all-questions');await wait(()=>el('#question-list'),'new job question list');
 click('#question-list .common-group .question-card button');await wait(()=>el('#recommended-question .question-text')?.textContent==='Tell me about yourself.','fixed-question detail');
 click('#question-actions button');await wait(()=>el('#answer'),'fixed-question editor');
 fill('#answer','I build reliable APIs, and I want to bring that experience to this role.');click('#submit-answer');await wait(()=>el('#complete-practice'),'fixed-question feedback');
 click('#complete-practice');await wait(()=>el('#practice-complete'),'fixed-question completion');
 click(btn('再練一題'));await wait(()=>el('#recommended-question'),'next practice after fixed question');
 click('#view-all-questions');await wait(()=>el('#question-list'),'list after fixed-question completion');
 const fixed=el('#question-list .common-group .question-card');
 if(!fixed.classList.contains('q-answered')||!fixed.textContent.includes('已作答 1 次')||!el('.list-summary').textContent.includes('已作答 1 題'))throw Error('Completed fixed-question practice is missing from progress');
 if([...document.querySelectorAll('#question-list .category-group:not(.common-group) .group-head .meta')].some(n=>n.textContent.includes('已作答 1 題')))throw Error('Fixed-question completion was counted as job-grounded practice');
 click(btn('另外新增四題'));await wait(()=>el('.list-summary')?.textContent.includes('職缺題目 12'),'expanded job question count');
 if(!el('.list-summary').textContent.includes('常見題 6')||document.querySelectorAll('#question-list .common-group .question-card').length!==6)throw Error('Expansion duplicated or counted common questions as job-grounded');
 `);
 // Low-confidence ratings: a second application in its own workspace rates each answer
 // with three runs from a scripted provider whose runs disagree on relevance only
 // (levels 1, 2 and 3) and agree on every other dimension (3, 3, 3).
 const scripted=new FakeLanguageModel();let ratingCall=0;
 scripted.feedback=async({transcript})=>{const run=ratingCall++%3,level=d=>d==='relevance'?[1,2,3][run]:3;return{ratings:Object.fromEntries(['relevance','support','structure','englishExpression'].map(d=>[d,{level:level(d),quote:transcript,reason:`Run ${run+1} reason.`,reasonZh:`第 ${run+1} 次評分理由。`}])),strength:{text:'A clear plan.',textZh:'計畫清楚。',quote:transcript},priorityImprovement:{text:'Add one example.',textZh:'補一個例子。',quote:transcript}};};
 lowConfidenceDirectory=await mkdtemp(join(tmpdir(),'coach-browser-low-confidence-'));
 ({server:lowConfidenceServer}=await createApplication({directory:lowConfidenceDirectory,languageModel:scripted,gradingRuns:3}));await new Promise(r=>lowConfidenceServer.listen(0,'127.0.0.1',r));
 await browser('open',`http://127.0.0.1:${lowConfidenceServer.address().port}`);
 await run(`
 await wait(()=>el('#capture')&&!el('#capture').disabled,'low-confidence app ready');
 fill('#jd','Build reliable Python APIs.\\nOperate Kubernetes services.');click('#capture');await wait(()=>el('#recommended-question'),'low-confidence question');
 click('#question-actions button');await wait(()=>el('#answer'),'low-confidence editor');
 fill('#answer','I would validate requests and test the failure path first.');click('#submit-answer');await wait(()=>el('#complete-practice'),'low-confidence feedback');
 const pane=el('#feedback-heading').closest('section'),card=d=>pane.querySelector('details.rate[data-note-id$="-'+d+'"]');
 const relevance=card('relevance');
 if(relevance.querySelector('.rate-num').textContent!=='2/4')throw Error('Low-confidence relevance lost its stored level: '+relevance.querySelector('.rate-num').textContent);
 const marks=relevance.querySelectorAll('.low-confidence');if(marks.length!==1)throw Error('Relevance needs exactly one low-confidence label, found '+marks.length);
 const mark=marks[0],zh=mark.querySelectorAll('[lang="zh-Hant"]'),en=mark.querySelectorAll('[lang="en"]'),sentence=mark.querySelectorAll('.low-confidence-text');
 if(zh.length!==1||!/\\p{Script=Han}/u.test(zh[0].textContent))throw Error('Low-confidence label needs one Traditional Chinese label');
 if(en.length!==1||!/^[A-Za-z][A-Za-z ,'-]*$/.test(en[0].textContent.trim()))throw Error('Low-confidence label needs one English label');
 if(zh[0].compareDocumentPosition(en[0])!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error('Chinese label must come before the English label');
 if(sentence.length!==1||(sentence[0].textContent.match(/[。.!?！？]/g)||[]).length!==1||!/[。.]$/.test(sentence[0].textContent.trim()))throw Error('Low-confidence label needs exactly one sentence: '+sentence[0]?.textContent);
 if(sentence[0].textContent.trim()!=='這一項評了 3 次，結果不一致；這個標記說的是評分本身不穩定，不是對你的評價。'||sentence[0].textContent.includes('中間值'))throw Error('Low-confidence sentence must not claim which value is shown: '+sentence[0].textContent);
 if(relevance.open||!mark.getClientRects().length||!sentence[0].getClientRects().length)throw Error('Low-confidence label and sentence must show on the collapsed card');
 for(const d of ['support','structure','englishExpression'])if(card(d).querySelector('.low-confidence'))throw Error(d+' is stable but shows a low-confidence label');
 if(document.querySelectorAll('.low-confidence').length!==1)throw Error('Only the relevance card may carry a low-confidence label');
 `);
 await shot('low-confidence-rating');
 // 能力變化 on three workspaces of its own: the 0064 demo seed served as the public
 // demo serves it, a fixture built from that seed that adds falling, flat and
 // not-yet-trending categories and one prompted answer, and a fresh workspace.
 // The not-yet-trending category rates each dimension differently (4, 3, 2, 1), so
 // a value looked up by category alone shows in the wrong cell.
 {
  const {readFile,writeFile}=await import('node:fs/promises'),{randomUUID}=await import('node:crypto'),{DemonstrationRatingModel}=await import('../src/demonstration-rating.js');
  const seed=JSON.parse(await readFile(new URL('../demo/seed/workspace.json',import.meta.url),'utf8'));
  const fixture=structuredClone(seed),seeded=Object.values(fixture.records).sort((a,b)=>Date.parse(a.attempts[0].submittedAt)-Date.parse(b.attempts[0].submittedAt));
  const clone=(record,category,level)=>{const copy=structuredClone(record);copy.id=randomUUID();copy.question={...copy.question,category};copy.attempts=copy.attempts.map(a=>({...a,id:randomUUID(),feedback:{...a.feedback,ratings:Object.fromEntries(Object.entries(a.feedback.ratings).map(([d,r])=>[d,{...r,level:level(r.level,d)}]))}}));fixture.records[copy.id]=copy;};
  seeded.forEach(record=>clone(record,'experience-depth',level=>5-level));
  seeded.slice(0,4).forEach(record=>clone(record,'technical-communication',()=>3));
  seeded.slice(0,2).forEach(record=>clone(record,'behavioral',(level,dimension)=>({relevance:4,support:3,structure:2,englishExpression:1})[dimension]));
  seeded[0].attempts[0].independence='prompted';
  // Two technical-communication answers carry a three-run consensus as src/grading.js
  // stores it: relevance low-confidence in both, support in one. Every level there is 3,
  // so the estimates stay 3.00 and only the low-confidence counts (2, 1, 0, 0) change.
  const consensus=low=>({configuredRuns:3,validRuns:3,method:'median',dimensions:Object.fromEntries(['relevance','support','structure','englishExpression'].map(d=>[d,low.includes(d)?{levels:[2,3,4],spread:2,lowConfidence:true}:{levels:[3,3,3],spread:0,lowConfidence:false}]))});
  const technical=Object.values(fixture.records).filter(record=>record.question.category==='technical-communication');
  technical[0].attempts[0].consensus=consensus(['relevance','support']);technical[1].attempts[0].consensus=consensus(['relevance']);
  const apps=[],directories=[];
  // failSkillModel wraps the real handler and answers GET /api/skill-model with a 500.
  const serve=async (data,{failSkillModel=false,...options}={})=>{const dir=await mkdtemp(join(tmpdir(),'coach-browser-skill-'));directories.push(dir);if(data)await writeFile(join(dir,'workspace.json'),JSON.stringify(data));const {server:real,handler}=await createApplication({directory:dir,...options});const app=failSkillModel?(await import('node:http')).createServer((req,res)=>{if(req.url.startsWith('/api/skill-model')){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Provider or storage operation failed; your saved work is retained. Retry.',retryable:true}));}else handler(req,res);}):real;apps.push(app);await new Promise(r=>app.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${app.address().port}`;};
  const openProgress=async url=>{await browser('open',url);await run(`await wait(()=>el('#capture')&&!el('#capture').disabled,'app ready');click('nav [data-view="progress"]');`);};
  try {
   await browser('set','viewport','1440','900');
   await openProgress(await serve(seed,{languageModel:new DemonstrationRatingModel(),deployment:{mode:'demo',temporary:true,expiresAfterSeconds:3600}}));
   await run(skillHelpers+`const view=await checkSkillModel('demo seed');if(!view.cells.some(c=>c.estimate!==null&&c.trend))throw Error('Demo seed shows no estimate with a trend mark');`);
   await openProgress(await serve(fixture,{languageModel:new DemonstrationRatingModel()}));
   await run(skillHelpers+`
   const view=await checkSkillModel('trend fixture');
   for(const trend of ['up','down','flat'])if(!view.cells.some(c=>c.trend===trend)||!el('#progress .skill-cell[data-trend="'+trend+'"]'))throw Error('Fixture does not show a '+trend+' trend');
   if(!view.cells.some(c=>c.estimate!==null&&c.trend===null))throw Error('Fixture has no estimate without a trend');
   if(!view.cells.some(c=>c.promptedCount===1)||!el('#progress .skill-prompted'))throw Error('Fixture shows no prompted count');
   const technicalRow=[...document.querySelectorAll('#progress .skill-row')].find(row=>row.querySelector('th[scope="row"]').textContent.trim()==='技術說明');
   const variedCounts=[...technicalRow.querySelectorAll('.skill-cell')].map(cell=>cell.querySelector('.skill-low-confidence')?.textContent.trim()??'');
   if(variedCounts.join('|')!=='其中 2 次評分不一致|其中 1 次評分不一致||')throw Error('技術說明 must show low-confidence counts 2, 1 and nothing for 0: '+variedCounts.join('|'));
   if(view.cells.filter(c=>c.lowConfidenceCount>0).length!==2||document.querySelectorAll('#progress .skill-low-confidence').length!==2)throw Error('Only the two low-confidence cells may show a count');
   const behavioralRow=[...document.querySelectorAll('#progress .skill-row')].find(row=>row.querySelector('th[scope="row"]').textContent.trim()==='行為與情境判斷');
   const perDimension=[...behavioralRow.querySelectorAll('.skill-cell')].map(cell=>cell.querySelector('.skill-estimate')?.textContent);
   if(perDimension.join()!=='4.00,3.00,2.00,1.00')throw Error('Each dimension cell must show its own estimate (4, 3, 2, 1): '+perDimension.join());
   `);
   await browser('set','viewport','390','844');
   await run(`const s=el('#progress .skill-model');if(!s||s.scrollWidth>s.clientWidth||document.documentElement.scrollWidth>innerWidth)throw Error('能力變化 overflows at 390 px with values: '+s?.scrollWidth+'/'+s?.clientWidth);`);
   await browser('set','viewport','1440','900');
   await openProgress(await serve(null));
   await run(skillHelpers+`
   await checkSkillModel('fresh workspace');
   if([...document.querySelectorAll('#progress .skill-cell')].some(cell=>cell.textContent.trim()!=='練習次數還不夠'))throw Error('A fresh workspace cell is not "練習次數還不夠"');
   if(document.querySelector('#progress .skill-model [lang="en"]')||/not enough practice/i.test(el('#progress .skill-model').textContent))throw Error('能力變化 still shows the English empty text');
   `);
   // A failed /api/skill-model must not blank 我的進步: the counts and Focus Point
   // groups still render, and the section says once that recent ratings did not load.
   await openProgress(await serve(seed,{failSkillModel:true}));
   await run(`
   await wait(()=>el('#progress .skill-model')&&el('#progress .progress-group'),'我的進步 with a failed 能力變化 request');
   const section=el('#progress .skill-model'),line=section.querySelector('[role="status"]');
   if([...document.querySelectorAll('#progress .stat-strip dt')].length!==4||!el('#progress .progress-group .progress-item'))throw Error('A failed 能力變化 request hid the counts or the Focus Points');
   if(section.querySelector('h2')?.textContent.trim()!=='能力變化')throw Error('A failed 能力變化 request lost its heading');
   if(!line||!/\\p{Script=Han}/u.test(line.textContent)||!line.textContent.includes('近期評分')||!line.getClientRects().length)throw Error('A failed 能力變化 request shows no visible unavailable line: '+section.textContent);
   if(section.querySelector('table,.skill-row,.skill-cell'))throw Error('A failed 能力變化 request rendered cells');
   if(section.compareDocumentPosition(el('#progress .progress-group'))!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error('The unavailable 能力變化 section is not above the Focus Point groups');
   if(el('#error').textContent)throw Error('A failed 能力變化 request raised the page error: '+el('#error').textContent);
   `);
  } finally {await leavePage();for(const app of apps)await closeServer(app);for(const dir of directories)await rm(dir,{recursive:true,force:true});}
 }
 // 合併相同的重點 (issue 0070): the section below 能力變化 asks for merge suggestions,
 // shows the stored proposal, and accepts, dismisses and undoes merges. Each workspace is
 // its own: the demo seed served as the public demo serves it, a prepared workspace with
 // a stored proposal, a fresh workspace, and the seed behind a scripted external model.
 {
  const {readFile,writeFile}=await import('node:fs/promises'),{DemonstrationRatingModel}=await import('../src/demonstration-rating.js');
  const seed=JSON.parse(await readFile(new URL('../demo/seed/workspace.json',import.meta.url),'utf8'));
  const apps=[],directories=[];
  const serve=async(data,options={})=>{const dir=await mkdtemp(join(tmpdir(),'coach-browser-merge-'));directories.push(dir);if(data)await writeFile(join(dir,'workspace.json'),JSON.stringify(data));const {server:app}=await createApplication({directory:dir,...options});apps.push(app);await new Promise(r=>app.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${app.address().port}`;};
  const openProgress=async url=>{await browser('open',url);await run(`await wait(()=>el('#capture')&&!el('#capture').disabled,'app ready');click('nav [data-view="progress"]');await wait(()=>el('#progress .focus-merge'),'合併相同的重點 section');`);};
  const mergeHelpers=`
  const section=()=>el('#progress .focus-merge');
  const suggestButton=()=>[...section().querySelectorAll('button')].find(b=>b.textContent.trim()==='找出意思相同的重點');
  const suggestions=()=>[...section().querySelectorAll('.merge-suggestion')];
  const pairTexts=node=>[...node.querySelectorAll('.merge-text')].map(n=>n.textContent);
  const action=(node,text)=>[...node.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
  const cards=()=>[...document.querySelectorAll('#progress .progress-item')];
  const status=()=>section().querySelector('[role="status"]');
  const progress=()=>fetch('/api/progress').then(r=>r.json());
  // A slow machine: each animation frame runs 300 ms late. Returns the undo, which also
  // drops frames still waiting so none runs after the test moved on.
  const slowFrames=()=>{
   const realFrame=window.requestAnimationFrame.bind(window),realCancel=window.cancelAnimationFrame.bind(window),timers=new Map();let next=0;
   window.requestAnimationFrame=callback=>{const id=++next;timers.set(id,setTimeout(()=>{timers.delete(id);realFrame(callback);},300));return id;};
   window.cancelAnimationFrame=id=>{clearTimeout(timers.get(id));timers.delete(id);};
   return ()=>{for(const timer of timers.values())clearTimeout(timer);timers.clear();window.requestAnimationFrame=realFrame;window.cancelAnimationFrame=realCancel;};
  };
  const checkWording=label=>{
   const text=section().textContent;
   if(/\\d\\s*[%％]/.test(text))throw Error(label+': 合併相同的重點 shows a percentage: '+text);
   const banned=['整體','平均','總分','準備度','相似度','分數','overall','average','score','similarity'].filter(word=>text.toLowerCase().includes(word));
   if(banned.length)throw Error(label+': 合併相同的重點 uses score wording: '+banned.join());
  };
  `;
  try {
   await browser('set','viewport','1440','900');
   // The demo seed holds one paraphrase pair; the demonstration rule finds it.
   await openProgress(await serve(seed,{languageModel:new DemonstrationRatingModel(),deployment:{mode:'demo',temporary:true,expiresAfterSeconds:3600}}));
   await run(mergeHelpers+`
   const s=section();
   if(document.querySelectorAll('#progress .focus-merge').length!==1)throw Error('Expected one 合併相同的重點 section');
   if(s.querySelector('h2')?.textContent.trim()!=='合併相同的重點')throw Error('Section is not headed 合併相同的重點');
   if(el('#progress .skill-model').compareDocumentPosition(s)!==Node.DOCUMENT_POSITION_FOLLOWING||s.compareDocumentPosition(el('#progress .progress-group'))!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error('合併相同的重點 is not between 能力變化 and the Focus Point groups');
   if(!s.textContent.includes('取消'))throw Error('The lead does not say a merge can be undone');
   if(!s.textContent.includes('示範規則')||!s.textContent.includes('公開示範服務'))throw Error('A demonstration provider is not named with its demonstration rule: '+s.textContent);
   if(s.textContent.includes('逐字稿'))throw Error('A demonstration provider shows the outbound wording');
   if(suggestions().length)throw Error('A suggestion is shown before any was asked for');
   if(!suggestButton()||suggestButton().disabled)throw Error('找出意思相同的重點 is missing or disabled with six Focus Points');
   checkWording('before suggesting');
   click(suggestButton());await wait(()=>suggestions().length,'one suggestion on the demo seed');
   if(suggestions().length!==1)throw Error('Expected exactly one suggestion on the demo seed, got '+suggestions().length);
   const shown=pairTexts(suggestions()[0]);
   if(shown.slice().sort().join('|')!==['先說結論，再補充理由','先講結論，再補充理由'].sort().join('|'))throw Error('The suggestion does not show both texts in full: '+shown.join('|'));
   const proposal=(await fetch('/api/workspace').then(r=>r.json())).focusMergeProposal,stored=proposal.suggestions[0];
   const zh=suggestions()[0].querySelector('.merge-why'),en=suggestions()[0].querySelector('.merge-why-en[lang="en"]');
   if(zh?.textContent!==stored.reasonZh||en?.textContent!==stored.reason)throw Error('The suggestion does not show reasonZh then reason in English');
   if(zh.compareDocumentPosition(en)!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error('The Chinese reason must come before the English one');
   checkWording('demo seed suggestion');
   const focusInPage=label=>wait(()=>document.activeElement&&document.activeElement!==document.body&&document.activeElement.isConnected&&el('#progress').contains(document.activeElement),label+': focus is lost');
   const pair=pairTexts(suggestions()[0]);
   for(const text of ['合併']){const control=action(suggestions()[0],text),name=control?.getAttribute('aria-label')||'';if(!control||!name.startsWith(text)||!pair.every(t=>name.includes(t)))throw Error(text+' is missing or its accessible name does not name the pair: '+name);}
   // 合併: the two cards become one recurring card that lists both wordings.
   const before=JSON.stringify(await progress()),cardsBefore=cards().length;
   click(action(suggestions()[0],'合併'));await wait(()=>!suggestions().length&&cards().length===cardsBefore-1,'合併 turns two cards into one');
   const merged=(await progress()).find(item=>item.members),card=el('#progress .progress-item[data-progress-id="'+CSS.escape(merged.id)+'"]');
   const wordings=[...card.querySelectorAll('.pi-members li')].map(n=>n.textContent);
   if(wordings.slice().sort().join('|')!==pair.slice().sort().join('|'))throw Error('The merged card does not list both wordings: '+wordings.join('|'));
   if(!card.querySelector('.pi-members').textContent.includes('2 種說法'))throw Error('The merged card does not say how many wordings it combines');
   if(card.closest('section').getAttribute('aria-labelledby')!=='progress-recurring'||!card.classList.contains('is-active'))throw Error('The merged card is not a recurring card');
   const totals=[...document.querySelectorAll('#progress .stat-strip dd')].reduce((sum,n)=>sum+Number(n.textContent),0);
   if(totals!==(await progress()).length)throw Error('Stat strip totals do not match /api/progress after 合併');
   await focusInPage('after 合併');await wait(()=>status().textContent.trim(),'合併 is announced');
   // 取消合併 restores both cards and exactly the progress body from before the merge.
   const undo=action(card,'取消合併'),undoName=undo?.getAttribute('aria-label')||'';
   if(!undo||!undoName.startsWith('取消合併')||!undoName.includes(merged.focusPoint))throw Error('取消合併 is missing or does not name its card: '+undoName);
   click(undo);await wait(()=>cards().length===cardsBefore,'取消合併 restores the two cards');
   if(JSON.stringify(await progress())!==before)throw Error('/api/progress after 取消合併 differs from before the merge');
   await focusInPage('after 取消合併');await wait(()=>status().textContent.trim(),'取消合併 is announced');
   checkWording('after 取消合併');
   window.__mergeBefore=before;suggestButton().focus();
   `);
   // Keyboard: Enter asks again, Space presses 不合併, Enter presses 合併, Space presses 取消合併.
   await browser('press','Enter');
   await run(mergeHelpers+`
   await wait(()=>suggestions().length===1,'Enter on 找出意思相同的重點 offers the pair after an unmerge');
   const control=action(suggestions()[0],'不合併'),name=control?.getAttribute('aria-label')||'',pair=pairTexts(suggestions()[0]);
   if(!control||!name.startsWith('不合併')||!pair.every(t=>name.includes(t)))throw Error('不合併 is missing or its accessible name does not name the pair: '+name);
   control.focus();
   `);
   await browser('press','Space');
   await run(mergeHelpers+`
   await wait(()=>!suggestions().length,'Space on 不合併 removes the suggestion');
   if(JSON.stringify(await progress())!==window.__mergeBefore)throw Error('不合併 changed /api/progress');
   if(!section().textContent.includes('可能會再出現'))throw Error('After 不合併 the page does not say dismissed pairs may return: '+section().textContent);
   await wait(()=>document.activeElement!==document.body&&el('#progress').contains(document.activeElement),'focus after 不合併');
   await wait(()=>status().textContent.trim(),'不合併 is announced');
   checkWording('after 不合併');
   click(suggestButton());await wait(()=>suggestions().length===1,'the dismissed pair is offered again');
   if(pairTexts(suggestions()[0]).slice().sort().join('|')!==['先說結論，再補充理由','先講結論，再補充理由'].sort().join('|'))throw Error('Asking again does not offer the dismissed pair');
   // A suggestion that is no longer in the stored proposal (409) is reloaded away and said so.
   const stale=suggestions()[0].dataset.suggestionId;
   await fetch('/api/focus-merges/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'dismiss',suggestionId:stale})});
   click(action(suggestions()[0],'合併'));await wait(()=>!suggestions().length&&status().textContent.includes('不能使用'),'a stale suggestion is reloaded and said to be unavailable');
   if(JSON.stringify(await progress())!==window.__mergeBefore)throw Error('A stale 合併 changed /api/progress');
   await wait(()=>document.activeElement!==document.body&&el('#progress').contains(document.activeElement),'focus after a stale suggestion');
   click(suggestButton());await wait(()=>suggestions().length===1,'the pair is offered after a stale suggestion');
   action(suggestions()[0],'合併').focus();
   `);
   await browser('press','Enter');
   await run(mergeHelpers+`
   await wait(()=>!suggestions().length&&el('#progress [data-merge-action="unmerge"]'),'Enter on 合併 merges');
   await wait(()=>document.activeElement?.dataset?.mergeAction==='unmerge','after 合併 focus is on the merged card');
   `);
   await browser('press','Space');
   await run(mergeHelpers+`
   await wait(()=>!el('#progress [data-merge-action="unmerge"]')&&cards().length===6,'Space on 取消合併 unmerges');
   if(JSON.stringify(await progress())!==window.__mergeBefore)throw Error('取消合併 by keyboard did not restore /api/progress');
   `);
   // Pending: the button is disabled with a status, a second press starts nothing, and a
   // return to 我的進步 shows a running request but never one that has ended.
   await run(mergeHelpers+`
   const realFetch=window.fetch.bind(window);let calls=0,release,done;const gate=new Promise(r=>{release=r;});
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){calls++;await gate;done=realFetch(...a);return done;}return realFetch(...a);};
   suggestButton().focus();click(suggestButton());await wait(()=>calls===1,'suggestion request started');
   await wait(()=>suggestButton().disabled&&status().textContent.includes('正在'),'pending: the button is disabled and a status is shown');
   await new Promise(r=>setTimeout(r,100));
   if(document.activeElement===document.body||!section().contains(document.activeElement))throw Error('While the run is pending focus is lost: '+document.activeElement?.tagName);
   suggestButton().click();suggestButton().dispatchEvent(new MouseEvent('click',{bubbles:true}));
   section().dataset.drawn='before';click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left 我的進步 while pending');
   click('nav [data-view="progress"]');await wait(()=>section()&&!section().dataset.drawn,'back to 我的進步 while pending');
   if(!suggestButton().disabled||!status().textContent.includes('正在'))throw Error('A request still running is not shown as running on return');
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left 我的進步 again');
   release();await wait(()=>done,'request released');await done;await new Promise(r=>setTimeout(r,200));
   section().dataset.drawn='before';click('nav [data-view="progress"]');await wait(()=>section()&&!section().dataset.drawn&&suggestions().length===1,'back after the request ended');
   if(suggestButton().disabled||status().textContent.includes('正在'))throw Error('A stale pending state is shown after the request ended');
   if(calls!==1)throw Error('A second press started a second suggestion request: '+calls);
   window.fetch=realFetch;
   // A 400 on 不合併 (the server refuses the suggestion id) is handled like a 409: the
   // proposal is read again and the page says the suggestion is no longer available.
   const passFetch=window.fetch.bind(window);let malformed=true;
   window.fetch=async(path,options)=>{if(malformed&&String(path).endsWith('/api/focus-merges/decide')){malformed=false;options={...options,body:JSON.stringify({...JSON.parse(options.body),suggestionId:'a"b'})};}return passFetch(path,options);};
   section().dataset.drawn='before';click(action(suggestions()[0],'不合併'));
   await wait(()=>!section().dataset.drawn&&status().textContent.includes('不能使用'),'a 400 on 不合併 reloads the proposal and says so');
   window.fetch=passFetch;
   if(el('#error').textContent)throw Error('A refused suggestion raised the page error: '+el('#error').textContent);
   await wait(()=>document.activeElement!==document.body&&el('#progress').contains(document.activeElement),'focus after a refused suggestion');
   `);
   // A learner who moves focus out of the section while a run is pending (here to 練習紀錄)
   // keeps it there when the run ends, whether the run succeeds or fails.
   await run(mergeHelpers+`
   const realFetch=window.fetch.bind(window);let release,started=false,fail=false;
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){started=true;await new Promise(r=>{release=r;});const response=await realFetch(...a);return fail?new Response(JSON.stringify({error:'synthetic lost response'}),{status:503,headers:{'Content-Type':'application/json'}}):response;}return realFetch(...a);};
   const elsewhere=el('nav [data-view="history"]');
   for(const outcome of ['success','failure']){
    fail=outcome==='failure';started=false;
    suggestButton().focus();click(suggestButton());await wait(()=>started&&status().classList.contains('is-pending'),outcome+': a run is pending');
    elsewhere.focus();section().dataset.drawn='before';release();
    await wait(()=>!section().dataset.drawn&&!status().classList.contains('is-pending')&&status().textContent.trim(),outcome+': the run ended and is announced');
    await new Promise(r=>setTimeout(r,300));
    if(document.activeElement!==elsewhere)throw Error(outcome+': the end of a run moved focus from 練習紀錄 to '+(document.activeElement?.getAttribute('aria-label')||document.activeElement?.textContent?.trim()||document.activeElement?.tagName));
   }
   window.fetch=realFetch;
   // On a slow machine the frame that moves focus after a run comes late. A keyboard
   // learner who has already focused 合併 by then keeps it, so Enter merges the pair.
   window.__slowFrames=slowFrames();
   document.activeElement.blur();section().dataset.drawn='before';click(suggestButton());
   await wait(()=>!section().dataset.drawn&&suggestions().length===1&&!status().classList.contains('is-pending'),'suggestions on a slow machine');
   action(suggestions()[0],'合併').focus();await new Promise(r=>setTimeout(r,500));
   if(document.activeElement!==action(suggestions()[0],'合併'))throw Error('A late frame moved focus from 合併 to '+(document.activeElement?.textContent?.trim()||document.activeElement?.tagName));
   `);
   await browser('press','Enter');
   await run(mergeHelpers+`
   await wait(()=>!suggestions().length&&el('#progress [data-merge-action="unmerge"]'),'Enter on 合併 merges on a slow machine');
   window.__slowFrames();
   // The status line that takes focus during a run is scrolled into view when the find
   // button sits at the bottom of the window, and the page does not move when it is visible.
   const realFetch=window.fetch.bind(window);let release,started=false;
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){started=true;await new Promise(r=>{release=r;});}return realFetch(...a);};
   for(const place of ['bottom','middle']){
    started=false;suggestButton().scrollIntoView({block:place==='bottom'?'end':'center',behavior:'instant'});await new Promise(r=>setTimeout(r,100));
    const top=section().getBoundingClientRect().top;
    suggestButton().focus({preventScroll:true});click(suggestButton());await wait(()=>started&&document.activeElement===status(),place+': the status line takes focus');
    await new Promise(r=>setTimeout(r,300));
    const box=status().getBoundingClientRect();
    if(box.top<0||box.bottom>innerHeight)throw Error(place+': the focused status line is outside the window: '+Math.round(box.top)+'–'+Math.round(box.bottom)+' of '+innerHeight);
    if(place==='middle'&&Math.abs(section().getBoundingClientRect().top-top)>1)throw Error('The page moved although the status line was visible: '+top+' → '+section().getBoundingClientRect().top);
    release();await wait(()=>!status().classList.contains('is-pending'),place+': the run ends');
   }
   window.fetch=realFetch;
   // A redraw that throws after it drew a fresh section (a malformed card further down):
   // the status line that held focus is gone, so focus goes to the find button.
   let armed=false,broke=false;
   window.fetch=async(...a)=>{const path=String(a[0]);if(path.endsWith('/api/focus-merges/suggest'))armed=true;else if(armed&&!broke&&path.endsWith('/api/progress')){broke=true;const items=await realFetch(...a).then(r=>r.json());items[0].members='malformed';return new Response(JSON.stringify(items),{headers:{'Content-Type':'application/json'}});}return realFetch(...a);};
   suggestButton().focus();click(suggestButton());await wait(()=>broke&&el('#error').textContent,'a redraw that throws after drawing the section');
   await new Promise(r=>setTimeout(r,200));
   window.fetch=realFetch;
   if(document.activeElement!==suggestButton())throw Error('After a redraw that threw focus is on '+(document.activeElement===document.body?'the page body':document.activeElement?.tagName)+', not the find button');
   `);
   // Fewer than two Focus Points: the button is disabled with a one-line reason.
   await openProgress(await serve(null));
   await run(mergeHelpers+`
   const reason=section().querySelector('.merge-unavailable');
   if(!suggestButton().disabled||!reason||!reason.getClientRects().length||!/\\p{Script=Han}/u.test(reason.textContent))throw Error('A fresh workspace does not disable 找出意思相同的重點 with a visible reason');
   if(suggestButton().getAttribute('aria-describedby')!==reason.id)throw Error('The disabled button is not described by its reason');
   if(suggestions().length||section().querySelector('.merge-empty'))throw Error('A fresh workspace shows a suggestion or the no-suggestion line');
   if(!section().textContent.includes('本機示範服務'))throw Error('A local demonstration provider is not named');
   checkWording('fresh workspace');
   `);
   // A scripted external model (in process, never a real provider): the outbound line
   // names it, and a rate limit or invalid output (twice, so the one validation retry is
   // spent) fails the request with the page error and a retry, keeping the previous proposal.
   const {AppError}=await import('../src/domain.js'),{progressView}=await import('../src/progress.js');
   const seedId=text=>progressView(seed).find(item=>item.focusPoint===text).id,pairIds=[seedId('先說結論，再補充理由'),seedId('先講結論，再補充理由')];
   const scriptedOutputs=[
    {suggestions:[{ids:pairIds,reason:'Both ask to state the conclusion first and then the reasons.',reasonZh:'兩者都是先講結論，再補上理由。'}]},
    ()=>{throw new AppError('Provider rate limit; retry later',429);},
    {suggestions:'not a list'},{suggestions:'not a list'},
    {suggestions:[{ids:pairIds,reason:'Both put the conclusion before the reasons.',reasonZh:'兩者都把結論放在理由前面。'}]}
   ];
   // After the scripted outputs: one call held until the test releases it, then the pair.
   let releaseHeld;const held=new Promise(r=>{releaseHeld=r;}),settledOutput={suggestions:[{ids:pairIds,reason:'Both lead with the conclusion.',reasonZh:'兩者都先講結論。'}]};
   scriptedOutputs.push(()=>held.then(()=>structuredClone(settledOutput)));
   class ScriptedExternalModel extends FakeLanguageModel{name='Scripted external model / browser test';external=true;async json(){const next=scriptedOutputs.length?scriptedOutputs.shift():settledOutput;return typeof next==='function'?next():structuredClone(next);}}
   await openProgress(await serve(seed,{languageModel:new ScriptedExternalModel()}));
   await run(mergeHelpers+`
   const providers=await fetch('/api/providers').then(r=>r.json()),name=providers.languageModel.name;
   if(!providers.languageModel.external||!providers.languageModel.outbound.some(entry=>entry.startsWith('Focus Point texts and their question categories (no answers or transcripts)')))throw Error('/api/providers does not list the merge outbound entry');
   const line=section().querySelector('[role="note"]')?.textContent||'';
   if(!line.includes(name)||!line.includes('練習重點的文字')||!line.includes('題型類別')||!line.includes('不會傳送你的回答或逐字稿'))throw Error('The outbound line does not match the provider entry: '+line);
   if(section().textContent.includes('示範'))throw Error('An external provider shows demonstration wording: '+section().textContent);
   click(suggestButton());await wait(()=>suggestions().length===1&&!el('#error').textContent,'scripted external suggestion');
   const previous=pairTexts(suggestions()[0]).join('|'),previousReason=suggestions()[0].querySelector('.merge-why-en').textContent;
   const failed=async label=>{
    await wait(()=>el('#error').textContent&&!status().classList.contains('is-pending')&&section().querySelector('.merge-retry'),label+': error with a retry');
    if(!/\\p{Script=Han}/u.test(el('#error').textContent))throw Error(label+': the page error is not shown in Chinese: '+el('#error').textContent);
    if(suggestions().length!==1||pairTexts(suggestions()[0]).join('|')!==previous||suggestions()[0].querySelector('.merge-why-en').textContent!==previousReason)throw Error(label+': the previous proposal is not kept');
    await wait(()=>status().textContent.trim(),label+': the failure is not announced');
    await wait(()=>document.activeElement===section().querySelector('.merge-retry'),label+': focus is not on the retry');
    checkWording(label);
   };
   click(suggestButton());await failed('rate limit');
   click(section().querySelector('.merge-retry'));await failed('invalid output');
   click(section().querySelector('.merge-retry'));await wait(()=>!el('#error').textContent&&!status().classList.contains('is-pending')&&!section().querySelector('.merge-retry')&&suggestions()[0]?.querySelector('.merge-why-en').textContent==='Both put the conclusion before the reasons.','retry after failures succeeds');
   // Settings names what a merge suggestion sends, in Chinese, not the generic line.
   click('nav [data-view="settings"]');await wait(()=>el('#provider-settings .flow-list'),'settings disclosure');
   const sent=[...document.querySelectorAll('#provider-settings .flow-list li')].map(li=>li.textContent);
   if(!sent.includes('找出意思相同的練習重點時，傳送練習重點的文字與題型類別；不傳送你的回答或逐字稿'))throw Error('Settings does not name what a merge suggestion sends: '+sent.join(' | '));
   // A run started elsewhere (another tab, or before a reload) is still pending: this
   // page's press is refused, and the page says the search is still running.
   click('nav [data-view="progress"]');await wait(()=>section()&&el('#progress .stat-strip'),'back to 我的進步');
   window.__otherTab=fetch('/api/focus-merges/suggest',{method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':'other-tab-0070-0001'},body:'{}'});
   for(let i=0;i<200&&!(await fetch('/api/operations').then(r=>r.json())).some(o=>o.kind==='focus-merge'&&o.state==='pending');i++)await new Promise(r=>setTimeout(r,25));
   click(suggestButton());await wait(()=>el('#error').textContent&&section().querySelector('.merge-retry')&&!status().classList.contains('is-pending'),'a run pending elsewhere refuses this press');
   if(!el('#error').textContent.includes('仍在進行')||!el('#error').textContent.includes('找出意思相同的重點')||el('#error').textContent.includes('這筆練習'))throw Error('A pending run elsewhere is not named for this feature: '+el('#error').textContent);
   `);
   releaseHeld();
   await run(mergeHelpers+`
   await window.__otherTab;
   click(suggestButton());await wait(()=>!el('#error').textContent&&!section().querySelector('.merge-retry')&&!status().classList.contains('is-pending'),'a press after the other run ended succeeds');
   // A response lost on the way (the run succeeded) and then replaced by a newer run: the
   // retry replays an expired result, the page says to press again, and the next press is a fresh run.
   const realFetch=window.fetch.bind(window);let hide=true;
   window.fetch=async(...a)=>{const response=await realFetch(...a);if(hide&&String(a[0]).endsWith('/api/focus-merges/suggest')){hide=false;return new Response(JSON.stringify({error:'synthetic lost response'}),{status:503,headers:{'Content-Type':'application/json'}});}return response;};
   click(suggestButton());await wait(()=>el('#error').textContent&&section().querySelector('.merge-retry')&&!status().classList.contains('is-pending'),'a lost response is shown as a failure');
   window.fetch=realFetch;
   await fetch('/api/focus-merges/suggest',{method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':'other-tab-0070-0002'},body:'{}'});
   click(section().querySelector('.merge-retry'));await wait(()=>el('#error').textContent.includes('再按一次')&&!status().classList.contains('is-pending'),'an expired replay asks for a fresh press: '+el('#error').textContent);
   // The message names the find button, so that is the control on the page: no 重試.
   await wait(()=>status().textContent.trim(),'an expired replay is announced');
   if(section().querySelector('.merge-retry')||suggestButton().disabled||status().textContent.includes('重試'))throw Error('After an expired replay the page offers 重試 instead of the find button: '+status().textContent);
   await wait(()=>document.activeElement===suggestButton(),'after an expired replay focus is on the find button');
   click(suggestButton());await wait(()=>!el('#error').textContent&&!section().querySelector('.merge-retry')&&!status().classList.contains('is-pending'),'the next press starts a fresh run');
   `);
   // A failed first run, with no proposal stored: the status does not claim earlier
   // suggestions are kept, since none are shown.
   let holdLimited=null,releaseLimited;
   class LimitedExternalModel extends FakeLanguageModel{name='Rate-limited external model / browser test';external=true;async json(){if(holdLimited)await holdLimited;throw new AppError('Provider rate limit; retry later',429);}}
   await openProgress(await serve(seed,{languageModel:new LimitedExternalModel()}));
   await run(mergeHelpers+`
   click(suggestButton());await wait(()=>el('#error').textContent&&section().querySelector('.merge-retry')&&status().textContent.trim(),'a failed first run');
   if(suggestions().length||status().textContent.includes('先前')||!status().textContent.includes('重試'))throw Error('A failed first run claims kept suggestions or offers no retry: '+status().textContent);
   `);
   // A failure that arrives after the learner left 我的進步 is not painted on another page;
   // it is shown when they return.
   holdLimited=new Promise(r=>{releaseLimited=r;});
   await run(mergeHelpers+`
   click(section().querySelector('.merge-retry'));
   for(let i=0;i<200&&!(await fetch('/api/operations').then(r=>r.json())).some(o=>o.kind==='focus-merge'&&o.state==='pending');i++)await new Promise(r=>setTimeout(r,25));
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left 我的進步 before the failure');
   `);
   releaseLimited();holdLimited=null;
   await run(mergeHelpers+`
   for(let i=0;i<200&&(await fetch('/api/operations').then(r=>r.json())).some(o=>o.kind==='focus-merge'&&o.state==='pending');i++)await new Promise(r=>setTimeout(r,25));
   await new Promise(r=>setTimeout(r,300));
   if(el('#error').textContent)throw Error('A late merge failure is painted on another page: '+el('#error').textContent);
   click('nav [data-view="progress"]');await wait(()=>section()?.querySelector('.merge-retry')&&el('#error').textContent&&status().textContent.includes('重試'),'the late failure is shown on return');
   // Leaving 我的進步 clears the error this section put there, and only that error, so a
   // return shows a clean section with the find button.
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left 我的進步 after the failure was shown');
   if(el('#error').textContent)throw Error('The merge error stays after leaving 我的進步: '+el('#error').textContent);
   section().dataset.drawn='before';click('nav [data-view="progress"]');await wait(()=>section()&&!section().dataset.drawn,'back after the failure was shown');
   if(el('#error').textContent||section().querySelector('.merge-retry')||suggestButton().disabled)throw Error('Returning after a shown failure does not show a clean section');
   el('#error').textContent='另一個功能的錯誤';click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left 我的進步 with another error');
   if(el('#error').textContent!=='另一個功能的錯誤')throw Error('Leaving 我的進步 cleared an error it did not set');
   el('#error').textContent='';click('nav [data-view="progress"]');await wait(()=>el('#progress-view').classList.contains('active')&&section()&&!section().dataset.drawn,'back to 我的進步');
   // A redraw that fails after a finished run does not leave the section on 正在….
   const realFetch=window.fetch.bind(window);let armed=false,broke=false;
   window.fetch=async(...a)=>{const path=String(a[0]);if(path.endsWith('/api/focus-merges/suggest'))armed=true;else if(armed&&!broke&&path.endsWith('/api/progress')){broke=true;return new Response(JSON.stringify({error:'synthetic progress failure'}),{status:500,headers:{'Content-Type':'application/json'}});}return realFetch(...a);};
   click(suggestButton());await wait(()=>broke&&!status().classList.contains('is-pending')&&!suggestButton().disabled&&el('#error').textContent,'a failed redraw does not leave the section pending');
   window.fetch=realFetch;
   // Pressed from the keyboard, the run moved focus to its status line; when the redraw
   // fails that line is empty again, so focus returns to the find button.
   const passFetch=window.fetch.bind(window);let armedAgain=false,brokeAgain=false;
   window.fetch=async(...a)=>{const path=String(a[0]);if(path.endsWith('/api/focus-merges/suggest'))armedAgain=true;else if(armedAgain&&!brokeAgain&&path.endsWith('/api/progress')){brokeAgain=true;return new Response(JSON.stringify({error:'synthetic progress failure'}),{status:500,headers:{'Content-Type':'application/json'}});}return passFetch(...a);};
   suggestButton().focus();click(suggestButton());await wait(()=>brokeAgain&&!status().classList.contains('is-pending')&&!suggestButton().disabled,'a second failed redraw');
   await new Promise(r=>setTimeout(r,100));
   window.fetch=passFetch;
   if(document.activeElement!==suggestButton())throw Error('After a failed redraw focus stays on '+(document.activeElement===status()?'the empty status line':document.activeElement?.tagName)+', not the find button');
   `);
   // The operations tray already holds two failed cards and gains the pending run's row
   // about a second after the press, which pushes the page down: the focused status line,
   // pressed with the find button at the bottom edge of the window, stays in the window.
   await run(mergeHelpers+`
   // Two runs from another tab fail too, so the tray holds two failed cards besides this page's run.
   for(const id of ['other-tab-0070-0003','other-tab-0070-0004'])await fetch('/api/focus-merges/suggest',{method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':id},body:'{}'});
   `);
   holdLimited=new Promise(r=>{releaseLimited=r;});
   await run(mergeHelpers+`
   el('#error').textContent='';
   await wait(()=>document.querySelectorAll('#operations .operation-card.op-failed').length===2&&!document.querySelector('#operations .op-pending'),'two failed cards in the operations tray');
   suggestButton().scrollIntoView({block:'end',behavior:'instant'});await new Promise(r=>setTimeout(r,100));
   suggestButton().focus({preventScroll:true});click(suggestButton());
   await wait(()=>document.querySelector('#operations .op-pending'),'the tray shows the pending run');
   await new Promise(r=>setTimeout(r,1500));
   const box=status().getBoundingClientRect();
   if(document.activeElement!==status()||box.top<0||box.bottom>innerHeight)throw Error('After the tray grew the focused status line is outside the window: '+Math.round(box.top)+'–'+Math.round(box.bottom)+' of '+innerHeight);
   `);
   releaseLimited();holdLimited=null;
   await run(mergeHelpers+`
   await wait(()=>!status().classList.contains('is-pending')&&section().querySelector('.merge-retry'),'the held run fails');
   `);
   // Deleting all data while a run is pending: the cancelled run's failure, its 重試 and its
   // pending state belong to the old workspace and never show on the new one.
   holdLimited=new Promise(r=>{releaseLimited=r;});
   await run(mergeHelpers+`
   click(suggestButton());
   for(let i=0;i<200&&!(await fetch('/api/operations').then(r=>r.json())).some(o=>o.kind==='focus-merge'&&o.state==='pending');i++)await new Promise(r=>setTimeout(r,25));
   click('nav [data-view="settings"]');await wait(()=>el('#delete-all'),'settings for deleting all data');
   fill('#delete-all','DELETE ALL LOCAL DATA');click(btn('刪除全部本機資料'));await wait(()=>el('#home-view').classList.contains('active')&&el('#notice').textContent.includes('已刪除'),'all data deleted during a merge run');
   `);
   releaseLimited();holdLimited=null;
   await run(mergeHelpers+`
   for(let i=0;i<200&&(await fetch('/api/operations').then(r=>r.json())).some(o=>o.kind==='focus-merge'&&o.state==='pending');i++)await new Promise(r=>setTimeout(r,25));
   await new Promise(r=>setTimeout(r,300));
   click('nav [data-view="progress"]');await wait(()=>section()&&el('#progress > .empty'),'我的進步 on the new workspace');
   if(el('#error').textContent||section().querySelector('.merge-retry')||status().textContent.trim()||status().classList.contains('is-pending'))throw Error('A merge error, retry or pending state from before the deletion shows on the new workspace: '+el('#error').textContent+' / '+status().textContent);
   if(!suggestButton().disabled||!section().querySelector('.merge-unavailable'))throw Error('The new workspace does not show the fewer-than-two state');
   `);
   // Two stored suggestions on a slow machine: after 不合併 the next suggestion's 合併 is
   // due to take focus, but a press of the find button before that frame starts a run whose
   // status line keeps focus; the older focus move is dropped.
   const twoSuggestions=structuredClone(seed),twoId=text=>progressView(twoSuggestions).find(item=>item.focusPoint===text).id;
   twoSuggestions.focusMergeProposal={id:'proposal-0070-two',source:'model',createdAt:'2026-12-01T00:00:00.000Z',suggestions:[
    {suggestionId:'suggestion-0070-first',ids:[twoId('先說結論，再補充理由'),twoId('先講結論，再補充理由')],reason:'Both lead with the conclusion.',reasonZh:'兩者都先講結論。'},
    {suggestionId:'suggestion-0070-second',ids:[twoId('補上一個具體的驗證結果與數字'),twoId('把回答延伸成完整的情境、行動與結果')],reason:'Both ask for a fuller answer.',reasonZh:'兩者都要求回答更完整。'}]};
   await openProgress(await serve(twoSuggestions,{languageModel:new DemonstrationRatingModel()}));
   await run(mergeHelpers+`
   await wait(()=>suggestions().length===2,'two stored suggestions');
   const realFetch=window.fetch.bind(window);let release,started=false;
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){started=true;await new Promise(r=>{release=r;});}return realFetch(...a);};
   const undo=slowFrames();
   action(suggestions()[0],'不合併').focus();click(action(suggestions()[0],'不合併'));
   await wait(()=>suggestions().length===1,'不合併 on the first of two suggestions');
   suggestButton().focus();click(suggestButton());await wait(()=>started&&status().classList.contains('is-pending'),'a run pressed before the late frame');
   await new Promise(r=>setTimeout(r,500));
   if(document.activeElement!==status())throw Error('A late frame from 不合併 took focus from the pending status line to '+(document.activeElement?.getAttribute('aria-label')||document.activeElement?.tagName));
   release();await wait(()=>!status().classList.contains('is-pending'),'the run ends');
   undo();window.fetch=realFetch;
   // 合併, 取消合併 and 不合併 pressed while a run is pending: the status line keeps saying
   // the run is pending, and never shows a decision with the pending spinner.
   await wait(()=>suggestions().length,'a suggestion to decide while a run is pending');
   let releaseRun,running=false;
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){running=true;await new Promise(r=>{releaseRun=r;});}return realFetch(...a);};
   click(suggestButton());await wait(()=>running&&status().classList.contains('is-pending'),'a run to decide during');
   const stillPending=async label=>{
    await new Promise(r=>setTimeout(r,300));
    if(!status().classList.contains('is-pending')||!status().textContent.includes('正在找出意思相同的重點'))throw Error(label+' during a pending run replaced the pending status with: '+status().textContent);
   };
   click(action(suggestions()[0],'合併'));await wait(()=>el('#progress [data-merge-action="unmerge"]'),'合併 during a pending run');
   await stillPending('合併');
   click(el('#progress [data-merge-action="unmerge"]'));await wait(()=>!el('#progress [data-merge-action="unmerge"]'),'取消合併 during a pending run');
   await stillPending('取消合併');
   const count=suggestions().length;
   if(count){click(action(suggestions()[0],'不合併'));await wait(()=>suggestions().length===count-1,'不合併 during a pending run');await stillPending('不合併');}
   releaseRun();await wait(()=>!status().classList.contains('is-pending')&&status().textContent.trim(),'the run ends and is announced');
   window.fetch=realFetch;
   // An expired replay that leaves fewer than two unresolved Focus Points: the find button
   // is disabled, so neither the page error nor the status line asks for another press.
   const resolveAllButOne=async()=>{for(const item of (await progress()).filter(entry=>entry.status!=='resolved').slice(1)){
    const post=body=>realFetch('/api/progress/'+item.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!item.recurring)await post({action:'confirm'});await post({action:'status',status:'resolved'});}};
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){await resolveAllButOne();return new Response(JSON.stringify({error:'Merge suggestions expired; ask for suggestions again'}),{status:409,headers:{'Content-Type':'application/json'}});}return realFetch(...a);};
   click(suggestButton());await wait(()=>el('#error').textContent&&!status().classList.contains('is-pending')&&status().textContent.trim(),'an expired replay with one Focus Point left');
   window.fetch=realFetch;
   if((await progress()).filter(entry=>entry.status!=='resolved').length!==1||!suggestButton().disabled||!section().querySelector('.merge-unavailable'))throw Error('The fixture did not leave one unresolved Focus Point');
   if(el('#error').textContent.includes('再按一次')||status().textContent.includes('再按一次')||status().textContent.includes('重試')||section().querySelector('.merge-retry'))throw Error('With the find button disabled the page still asks for another press: '+el('#error').textContent+' / '+status().textContent);
   if(!status().textContent.includes('至少要有兩個尚未解決的練習重點'))throw Error('The status does not say two unresolved Focus Points are needed: '+status().textContent);
   `);
   // A decision during a pending run that leaves no suggestion would send focus to the find
   // button, which is disabled while the run is pending: the status line takes focus instead.
   const fourSuggestions=structuredClone(seed),fourId=text=>progressView(fourSuggestions).find(item=>item.focusPoint===text).id;
   const fourPair=(id,first,second)=>({suggestionId:id,ids:[fourId(first),fourId(second)],reason:'A stored pair.',reasonZh:'保存的建議。'});
   fourSuggestions.focusMergeProposal={id:'proposal-0070-four',source:'model',createdAt:'2026-12-01T00:00:00.000Z',suggestions:[
    fourPair('suggestion-0070-one','先說結論，再補充理由','先講結論，再補充理由'),
    fourPair('suggestion-0070-two','補上一個具體的驗證結果與數字','把回答延伸成完整的情境、行動與結果'),
    fourPair('suggestion-0070-three','提到一個我想向團隊請教的問題','說明這個職位如何連結我的職涯方向'),
    fourPair('suggestion-0070-four','先說結論，再補充理由','補上一個具體的驗證結果與數字')]};
   await openProgress(await serve(fourSuggestions,{languageModel:new DemonstrationRatingModel()}));
   await run(mergeHelpers+`
   await wait(()=>suggestions().length===4,'four stored suggestions');
   `);
   // Two decisions within one late frame: 不合併, then 合併 on another suggestion before
   // the first focus move ran. Only the latest move runs, so focus ends on the merged
   // card's 取消合併, not on the suggestion the first move pointed at.
   await run(mergeHelpers+`
   const undo=slowFrames();
   const dismiss=action(suggestions()[0],'不合併');dismiss.focus();click(dismiss);
   await wait(()=>suggestions().length===3,'不合併 on the first suggestion');
   click(action(el('#progress .merge-suggestion[data-suggestion-id="suggestion-0070-three"]'),'合併'));
   await wait(()=>el('#progress [data-merge-action="unmerge"]'),'合併 before the first focus move ran');
   await new Promise(r=>setTimeout(r,800));
   undo();
   if(document.activeElement?.dataset?.mergeAction!=='unmerge')throw Error('After two quick decisions focus is on '+(document.activeElement?.getAttribute('aria-label')||document.activeElement?.tagName)+', not the merged card\\'s 取消合併');
   `);
   await run(mergeHelpers+`
   const realFetch=window.fetch.bind(window);let releaseRun,running=false,refuse=false;
   window.fetch=async(...a)=>{const path=String(a[0]);
    if(path.endsWith('/api/focus-merges/suggest')){running=true;await new Promise(r=>{releaseRun=r;});}
    else if(refuse&&path.endsWith('/api/focus-merges/decide')){refuse=false;
     for(const s of (await realFetch('/api/workspace').then(r=>r.json())).focusMergeProposal.suggestions)await realFetch('/api/focus-merges/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'dismiss',suggestionId:s.suggestionId})});
     return new Response(JSON.stringify({error:'Suggestion is no longer in the stored proposal'}),{status:409,headers:{'Content-Type':'application/json'}});}
    return realFetch(...a);};
   const holdRun=async label=>{running=false;suggestButton().focus();click(suggestButton());await wait(()=>running&&status().classList.contains('is-pending'),label);};
   const onStatus=async label=>{await new Promise(r=>setTimeout(r,300));if(document.activeElement!==status())throw Error(label+': focus is on '+(document.activeElement===document.body?'the page body':document.activeElement?.tagName)+', not the pending status line');if(!status().classList.contains('is-pending'))throw Error(label+': the pending status is gone');};
   // A 409 that leaves no suggestion while the find button is disabled by the pending run.
   await holdRun('a run held for a refused 合併');
   refuse=true;const refused=action(suggestions()[0],'合併');refused.focus();click(refused);
   await wait(()=>!suggestions().length&&!refuse,'a 409 that leaves no suggestion');
   await onStatus('after a 409 during a pending run');
   releaseRun();await wait(()=>!status().classList.contains('is-pending')&&suggestions().length===1,'the held run ends with one suggestion');
   // 不合併 on the last suggestion during a pending run.
   await holdRun('a run held for 不合併 on the last suggestion');
   const last=action(suggestions()[0],'不合併');last.focus();click(last);
   await wait(()=>!suggestions().length,'不合併 on the last suggestion during a pending run');
   await onStatus('after 不合併 on the last suggestion');
   releaseRun();await wait(()=>!status().classList.contains('is-pending'),'the second held run ends');
   window.fetch=realFetch;
   `);
   // The failure that focuses the status line (an expired replay with one unresolved Focus
   // Point left), pressed with the find button at the bottom edge of the window: the line
   // is in the window once its text is written.
   await run(mergeHelpers+`
   const realFetch=window.fetch.bind(window);
   const resolveAllButOne=async()=>{for(const item of (await progress()).filter(entry=>entry.status!=='resolved').slice(1)){
    const post=body=>realFetch('/api/progress/'+item.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!item.recurring)await post({action:'confirm'});await post({action:'status',status:'resolved'});}};
   window.fetch=async(...a)=>{if(String(a[0]).endsWith('/api/focus-merges/suggest')){await resolveAllButOne();return new Response(JSON.stringify({error:'Merge suggestions expired; ask for suggestions again'}),{status:409,headers:{'Content-Type':'application/json'}});}return realFetch(...a);};
   document.activeElement.blur();suggestButton().scrollIntoView({block:'end',behavior:'instant'});await new Promise(r=>setTimeout(r,100));
   click(suggestButton());
   await wait(()=>el('#error').textContent&&status().textContent.includes('至少要有兩個')&&document.activeElement===status(),'the expired replay focuses the status line with its text');
   window.fetch=realFetch;
   await new Promise(r=>setTimeout(r,600));
   const box=status().getBoundingClientRect();
   if(box.top<0||box.bottom>innerHeight)throw Error('The focused failure status line is outside the window: '+Math.round(box.top)+'–'+Math.round(box.bottom)+' of '+innerHeight);
   `);
   // A prepared workspace whose stored proposal is shown when 我的進步 opens: markup in the
   // texts and reasons stays text, a suggestion naming a resolved Focus Point is not shown,
   // and at 390 px long texts wrap inside the section and the merged card.
   const hostile='<img src=x onerror="window.__mergeXss=1"></script>先說結論',long='Lead with the conclusion, then give the reasons: '+'Conclusionfirstthenreasons'.repeat(12)+' 再補充理由';
   const prepared=structuredClone(seed),recordOf=text=>Object.values(prepared.records).find(record=>record.focusPoint===text);
   recordOf('先說結論，再補充理由').focusPoint=hostile;recordOf('先講結論，再補充理由').focusPoint=long;
   const preparedId=text=>progressView(prepared).find(item=>item.focusPoint===text).id,resolvedText='說明這個職位如何連結我的職涯方向';
   const hostileReason={reason:'<img src=x onerror="window.__mergeXss=2"></script> The same advice.',reasonZh:'<img src=x onerror="window.__mergeXss=3"></script>同一個建議。'};
   prepared.focusMergeProposal={id:'proposal-0070-prepared',source:'model',createdAt:'2026-12-01T00:00:00.000Z',suggestions:[
    {suggestionId:'suggestion-0070-hostile',ids:[preparedId(hostile),preparedId(long)],...hostileReason},
    {suggestionId:'suggestion-0070-resolved',ids:[preparedId(resolvedText),preparedId('提到一個我想向團隊請教的問題')],reason:'Both are about the role.',reasonZh:'兩者都和職位有關。'},
    {suggestionId:'a"b',ids:[preparedId('補上一個具體的驗證結果與數字'),preparedId('把回答延伸成完整的情境、行動與結果')],reason:'A malformed id.',reasonZh:'格式不對的編號。'},
    {suggestionId:'__proto__',ids:[preparedId('補上一個具體的驗證結果與數字'),preparedId('提到一個我想向團隊請教的問題')],reason:'A reserved id.',reasonZh:'保留字編號。'}]};
   prepared.progressDecisions={[preparedId(resolvedText)]:{confirmed:true,rejected:false,status:'resolved',history:[]}};
   await openProgress(await serve(prepared));
   await run(mergeHelpers+`
   const hostile=${JSON.stringify(hostile)},long=${JSON.stringify(long)},reason=${JSON.stringify(hostileReason)};
   await wait(()=>suggestions().length,'the stored proposal is shown when 我的進步 opens');
   if(suggestions().length!==1||section().textContent.includes(${JSON.stringify(resolvedText)}))throw Error('A suggestion naming a resolved Focus Point is shown');
   if(pairTexts(suggestions()[0]).slice().sort().join('|')!==[hostile,long].sort().join('|'))throw Error('Focus Point texts with markup are not shown as text: '+pairTexts(suggestions()[0]).join('|'));
   if(suggestions()[0].querySelector('.merge-why').textContent!==reason.reasonZh||suggestions()[0].querySelector('.merge-why-en').textContent!==reason.reason)throw Error('Reasons with markup are not shown as text');
   if(document.querySelector('#progress img,#progress script')||window.__mergeXss)throw Error('Server text created an element or ran');
   if(suggestions().some(entry=>['a"b','__proto__'].includes(entry.dataset.suggestionId))||section().textContent.includes('編號'))throw Error('A stored suggestion with a malformed or reserved id is shown');
   checkWording('prepared proposal');
   `);
   await browser('set','viewport','390','844');
   await run(mergeHelpers+`
   const overflow=label=>{const s=section();if(s.scrollWidth>s.clientWidth||document.documentElement.scrollWidth>innerWidth)throw Error(label+': overflows at 390 px: '+s.scrollWidth+'/'+s.clientWidth+' '+document.documentElement.scrollWidth);};
   overflow('suggestion');
   for(const node of section().querySelectorAll('.merge-text,.merge-why,.merge-why-en'))if(node.scrollWidth>node.clientWidth)throw Error('A long text does not wrap at 390 px: '+node.textContent.slice(0,40));
   const cardsBefore=cards().length;click(action(suggestions()[0],'合併'));await wait(()=>cards().length===cardsBefore-1&&el('#progress .pi-members'),'merge at 390 px');
   overflow('merged card');
   for(const node of document.querySelectorAll('#progress .pi-focus,#progress .pm-list li'))if(node.scrollWidth>node.clientWidth)throw Error('A long Focus Point does not wrap in the merged card at 390 px');
   if(document.querySelector('#progress img,#progress script')||window.__mergeXss)throw Error('A merged card created an element from server text');
   click(action(el('#progress .pi-members').closest('.progress-item'),'取消合併'));await wait(()=>cards().length===cardsBefore,'unmerge at 390 px');
   overflow('after unmerge');
   // 取消合併 on a card another tab already unmerged (404): 我的進步 is drawn again without
   // the stale card, and the page says the card had already changed.
   const [first,second]=(await progress()).filter(item=>item.status!=='resolved').map(item=>item.id);
   await fetch('/api/focus-merges/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'merge',ids:[first,second]})});
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'home before the stale card');
   click('nav [data-view="progress"]');await wait(()=>el('#progress [data-merge-action="unmerge"]'),'a merged card to unmerge');
   const clusterId=el('#progress [data-merge-action="unmerge"]').closest('.progress-item').dataset.progressId;
   await fetch('/api/focus-merges/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'unmerge',clusterId})});
   click(el('#progress [data-merge-action="unmerge"]'));
   await wait(()=>!el('#progress [data-merge-action="unmerge"]')&&status().textContent.includes('已經變更'),'a stale 取消合併 redraws 我的進步 and says the card changed');
   if(el('#error').textContent)throw Error('A stale 取消合併 raised the page error: '+el('#error').textContent);
   await wait(()=>document.activeElement!==document.body&&el('#progress').contains(document.activeElement),'focus after a stale 取消合併');
   `);
   await browser('set','viewport','1440','900');
  } finally {
   await leavePage();for(const app of apps)await closeServer(app);
   for(const dir of directories)await rm(dir,{recursive:true,force:true});
  }
 }
 // 隔一週再練一次 (issue 0075): due redos on the job page and the two answers side by
 // side on the redo record page. Every fixture is built here from the demo seed and
 // re-dated from Date.now() (the weak answer eight days ago, the other answers a few
 // minutes ago), so the block passes on any day, whatever the committed seed's age.
 {
  const {readFile,writeFile}=await import('node:fs/promises'),{randomUUID}=await import('node:crypto'),{DemonstrationRatingModel}=await import('../src/demonstration-rating.js');
  const seed=JSON.parse(await readFile(new URL('../demo/seed/workspace.json',import.meta.url),'utf8'));
  const DAY=24*60*60*1000,weakTranscript='I like this role because I enjoy building useful things.';
  // One line of more than 200 characters, rated 3 by the demonstration model (15 to 39 words).
  const redoAnswer='This role connects to my career direction because I want to grow into a backend engineer who designs reliable services, explains trade-offs clearly to teammates, and learns from real incidents every single week of the year.';
  const weakOf=data=>Object.values(data.records).find(record=>record.attempts[0].transcript===weakTranscript);
  const redated=weakAgeDays=>{
   const data=structuredClone(seed),now=Date.now(),weak=weakOf(data);
   Object.values(data.records).forEach((record,index)=>{if(record===weak)return;const at=new Date(now-5*60*1000+index*1000).toISOString();record.createdAt=at;record.updatedAt=at;record.completedAt=at;record.attempts.forEach(attempt=>{attempt.submittedAt=at;});});
   const answered=new Date(Date.now()-weakAgeDays*DAY).toISOString();
   weak.createdAt=answered;weak.updatedAt=answered;weak.completedAt=answered;weak.attempts.forEach(attempt=>{attempt.submittedAt=answered;});
   return data;
  };
  const fixture=redated(8),weak=weakOf(fixture),snapshotId=Object.keys(fixture.snapshots)[0];
  const apps=[],directories=[];
  const serve=async(data,options={})=>{const dir=await mkdtemp(join(tmpdir(),'coach-browser-redo-'));directories.push(dir);if(data)await writeFile(join(dir,'workspace.json'),JSON.stringify(data));const {server:app}=await createApplication({directory:dir,...options});apps.push(app);await new Promise(r=>app.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${app.address().port}`;};
  const demo=()=>({languageModel:new DemonstrationRatingModel()});
  const words=['strength','priorityImprovement'].flatMap(key=>[weak.attempts[0].feedback[key].text,weak.attempts[0].feedback[key].textZh]);
  const redoHelpers=`
  const due=()=>el('#due-redos'),items=()=>[...document.querySelectorAll('#due-redos .redo-item')],compare=()=>el('#redo-comparison');
  const itemButton=(item,text)=>[...item.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
  const requests=pattern=>window.__redoLog.filter(entry=>entry.url.includes(pattern));
  // A page-side network log and error trap, installed once per page load.
  const watch=()=>{
   if(window.__redoLog)return;window.__redoLog=[];window.__redoErrors=[];
   addEventListener('error',event=>window.__redoErrors.push(String(event.message)));addEventListener('unhandledrejection',event=>window.__redoErrors.push(String(event.reason)));
   const realError=console.error.bind(console);console.error=(...a)=>{window.__redoErrors.push(a.map(String).join(' '));realError(...a);};
   const real=window.fetch.bind(window);
   window.fetch=async(...a)=>{
    const url=String(a[0]?.url||a[0]),method=(a[1]?.method||'GET').toUpperCase(),entry={url,method};window.__redoLog.push(entry);
    if(window.__redoGate&&url.endsWith('/api/records/from-redo'))await window.__redoGate;
    const reply=window.__redoReply?.(url,method);if(reply){entry.status=reply.status;return new Response(JSON.stringify(reply.body),{status:reply.status,headers:{'Content-Type':'application/json'}});}
    const response=await real(...a);entry.status=response.status;
    if(window.__stripDueRedos&&method==='GET'&&url.endsWith('/analysis')){const body=await response.json();delete body.dueRedos;return new Response(JSON.stringify(body),{status:response.status,headers:{'Content-Type':'application/json'}});}
    return response;
   };
  };
  const noErrors=label=>{if(window.__redoErrors.length)throw Error(label+': console or uncaught error: '+window.__redoErrors.join(' | '));};
  const openJob=async label=>{click('nav [data-view="history"]');await wait(()=>btn('開始新練習'),label+': the job in 練習紀錄');click(btn('開始新練習'));await wait(()=>el('#recommended-question'),label+': the job page');};
  const dayOf=value=>new Intl.DateTimeFormat('zh-TW',{month:'short',day:'numeric'}).format(new Date(value));
  const original=${JSON.stringify({transcript:weakTranscript,words})};
  // The original answer must not be on the page before the redo's feedback.
  const noOriginal=label=>{const text=document.body.textContent;for(const value of [original.transcript,...original.words])if(text.includes(value))throw Error(label+': the page shows the original answer: '+value);if(compare())throw Error(label+': #redo-comparison is shown');if(requests('/redo-comparison').length)throw Error(label+': /redo-comparison was requested');};
  const checkWording=(node,label)=>{
   if(!node)return;
   if(node.querySelector('.bar,.rate-num'))throw Error(label+': shows a level bar or number');
   const text=node.textContent;
   if(/[0-9]\\s*[%％]|[0-9]\\s*\\/\\s*4/.test(text))throw Error(label+': shows a percentage or a /4 figure: '+text);
   const banned=['整體','平均','總分','準備度','分數','overall','average','score','readiness','進步了','退步','變強'].filter(word=>text.toLowerCase().includes(word));
   if(banned.length)throw Error(label+': uses score or verdict wording: '+banned.join());
  };
  `;
  try {
   await browser('set','viewport','1440','900');
   // Nothing is due: a fresh workspace with a new job, a weak answer six days old, and an
   // analysis response whose dueRedos key a page-side wrapper removes.
   await browser('open',await serve(null));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'fresh: app ready');watch();
   fill('#jd','Build reliable Python APIs.\\nOperate Kubernetes services.');click('#capture');await wait(()=>el('#recommended-question'),'fresh: job page');
   if(due())throw Error('A fresh workspace shows #due-redos');noErrors('fresh');`);
   await leavePage();
   await browser('open',await serve(redated(6),demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'six days: app ready');watch();await openJob('six days');
   if(due())throw Error('A weak answer six days old shows #due-redos');noErrors('six days');`);
   await leavePage();
   const url=await serve(fixture,demo());
   await browser('open',url);
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'due: app ready');watch();
   window.__stripDueRedos=true;await openJob('without dueRedos');
   if(due())throw Error('An analysis without dueRedos shows #due-redos');noErrors('without dueRedos');window.__stripDueRedos=false;
   // Reopening the job lists the weak answer of eight days ago.
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'home');await openJob('due');
   await wait(()=>due(),'#due-redos on the job page');
   if(document.querySelectorAll('#due-redos').length!==1||items().length!==1||items()[0].dataset.state!=='due')throw Error('Expected one due .redo-item: '+items().map(item=>item.dataset.state));
   const item=items()[0],question=${JSON.stringify(weak.question.text)};
   if(![...item.querySelectorAll('[lang="en"]')].some(node=>node.textContent.trim()===question))throw Error('The due item does not show the English question in a lang="en" element');
   if(!item.textContent.includes(dayOf(${JSON.stringify(weak.completedAt)})))throw Error('The due item does not show the original answer date: '+item.textContent);
   for(const name of ['切題程度','論據與例子','回答結構','英文表達'])if(!item.textContent.includes(name))throw Error('The due item does not name '+name+': '+item.textContent);
   if(!itemButton(item,'再練一次'))throw Error('The due item has no 再練一次 button');
   if(due().compareDocumentPosition(el('#recommended-question'))!==Node.DOCUMENT_POSITION_FOLLOWING)throw Error('#due-redos is not above the question card');
   if(!/\\p{Script=Han}/u.test(due().querySelector('h2')?.textContent||''))throw Error('#due-redos has no Chinese heading');
   noOriginal('job page');checkWording(due(),'#due-redos');noErrors('due');
   // When the card below shows the due item's own question, the item says to start there.
   const steer='下方就是這一題；想和上次的回答並排對照，請從這裡的「再練一次」開始。',cardText=()=>el('#recommended-question .question-text')?.textContent;
   for(let i=0;i<20&&cardText()!==question;i++){const shown=cardText();click('#next-question');await wait(()=>cardText()&&cardText()!==shown&&due(),'換一題 toward the due question');}
   if(cardText()!==question||items().length!==1)throw Error('The card never showed the due question: '+cardText());
   if(!items()[0].textContent.includes(steer))throw Error('The due item of the question shown below does not point to its 再練一次: '+items()[0].textContent);
   checkWording(due(),'#due-redos with the steering line');
   click('#next-question');await wait(()=>cardText()&&cardText()!==question&&due(),'換一題 to another question');
   if(items()[0].textContent.includes(steer))throw Error('The steering line stays when the card shows another question');
   // Keyboard: Tab from the heading reaches 再練一次, whose name carries the question and date.
   el('#due-redos-title').focus();
   `);
   await browser('press','Tab');
   await run(redoHelpers+`
   const control=itemButton(items()[0],'再練一次'),name=control.getAttribute('aria-label')||control.textContent;
   if(document.activeElement!==control)throw Error('Tab from the #due-redos heading does not reach 再練一次: '+document.activeElement?.outerHTML.slice(0,80));
   if(!control.matches(':focus-visible')||getComputedStyle(control).outlineStyle==='none')throw Error('再練一次 has no visible focus outline');
   if(!name.startsWith('再練一次')||!name.includes(${JSON.stringify(weak.question.text)})||!name.includes(dayOf(${JSON.stringify(weak.completedAt)})))throw Error('再練一次 has no accessible name with its question and date: '+name);
   window.__redoGate=new Promise(r=>{window.__redoRelease=r;});
   `);
   // Enter starts the redo; a second press while it is pending sends nothing more. (The
   // second press is made in the page: an agent-browser key press on the disabled, still
   // focused button leaves the next evaluation hanging.)
   await browser('press','Enter');
   await run(redoHelpers+`
   await wait(()=>requests('/api/records/from-redo').length===1,'再練一次 sends from-redo');
   const control=itemButton(items()[0],'再練一次');
   if(!control?.disabled)throw Error('再練一次 is not disabled while the start is pending');
   control.click();control.dispatchEvent(new MouseEvent('click',{bubbles:true}));
   if(!el('#notice').textContent.trim())throw Error('The pending start is not announced in #notice');
   window.__redoRelease();window.__redoGate=null;
   await wait(()=>el('#answer')&&el('#practice .redo-origin-banner'),'the redo record page');
   const data=await ws(),startedIds=Object.keys(data.redoStarts||{});
   if(requests('/api/records/from-redo').length!==1)throw Error('Expected one from-redo request: '+requests('/api/records/from-redo').length);
   if(Object.keys(data.records).length!==${Object.keys(fixture.records).length+1}||startedIds.length!==1||startedIds[0]!==${JSON.stringify(weak.id)})throw Error('Expected one new record and one redoStarts entry');
   if(el('#practice .question-text')?.textContent!==${JSON.stringify(weak.question.text)})throw Error('The redo page shows another question');
   const banner=el('#practice .redo-origin-banner');
   if(!banner.textContent.includes('重練')||!banner.textContent.includes(dayOf(${JSON.stringify(weak.attempts[0].submittedAt)})))throw Error('The redo banner does not name a redo with the original date: '+banner.textContent);
   await wait(()=>document.activeElement&&document.activeElement!==document.body&&el('#practice').contains(document.activeElement),'focus inside the redo page after 再練一次');
   noOriginal('redo page before the answer');checkWording(banner,'redo banner');noErrors('start');
   // Started: back on the job page the item offers 繼續重練, which opens the same record.
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'home');await openJob('started');
   await wait(()=>items().length===1&&items()[0].dataset.state==='started','the started item');
   const resume=itemButton(items()[0],'繼續重練'),resumeName=resume?.getAttribute('aria-label')||'';
   if(!resume||!resumeName.startsWith('繼續重練')||!resumeName.includes(${JSON.stringify(weak.question.text)}))throw Error('繼續重練 is missing or its accessible name does not name the question: '+resumeName);
   noOriginal('job page with a started redo');checkWording(due(),'#due-redos started');
   window.__redoRecordId=data.redoStarts[${JSON.stringify(weak.id)}].redoRecordId;window.__opened=requests('/api/records/'+window.__redoRecordId).length;
   resume.focus();
   `);
   await browser('press','Space');
   await run(redoHelpers+`
   await wait(()=>requests('/api/records/'+window.__redoRecordId).length>window.__opened&&el('#answer')&&el('#practice .redo-origin-banner'),'Space on 繼續重練 opens the redo');
   if(requests('/api/records/from-redo').length!==1)throw Error('繼續重練 sent a from-redo request');
   await wait(()=>document.activeElement&&document.activeElement!==document.body&&el('#practice').contains(document.activeElement),'focus inside the redo page after 繼續重練');
   noOriginal('redo page reopened');noErrors('started');
   // The answer is saved but its feedback fails: still nothing of the original.
   window.__redoReply=(url,method)=>method==='POST'&&url.endsWith('/feedback')?{status:503,body:{error:'Provider or storage operation failed; your saved work is retained. Retry.',retryable:true}}:null;
   fill('#answer',${JSON.stringify(redoAnswer)});click('#submit-answer');
   await wait(()=>btn('重試取得回饋'),'the redo answer saved without feedback');
   window.__redoReply=null;noOriginal('redo answer saved before its feedback');
   `);
   // The feedback arrives on a phone (issue 0077), where the comparison is drawn collapsed.
   await browser('set','viewport','390','844');
   await run(redoHelpers+`
   await wait(()=>innerWidth===390,'390 px viewport before the redo feedback');
   // Feedback arrives: one request for the comparison, two panels, four rows.
   window.__before=requests('/redo-comparison').length;click(btn('重試取得回饋'));
   await wait(()=>compare()&&el('#feedback-heading'),'#redo-comparison after the redo feedback');
   if(requests('/redo-comparison').length-window.__before!==1)throw Error('Expected one /redo-comparison request for the page view: '+(requests('/redo-comparison').length-window.__before));
   const panels=[...compare().querySelectorAll('.redo-panel')],levels=['尚未做到','部分做到','大致做到','充分做到'];
   if(panels.length!==2)throw Error('Expected two panels: '+panels.length);
   const said=panel=>[...panel.querySelectorAll('[lang="en"]')].map(node=>node.textContent);
   if(!panels[0].textContent.includes('上次')||!panels[0].textContent.includes(dayOf(${JSON.stringify(weak.attempts[0].submittedAt)}))||!said(panels[0]).includes(original.transcript))throw Error('The earlier panel does not show the original answer with its date: '+panels[0].textContent);
   if(!panels[1].textContent.includes('重練')||!said(panels[1]).includes(${JSON.stringify(redoAnswer)}))throw Error('The later panel does not show the redo answer: '+panels[1].textContent);
   const rows=[...compare().querySelectorAll('.redo-dimension')],names=['切題程度','論據與例子','回答結構','英文表達'];
   if(rows.length!==4||rows.some((row,index)=>!row.textContent.includes(names[index])))throw Error('Expected four .redo-dimension rows in dimensions order: '+rows.map(row=>row.textContent).join(' | '));
   for(const row of rows){
    const words=levels.filter(word=>row.textContent.includes(word));
    if(!row.textContent.includes('部分做到')||!row.textContent.includes('大致做到')||!row.textContent.includes('較高'))throw Error('A row does not show both levels as words and the direction: '+row.textContent);
    if([...row.querySelectorAll('*')].some(node=>/[↑↓→]/.test(node.textContent)&&!node.closest('[aria-hidden="true"]')&&node.children.length===0))throw Error('A direction arrow is not aria-hidden: '+row.innerHTML);
   }
   if(!compare().textContent.includes('樣本'))throw Error('The comparison does not say one redo is one more sample');
   if(!/\\p{Script=Han}/u.test(compare().querySelector('h2')?.textContent||''))throw Error('#redo-comparison has no Chinese heading');
   checkWording(compare(),'#redo-comparison');noErrors('comparison');
   // Collapsed at 390 px (issue 0077): a closed <details> whose summary carries the title,
   // at most 96 px tall, the tabs at most 120 px lower than with no comparison at all.
   const details=compare().querySelector('details'),summary=details?.querySelector('summary');
   if(!details||details.open)throw Error('At 390 px the comparison is not a closed <details>: '+compare().outerHTML.slice(0,160));
   if(summary?.querySelector('h2')?.textContent!=='兩次回答並排對照')throw Error('The summary h2 is not exactly 兩次回答並排對照: '+summary?.querySelector('h2')?.textContent);
   if(!(summary.getAttribute('aria-label')||summary.textContent).includes('兩次回答並排對照'))throw Error('The summary name does not contain 兩次回答並排對照');
   const labels=compare().getAttribute('aria-labelledby').trim().split(/\\s+/),heading=document.getElementById(labels[0]);
   if(labels.length!==1||heading?.tagName!=='H2'||!summary.contains(heading)||heading.textContent!=='兩次回答並排對照')throw Error('aria-labelledby does not name only the h2 with the title in the summary: '+labels+' '+heading?.outerHTML);
   // Collapsed, a short Chinese hint after the h2 says what the summary holds; no digit,
   // no score or verdict word (checkWording above covers the whole section).
   const hint=summary.textContent.replace(heading.textContent,'').trim();
   if(!/\\p{Script=Han}/u.test(hint)||/[0-9０-９]/.test(hint)||heading.textContent.includes(hint))throw Error('The collapsed summary has no hint outside the h2, or the hint has a digit: '+summary.textContent);
   if(!summary.innerText.replace(heading.innerText,'').trim())throw Error('The hint is not visible while the comparison is collapsed');
   scrollTo({top:0,behavior:'instant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   const height=compare().getBoundingClientRect().height,tabsTop=()=>el('.wb-tabs').getBoundingClientRect().top+scrollY;
   const section=compare(),[parent,next]=[section.parentNode,section.nextSibling],withSection=tabsTop();
   section.remove();const withoutSection=tabsTop();parent.insertBefore(section,next);
   if(height>96)throw Error('The collapsed comparison is taller than 96 px: '+height);
   if(withSection-withoutSection>120)throw Error('The collapsed comparison pushes the tabs more than 120 px down: '+(withSection-withoutSection));
   // Keyboard: Tab from 中文題意 reaches the summary.
   el('#practice .question-phase details > summary').focus();
   `);
   await browser('press','Tab');
   await run(redoHelpers+`
   const summary=compare().querySelector('details > summary'),style=getComputedStyle(summary);
   if(document.activeElement!==summary)throw Error('Tab from 中文題意 does not reach the comparison summary: '+document.activeElement?.outerHTML.slice(0,80));
   if(!summary.matches(':focus-visible')||style.outlineStyle==='none'||parseFloat(style.outlineWidth)<1)throw Error('The comparison summary has no visible focus outline');
   `);
   // Enter opens it, Space closes it and opens it again.
   for(const [key,open] of [['Enter',true],['Space',false],['Space',true]]){
    await browser('press',key);
    await run(redoHelpers+`if(compare().querySelector('details').open!==${open})throw Error('${key} does not ${open?'open':'close'} the comparison');`);
   }
   // Opened at 390 px: the hint is hidden, the panels stacked without overflow, the long
   // line wrapping.
   await run(redoHelpers+`
   {const summary=compare().querySelector('details > summary');if(summary.innerText.trim()!=='兩次回答並排對照')throw Error('The hint stays visible once the comparison is open: '+summary.innerText);}
   const [a,b]=[...compare().querySelectorAll('.redo-panel')].map(panel=>panel.getBoundingClientRect());
   if(Math.abs(a.left-b.left)>1||a.top===b.top)throw Error('At 390 px the panels do not stack: '+JSON.stringify([a,b]));
   if(document.documentElement.scrollWidth>innerWidth||compare().scrollWidth>compare().clientWidth)throw Error('#redo-comparison overflows at 390 px');
   for(const node of compare().querySelectorAll('[lang="en"], .redo-dimension'))if(node.scrollWidth>node.clientWidth)throw Error('A line does not wrap at 390 px: '+node.textContent.slice(0,40));
   const long=[...compare().querySelectorAll('.redo-panel [lang="en"]')].find(node=>node.textContent.length>=200);
   if(!long||long.getBoundingClientRect().height<2*parseFloat(getComputedStyle(long).lineHeight))throw Error('The 200-character answer does not wrap onto several lines at 390 px');
   checkWording(compare(),'#redo-comparison open at 390 px');noErrors('comparison open at 390 px');
   // The learner's choice survives a re-render of the same record: opened at 390 px, it
   // stays open in the revision editor and after the revision's feedback.
   click(btn('自己再試一次'));await wait(()=>el('#answer')&&el('#submit-answer')&&compare(),'the redo revision editor at 390 px');
   if(!compare().querySelector('details').open)throw Error('The opened comparison is closed again in the revision editor');
   fill('#answer','A second version of my answer about growing into a backend engineer who designs reliable services for real users.');click('#submit-answer');
   await wait(()=>document.querySelector('#attempt-version option:nth-child(2)')&&el('#feedback-heading')&&compare(),'the revised redo at 390 px');
   if(!compare().querySelector('details').open)throw Error('The opened comparison is closed again after a revision of the redo');
   noErrors('revision at 390 px');
   `);
   await browser('set','viewport','1440','900');
   // Side by side at 1440 px; closed there, it stays closed when completion redraws the
   // record; completed, the comparison stays and the job page no longer lists the question.
   await run(redoHelpers+`
   await wait(()=>innerWidth===1440,'1440 px viewport');
   const [a,b]=[...compare().querySelectorAll('.redo-panel')].map(panel=>panel.getBoundingClientRect());
   if(Math.abs(a.top-b.top)>1||a.left===b.left)throw Error('At 1440 px the panels do not share a row: '+JSON.stringify([a,b]));
   const toggled=new Promise(r=>compare().querySelector('details').addEventListener('toggle',r,{once:true}));
   click(compare().querySelector('details > summary'));await toggled;
   if(compare().querySelector('details').open)throw Error('A click on the summary does not close the comparison');
   el('#redo-comparison').dataset.before='1';click('#complete-practice');
   await wait(()=>el('#completed-actions')&&compare()&&!compare().dataset.before,'the completed redo');
   if(compare().querySelector('details').open)throw Error('The closed comparison is open again after completion redrew the record at 1440 px');
   if(compare().querySelectorAll('.redo-panel').length!==2||compare().querySelectorAll('.redo-dimension').length!==4)throw Error('The comparison is not kept after completion');
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'home after completion');await openJob('completed');
   await wait(()=>el('#recommended-question .question-text')&&!el('#recommended-question').dataset.before,'job page after completion');
   if(due())throw Error('A completed redo is still listed on the job page');
   noErrors('completed');
   `);
   await leavePage();
   // One question listed twice: a started redo of an older answer and a due newer answer.
   // The due one's original is then deleted before the click: 409, reload, focus kept.
   const twin=redated(8),newer=weakOf(twin),older=structuredClone(newer),redoId=randomUUID(),olderAt=new Date(Date.now()-20*DAY).toISOString();
   older.id=randomUUID();older.attempts=older.attempts.map(attempt=>({...attempt,id:randomUUID(),submittedAt:olderAt}));older.createdAt=olderAt;older.updatedAt=olderAt;older.completedAt=olderAt;
   twin.records[older.id]=older;
   twin.records[redoId]={id:redoId,snapshotId,question:structuredClone(older.question),attempts:[],followUps:[],status:'answer',createdAt:new Date(Date.now()-10*DAY).toISOString(),focusPoint:null,redoOrigin:{recordId:older.id,attemptId:older.attempts[0].id}};
   twin.redoStarts={[older.id]:{redoRecordId:redoId,startedAt:new Date(Date.now()-10*DAY).toISOString()}};
   await browser('open',await serve(twin,demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'twin: app ready');watch();await openJob('twin');
   await wait(()=>items().length===2,'two items of one question');
   const question=${JSON.stringify(newer.question.text)},[first,second]=items();
   if(first.dataset.state!=='started'||second.dataset.state!=='due')throw Error('Items are not in the order given (started, then due)');
   const names=[itemButton(first,'繼續重練'),itemButton(second,'再練一次')].map(control=>control?.getAttribute('aria-label')||'');
   if(names[0]===names[1]||!names.every(name=>name.includes(question))||!names[0].includes(dayOf(${JSON.stringify(olderAt)}))||!names[1].includes(dayOf(${JSON.stringify(newer.completedAt)})))throw Error('The two buttons of one question are not told apart by date: '+names.join(' | '));
   checkWording(due(),'twin');
   await fetch('/api/records/'+${JSON.stringify(newer.id)},{method:'DELETE'});
   click(itemButton(second,'再練一次'));
   await wait(()=>items().length===1&&items()[0].dataset.state==='started'&&el('#error').textContent.trim(),'a stale 再練一次 reloads without the item and says so');
   if(!/\\p{Script=Han}/u.test(el('#error').textContent))throw Error('The stale message is not Chinese: '+el('#error').textContent);
   if(requests('/api/records/from-redo').map(entry=>entry.status).join()!=='404')throw Error('A deleted original should answer 404: '+requests('/api/records/from-redo').map(entry=>entry.status));
   await wait(()=>document.activeElement&&document.activeElement!==document.body&&document.activeElement.isConnected,'focus after a stale 再練一次');
   noErrors('stale with a remaining item');
   itemButton(items()[0],'繼續重練').focus();
   `);
   await browser('press','Enter');
   await run(redoHelpers+`
   await wait(()=>el('#answer')&&el('#practice .redo-origin-banner'),'Enter on 繼續重練 opens the older redo');
   if(!el('#practice .redo-origin-banner').textContent.includes(dayOf(${JSON.stringify(olderAt)})))throw Error('The older redo banner does not show its own original date');
   if(requests('/api/records/from-redo').length!==1)throw Error('繼續重練 sent a from-redo request');
   // Deleting the original clears redoOrigin: the redo is then an ordinary record, no banner.
   await fetch('/api/records/'+${JSON.stringify(older.id)},{method:'DELETE'});
   el('#answer').dataset.before='1';
   click('nav [data-view="home"]');await wait(()=>btn('繼續練習'),'home resume card');click(btn('繼續練習'));
   await wait(()=>el('#practice-view').classList.contains('active')&&el('#answer')&&!el('#answer').dataset.before,'the former redo, reopened');
   if(el('#practice .redo-origin-banner'))throw Error('A record whose original was deleted still shows the redo banner');
   noErrors('twin');
   `);
   await leavePage();
   // The only item gone stale with a real 409: a stronger answer to the same question is
   // completed over the API after the render, so the weak answer is no longer due. The
   // section disappears and focus stays on the page.
   await browser('open',await serve(redated(8),demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'stale: app ready');watch();await openJob('stale');
   await wait(()=>items().length===1,'stale: the due item');
   const post=(path,body)=>fetch('/api'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':crypto.randomUUID()},body:JSON.stringify(body)}).then(response=>{if(!response.ok)throw Error(path+' '+response.status);return response.json();});
   const stronger=await post('/records',{snapshotId:${JSON.stringify(snapshotId)},questionId:${JSON.stringify(weak.question.id)}});
   await post('/records/'+stronger.id+'/attempts',{transcript:'I want this role because building reliable services for real users is the direction I have chosen for the next years of my growth.',attemptIndex:0});
   await post('/records/'+stronger.id+'/feedback',{});await post('/records/'+stronger.id+'/complete',{focusPoint:'Keep one concrete example'});
   click(itemButton(items()[0],'再練一次'));
   await wait(()=>!due()&&el('#recommended-question')&&el('#error').textContent.trim(),'a stale only item: the section is gone and the message shown');
   if(requests('/api/records/from-redo').map(entry=>entry.status).join()!=='409')throw Error('A question no longer due should answer 409: '+requests('/api/records/from-redo').map(entry=>entry.status));
   if(!/\\p{Script=Han}/u.test(el('#error').textContent))throw Error('The 409 message is not Chinese: '+el('#error').textContent);
   await wait(()=>document.activeElement&&document.activeElement!==document.body&&document.activeElement.isConnected,'focus after a stale only item');
   const data=await ws();if(Object.keys(data.records).length!==${Object.keys(fixture.records).length+1}||data.redoStarts)throw Error('A stale 再練一次 created a redo');
   noErrors('stale only item');
   `);
   await leavePage();
   // A revised weak answer with a stored consensus marking relevance low-confidence, and
   // markup in the question and both transcripts: the earlier panel shows the revision,
   // the later one the redo's first answer even after the redo is revised.
   const hostile='<img src=x onerror="window.__redoXss=1"></script>';
   const variant=redated(8),revised=weakOf(variant),revision=structuredClone(revised.attempts[0]);
   revised.question.text='How does this '+hostile+' responsibility connect to your career direction?';
   Object.assign(revision,{id:randomUUID(),transcript:'I revised my answer. '+hostile+' I like building useful things for the people who use them.'});
   revision.consensus={configuredRuns:3,validRuns:3,method:'median',dimensions:Object.fromEntries(['relevance','support','structure','englishExpression'].map(d=>[d,d==='relevance'?{levels:[1,2,3],spread:2,lowConfidence:true}:{levels:[2,2,2],spread:0,lowConfidence:false}]))};
   revised.attempts.push(revision);
   const hostileAnswer='My answer this week: '+hostile+' I want to grow as a backend engineer who builds reliable services for the people who use them every day.';
   await browser('open',await serve(variant,demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'variant: app ready');watch();await openJob('variant');
   await wait(()=>items().length===1,'variant: the due item');
   if(![...items()[0].querySelectorAll('[lang="en"]')].some(node=>node.textContent===${JSON.stringify(revised.question.text)}))throw Error('Question text with markup is not shown as text');
   if(due().querySelector('img,script')||window.__redoXss)throw Error('The question text created an element or ran');
   `);
   await browser('set','viewport','390','844');
   await run(redoHelpers+`
   await wait(()=>innerWidth===390,'390 px viewport');
   if(document.documentElement.scrollWidth>innerWidth||due().scrollWidth>due().clientWidth)throw Error('#due-redos overflows at 390 px');
   `);
   await browser('set','viewport','1440','900');
   await run(redoHelpers+`await wait(()=>innerWidth===1440,'1440 px viewport');itemButton(items()[0],'再練一次').focus();`);
   await browser('press','Space');
   await run(redoHelpers+`
   await wait(()=>el('#answer')&&el('#practice .redo-origin-banner'),'Space on 再練一次 opens the redo');
   if(el('#practice .question-text').textContent!==${JSON.stringify(revised.question.text)})throw Error('The redo question with markup is not shown as text');
   fill('#answer',${JSON.stringify(hostileAnswer)});click('#submit-answer');
   await wait(()=>compare()&&el('#feedback-heading'),'variant: the comparison');
   // Drawn at 1440 px, the comparison is open with the panels side by side (issue 0077);
   // the checks below then run on the open section.
   if(!compare().querySelector('details')?.open)throw Error('At 1440 px the comparison is not an open <details>');
   {const [a,b]=[...compare().querySelectorAll('.redo-panel')].map(panel=>panel.getBoundingClientRect());if(Math.abs(a.top-b.top)>1||a.left===b.left)throw Error('At 1440 px the open panels do not share a row: '+JSON.stringify([a,b]));}
   const panels=[...compare().querySelectorAll('.redo-panel')],said=panel=>[...panel.querySelectorAll('[lang="en"]')].map(node=>node.textContent);
   if(!said(panels[0]).includes(${JSON.stringify(revision.transcript)}))throw Error('The earlier panel does not show the original revision as text: '+said(panels[0]).join(' | '));
   if(!said(panels[1]).includes(${JSON.stringify(hostileAnswer)}))throw Error('The later panel does not show the redo answer as text');
   if(compare().querySelector('img,script')||el('#practice .redo-origin-banner img')||window.__redoXss)throw Error('Server text created an element or ran in the comparison');
   const rows=[...compare().querySelectorAll('.redo-dimension')],certain=['較高','持平','較低'];
   if(!rows[0].textContent.includes('評分不一致')||certain.some(word=>rows[0].textContent.includes(word)))throw Error('A low-confidence dimension states a direction as certain: '+rows[0].textContent);
   if(rows.slice(1).some(row=>row.textContent.includes('評分不一致')||!certain.some(word=>row.textContent.includes(word))))throw Error('A comparable dimension has no direction word');
   checkWording(compare(),'variant comparison');noErrors('variant');
   `);
   // Drawn open at 1440 px and never toggled, the comparison takes the viewport default
   // again when the record is redrawn at 390 px: only the learner's toggles are kept.
   await browser('set','viewport','390','844');
   await run(redoHelpers+`await wait(()=>innerWidth===390,'390 px viewport for the revision editor');
   // Revising the redo leaves the later panel on its first answer.
   click(btn('自己再試一次'));await wait(()=>el('#answer')&&el('#submit-answer'),'the redo revision editor');
   if(!compare()||compare().querySelector('details').open)throw Error('A comparison never toggled keeps its 1440 px open state when redrawn at 390 px');
   `);
   await browser('set','viewport','1440','900');
   await run(redoHelpers+`await wait(()=>innerWidth===1440,'1440 px viewport for the revision');
   fill('#answer','A different second version of my answer about growing as a backend engineer who builds reliable services for real people.');click('#submit-answer');
   `);
   await run(redoHelpers+`
   await wait(()=>btn('結束並保存')&&compare()&&document.querySelector('#attempt-version option:nth-child(2)'),'the revised redo');
   if(![...compare().querySelectorAll('.redo-panel')][1].querySelector('[lang="en"]')?.textContent.includes('My answer this week'))throw Error('After a revision the later panel no longer shows the redo first answer');
   // A 409 or 404 from the comparison route shows nothing and no page error.
   for(const status of [409,404]){
    window.__redoReply=(url)=>url.includes('/redo-comparison')?{status,body:{error:status===404?'Not found':'Get feedback on the redo before comparing'}}:null;
    el('#feedback-heading').dataset.before='1';
    click('nav [data-view="home"]');await wait(()=>btn('繼續練習'),'home with the redo in progress');click(btn('繼續練習'));
    await wait(()=>el('#practice-view').classList.contains('active')&&el('#feedback-heading')&&!el('#feedback-heading').dataset.before,'the redo reopened with a '+status);
    if(compare()||el('#error').textContent)throw Error('A '+status+' from the comparison route shows something: '+el('#error').textContent);
   }
   window.__redoReply=null;noErrors('comparison refused');
   // A comparison answered after the learner moved to 我的進步 draws nothing there: the
   // response is held by a second page-side wrapper until the view has changed.
   await openJob('held comparison');await wait(()=>items().length===1&&items()[0].dataset.state==='started','held comparison: the started item');
   const inner=window.fetch;window.__compareGate=new Promise(r=>{window.__compareRelease=r;});
   window.fetch=async(...a)=>{if(!String(a[0]?.url||a[0]).includes('/redo-comparison')||!window.__compareGate)return inner(...a);window.__compareHeld=true;await window.__compareGate;const response=await inner(...a);window.__compareDone=true;return response;};
   click(itemButton(items()[0],'繼續重練'));await wait(()=>window.__compareHeld,'held comparison: the request is pending');
   click('nav [data-view="progress"]');await wait(()=>el('#progress-view').classList.contains('active')&&el('#progress .skill-model'),'held comparison: 我的進步');
   const view=()=>JSON.stringify({crumb:el('#crumb-view').textContent,job:el('#crumb-job').hidden,steps:el('#crumb-steps').hidden,heading:el('#progress-title').textContent,active:[...document.querySelectorAll('.view.active')].map(node=>node.id)});
   const before=view();
   window.__compareRelease();window.__compareGate=null;
   await wait(()=>window.__compareDone,'held comparison: the response arrived');
   await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   if(view()!==before||!before.includes('我的進步'))throw Error('A late comparison changed 我的進步: '+before+' → '+view());
   if(document.querySelector('#redo-comparison'))throw Error('A late comparison was drawn after leaving the redo page');
   window.fetch=inner;noErrors('held comparison');
   // Any other failure of the comparison route: no section, one line in #error, and the
   // redo's own answer and feedback still on the page.
   window.__redoReply=(url)=>url.includes('/redo-comparison')?{status:500,body:{error:'Provider or storage operation failed; your saved work is retained. Retry.',retryable:true}}:null;
   click('nav [data-view="home"]');await wait(()=>btn('繼續練習'),'failed comparison: home');click(btn('繼續練習'));
   await wait(()=>el('#practice-view').classList.contains('active')&&el('#feedback-heading'),'failed comparison: the redo page');
   const message=el('#error').textContent.trim();
   if(compare()||!message||message.includes('\\n')||!/\\p{Script=Han}/u.test(message))throw Error('A failed comparison is not one line in #error without a section: '+message);
   if(!el('#practice .transcript.annotated')?.textContent.includes('A different second version')||!el('#wb-feedback .rates'))throw Error('A failed comparison hid the redo answer or its feedback');
   window.__redoReply=null;noErrors('failed comparison');
   `);
   await leavePage();
   // One date for the earlier answer: answered one day, completed the next, the item, the
   // banner and the earlier panel all show the record's completion date.
   const straddle=redated(8),spanning=weakOf(straddle),answeredDayBefore=new Date(Date.parse(spanning.completedAt)-DAY).toISOString();
   spanning.attempts.forEach(attempt=>{attempt.submittedAt=answeredDayBefore;});
   await browser('open',await serve(straddle,demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'dates: app ready');watch();await openJob('dates');
   await wait(()=>items().length===1,'dates: the due item');
   const completed=dayOf(${JSON.stringify(spanning.completedAt)}),answered=dayOf(${JSON.stringify(answeredDayBefore)});
   const sameDate=(text,label)=>{if(!text.includes(completed)||text.includes(answered))throw Error(label+' does not show the completion date only: '+text);};
   sameDate(items()[0].textContent,'The item');sameDate(itemButton(items()[0],'再練一次').getAttribute('aria-label'),'The item button name');
   click(itemButton(items()[0],'再練一次'));
   await wait(()=>el('#answer')&&el('#practice .redo-origin-banner'),'dates: the redo page');
   sameDate(el('#practice .redo-origin-banner').textContent,'The banner');
   if(el('#practice .redo-origin-banner .eyebrow')?.textContent!=='再練一次')throw Error('The banner eyebrow is not 再練一次: '+el('#practice .redo-origin-banner .eyebrow')?.textContent);
   fill('#answer',${JSON.stringify(redoAnswer)});click('#submit-answer');
   await wait(()=>compare()&&el('#feedback-heading'),'dates: the comparison');
   sameDate(compare().querySelector('.redo-panel').textContent,'The earlier panel');
   noErrors('dates');
   `);
   await leavePage();
   // A choice belongs to the record it was made on (issue 0077): another redo opened in the
   // same page starts from the viewport default, closed at 767 px and open at 768 px.
   const pair=redated(8),pairWeak=weakOf(pair),redoIds=[randomUUID(),randomUUID()];
   for(const id of redoIds){const redo=structuredClone(pairWeak);Object.assign(redo,{id,redoOrigin:{recordId:pairWeak.id,attemptId:pairWeak.attempts.at(-1).id}});redo.attempts=redo.attempts.map(attempt=>({...attempt,id:randomUUID(),transcript:redoAnswer}));pair.records[id]=redo;}
   const pairHelpers=redoHelpers+`
   const isOpen=()=>compare().querySelector('details').open;
   const toggle=async()=>{const done=new Promise(r=>compare().querySelector('details').addEventListener('toggle',r,{once:true}));click(compare().querySelector('details > summary'));await done;};
   const openRecord=async(id,label)=>{
    compare()?.setAttribute('data-before','1');click('nav [data-view="history"]');
    const more=()=>[...document.querySelectorAll('button')].find(b=>b.textContent.startsWith('查看練習')),card=()=>el('.record-card[data-record-id="'+id+'"]');
    await wait(()=>card()||more(),label+': 練習紀錄');if(!card())click(more());await wait(()=>card(),label+': the record card');
    click([...card().querySelectorAll('button')].find(b=>b.textContent.trim()==='查看紀錄'));
    await wait(()=>el('#practice-view').classList.contains('active')&&compare()&&!compare().dataset.before,label+': the comparison');
   };
   const [first,second]=${JSON.stringify(redoIds)};
   `;
   // Coming back to a record is a new page view: opened at 390 px, then another record,
   // then the first again, it is drawn closed (the viewport default), not as left.
   await browser('set','viewport','390','844');
   await browser('open',await serve(pair,demo()));
   await run(pairHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'pair: app ready');watch();await wait(()=>innerWidth===390,'390 px viewport for the pair');
   await openRecord(first,'pair: first redo at 390 px');
   if(isOpen())throw Error('At 390 px the comparison is not drawn closed');
   await toggle();if(!isOpen())throw Error('A click on the summary does not open the comparison at 390 px');
   await openRecord(second,'pair: second redo at 390 px');
   if(isOpen())throw Error('At 390 px another record keeps the open choice made on the first');
   await openRecord(first,'pair: first redo again at 390 px');
   if(isOpen())throw Error('At 390 px the first record, opened again after another, keeps its earlier open choice');
   noErrors('pair at 390 px');
   `);
   await browser('set','viewport','767','900');
   await run(pairHelpers+`await wait(()=>innerWidth===767,'767 px viewport');
   await openRecord(first,'pair: first redo at 767 px');
   if(isOpen())throw Error('At 767 px the comparison is not drawn closed');
   await toggle();if(!isOpen())throw Error('A click on the summary does not open the comparison');
   await openRecord(second,'pair: second redo at 767 px');
   if(isOpen())throw Error('At 767 px another record keeps the open choice made on the first');
   noErrors('pair at 767 px');
   `);
   await browser('set','viewport','768','900');
   await run(pairHelpers+`await wait(()=>innerWidth===768,'768 px viewport');
   await openRecord(first,'pair: first redo at 768 px');
   if(!isOpen())throw Error('At 768 px the comparison is not drawn open');
   await toggle();if(isOpen())throw Error('A click on the summary does not close the comparison');
   await openRecord(second,'pair: second redo at 768 px');
   if(!isOpen())throw Error('At 768 px another record keeps the closed choice made on the first');
   noErrors('pair at 768 px');
   `);
   await browser('set','viewport','1440','900');
   await leavePage();
   // A stale start answered after the learner left the job page: the message does not
   // claim a reload that did not happen, and the page the learner chose stays.
   await browser('open',await serve(redated(8),demo()));
   await run(redoHelpers+`await wait(()=>el('#capture')&&!el('#capture').disabled,'left: app ready');watch();await openJob('left');
   await wait(()=>items().length===1,'left: the due item');
   window.__redoGate=new Promise(r=>{window.__redoRelease=r;});
   click(itemButton(items()[0],'再練一次'));await wait(()=>requests('/api/records/from-redo').length===1,'left: from-redo pending');
   click('nav [data-view="home"]');await wait(()=>el('#home-view').classList.contains('active'),'left: home');
   await fetch('/api/records/'+${JSON.stringify(weak.id)},{method:'DELETE'});
   window.__redoRelease();window.__redoGate=null;
   await wait(()=>requests('/api/records/from-redo')[0].status&&el('#error').textContent.trim(),'left: the stale message');
   if(el('#error').textContent.includes('重新載入')||!el('#error').textContent.includes('不能開始重練'))throw Error('After leaving, the stale message is wrong: '+el('#error').textContent);
   if(!el('#home-view').classList.contains('active'))throw Error('A stale start moved the learner off the page they chose');
   noErrors('left');
   `);
  } finally {
   await leavePage();for(const app of apps)await closeServer(app);
   for(const dir of directories)await rm(dir,{recursive:true,force:true});
  }
 }
 console.log('Browser smoke PASS: fixed self-introduction pinned and labelled, separated question counts, completion and expansion, mock opening; resume default/opt-out, read-aloud (no autoplay, replay, speed, no overlap), three-minute recording with a visible clock, transcript replace/append handoff, retained Answer Recordings with playback and deletion, a full three-question Short Mock Session (no coaching during, skip, summary quoting the learner, per-question feedback on demand), draft failure/reload recovery, feedback retry, key-sentence corrections (normal/retry/no-change/evidence-safe), Focus-Point same-job practice, job-centred Records navigation, optional revision, separate AI assistance, one-answer completion, the dark mock room scoped to its view (listening mode, record control, theme-color reverting), 我的進步 from the rail, truncated job titles and mobile layout.');
}finally{await browser('close').catch(()=>{});if(server)await closeServer(server);if(lowConfidenceServer)await closeServer(lowConfidenceServer);await rm(directory,{recursive:true,force:true});if(lowConfidenceDirectory)await rm(lowConfidenceDirectory,{recursive:true,force:true});}
