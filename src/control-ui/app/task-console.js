'use strict';
// The agent console of a task: its records, history and composer actions.
function taskHistory(item,more=false,retry=false){
  // A merge-recovery resume keeps the provider session but has no history source to read.
  const source=item.externalHistory||item.historyResume;if(!source?.sourceId)return null;const key=`${item.projectId}/${source.sourceId}`;let entry=historyTranscriptCache.get(key);if(!entry){entry={session:null,events:[],messages:[],nextCursor:null,loaded:false,loading:false,error:'',warnings:[]};rememberHistoryTranscript(key,entry);}
  if(!entry.loading&&((!entry.loaded&&!entry.error)||more&&entry.nextCursor||retry)){
    const cursor=more?(entry.nextCursor||item.externalHistory&&entry.pollCursor):null;entry.loading=true;entry.error='';void api(`/tasks/${item.id}/history?${new URLSearchParams({limit:'100',...(cursor?{cursor}:{})})}`).then(response=>{entry.session=response.session;entry.events=[...new Map([...entry.events,...response.events].map(event=>[event.id,event])).values()];entry.messages=[...new Map([...entry.messages,...(response.messages||[])].map(message=>[message.id,message])).values()];entry.nextCursor=response.nextCursor;entry.pollCursor=cursor||'0';entry.warnings=response.warnings||[];entry.loaded=true;}).catch(error=>entry.error=error.message).finally(()=>{entry.loading=false;if(selectedTaskId===item.id&&detailTab!=='info')renderDetail();});
  }
  return entry;
}
// Tasks whose provider session cannot be resumed; their composer starts a new session with the saved history instead.
const historyFallbackTasks=new Set();
function taskConsoleActions(item,run){
  const source=item.externalHistory||item.historyResume,active=run&&['running','waiting','paused'].includes(run.status),hasSource=Boolean(run||source),provider=run?.provider||source?.provider;
  const recordedSession=(item.sessions||[]).some(entry=>entry.provider===provider&&entry.source!=='assigned'),unsupported=hasSource&&!active&&!historyProviders.includes(provider)&&!recordedSession,externalActive=!run&&item.externalHistory&&(['running','waiting','paused'].includes(item.status)||liveSessions.items.some(session=>session.sessionId===source.sessionId));
  const failedResume=!item.queuedContinuation&&run?.status==='failed'&&run.historyResume;
  const resumable=hasSource&&!active&&!externalActive&&!item.archivedAt&&!item.externalDependency,withHistory=resumable&&(unsupported||failedResume||historyFallbackTasks.has(item.id));
  const t=globalThis.AIWSI18n.text,historyTitle=t('Tüm konuşma geçmişi yeni bir oturuma yeniden gönderilir; bu daha fazla token harcar.');
  const send=async text=>{
    if(withHistory){if(!text)throw new Error(t('Yeni oturum için bir talimat yaz.'));await api(`/tasks/${item.id}/messages`,'POST',{text,continueSession:true,allowHistoryFallback:true});historyFallbackTasks.delete(item.id);}
    else if(resumable&&!text){const response=await api(`/tasks/${item.id}/resume-session`,'POST',{});if(selectedTaskId===item.id)detailTab=response.run?.terminalMode==='pty'?'terminal':'console';}
    else try{await api(`/tasks/${item.id}/messages`,'POST',{text,...(hasSource?{continueSession:true}:{})});}
    catch(problem){if(!problem.message.startsWith('HISTORY_FALLBACK_CONFIRMATION:'))throw problem;historyFallbackTasks.add(item.id);renderDetail();throw new Error(t('Oturum devam ettirilemedi. Geçmişle yeni oturum başlatabilirsin.'));}
    await refresh();
  };
  return {composerDisabled:Boolean(externalActive),sendWithoutText:resumable&&!withHistory,sendLabel:withHistory?t('Geçmişle yeni oturum'):resumable?t('Devam ettir'):'',sendTitle:withHistory?historyTitle:resumable?t('Aynı sağlayıcı oturumunu sürdürür; yazdığın talimat varsa onunla, yoksa agent kaldığı yerden kendi devam eder.'):'',composerHint:externalActive?t('Bu oturum harici CLI içinde açık. Komutları kendi terminalinde gönder.'):withHistory?historyTitle:hasSource?t('Devam ettir, aynı sağlayıcı oturumunu sürdürür.'):t('Görev notu olarak kaydedilir. İlk çalışmayı Agentı çalıştır ile başlatabilirsin.'),onSendMessage:send,onInterrupt:run&&['running','waiting'].includes(run.status)?async()=>{await api(`/runs/${run.id}/interrupt`,'POST',{});await refresh();}:null,onDeliverNow:run&&run.status==='running'&&run.terminalMode!=='pty'&&run.pendingCommands?.length?async()=>{await api(`/runs/${run.id}/deliver-now`,'POST',{});await refresh();}:null,onOpenSessionTerminal:async runId=>{localStorage.setItem(`aiws.project-tab.${item.projectId}`,'terminal');selectedTaskId=null;selectedHistory=null;render();await openProjectTerminal(item.projectId,{kind:'agent',provider:state.runs.find(entry=>entry.id===runId)?.provider},null,`/runs/${runId}/session-terminal`);},onAnswerQuestion:answerInputRequest};
}
function historyContextNote(host){
  let note=host.querySelector(':scope > .history-context-note');
  if(!note){note=document.createElement('div');note.className='history-context-note';host.prepend(note);}
  note.replaceChildren();return note;
}
function mountTaskConsole(item,host,scopeRun=null){mountTaskConsoleView(item,host,scopeRun);if(host&&!scopeRun)syncConsoleElsewhere(item,host);}
function mountTaskConsoleView(item,host,scopeRun){
  if(!host)return;
  if(item.externalHistory&&!item.currentRunId){const history=taskHistory(item),source=item.externalHistory,skeleton=host.querySelector(':scope > .console-skeleton');if(!consoleViews.has(`task:${item.id}`)&&history?.loading&&!history.loaded){if(!skeleton)host.innerHTML=consoleSkeletonHtml();return;}skeleton?.remove();const view=mountAgentConsole(host,`task:${item.id}`,{readOnly:['running','waiting','paused'].includes(item.status),...taskConsoleActions(item,null),taskId:item.id,title:history?.session?.title||item.title,workspace:state.projects.find(project=>project.id===item.projectId)?.repositoryPath,agentSourcePath:`/tasks/${item.id}/history/agents`,provider:source.provider,runs:[{id:source.sourceId,taskId:item.id,provider:source.provider,sessionId:source.sessionId,status:'history',startedAt:history?.session?.createdAt||item.createdAt}],events:(history?.events||[]).map(event=>({...event,taskId:item.id,runId:source.sourceId})),messages:(history?.messages||[]).map(message=>({...message,taskId:item.id,runId:source.sourceId})),questions:[]});const note=historyContextNote(host);note.textContent=history?.error|| (history?.loading?globalThis.AIWSI18n.text('Kaynak oturum okunuyor…'):globalThis.AIWSI18n.text('Sağlayıcı oturumundan içe aktarıldı · Salt okunur'));if(history?.error){const retry=document.createElement('button');retry.className='button small';retry.textContent=globalThis.AIWSI18n.text('Yeniden dene');retry.onclick=()=>taskHistory(item,false,true);note.append(retry);}else if(history?.nextCursor){const more=document.createElement('button');more.className='button small';more.textContent=globalThis.AIWSI18n.text('Önceki mesajları yükle');more.disabled=history.loading;more.onclick=()=>taskHistory(item,true);note.append(more);}host.prepend(note);if(skeleton)window.AIWSUI.motion.reveal(view.element);return;}
  const journal=loadTaskJournal(item.id),groups=scopeRun?[]:taskAgentGroups(item),latestGroup=groups.length>1?groups.at(-1):null,inLatest=latestGroup?new Set(latestGroup.runs.map(run=>run.id)):null,ownRecord=record=>!inLatest||!record.runId||inLatest.has(record.runId);
  const history=!inLatest||latestGroup.runs.some(run=>run.historyResume)?taskHistory(item):null,historyRunId=(item.externalHistory||item.historyResume)?.sourceId;
  const firstManagedRun=state.runs.filter(run=>run.taskId===item.id).sort((a,b)=>a.startedAt.localeCompare(b.startedAt))[0];const beforeResume=record=>Date.parse(record.createdAt)<Date.parse(firstManagedRun?.startedAt||item.createdAt);
  // The earlier session shows as its own section only when it has records from before this task resumed it, placed at its first record.
  const oldEvents=(history?.events||[]).filter(beforeResume).map(event=>({...event,taskId:item.id,runId:historyRunId,sequence:Number(/_(\d+)$/.exec(event.id)?.[1]||0)})),oldMessages=(history?.messages||[]).filter(beforeResume).map(message=>({...message,taskId:item.id,runId:historyRunId,sequence:Number(/_(\d+)_user$/.exec(message.id)?.[1]||0)}));
  const currentRun=scopeRun||runById(item.currentRunId);
  const data={taskId:item.id,agentSourcePath:transcriptProviders.includes(currentRun?.provider)?runAgentPath(currentRun.id):null,title:consoleTitle(currentRun)||item.title,workspace:state.projects.find(project=>project.id===item.projectId)?.repositoryPath,terminalRun:currentRun?.terminalMode==='pty'?currentRun:null,runs:[...(history?.session&&(oldEvents.length||oldMessages.length)?[{id:historyRunId,taskId:item.id,provider:history.session.provider,sessionId:history.session.sessionId,startedAt:[...oldEvents,...oldMessages].map(record=>record.createdAt).sort()[0],status:'history'}]:[]),...state.runs.filter(run=>run.taskId===item.id&&(!scopeRun||run.id===scopeRun.id)&&(!inLatest||inLatest.has(run.id)))],events:[...oldEvents,...(scopeRun?taskEvents(item.id).filter(event=>event.runId===scopeRun.id):taskEvents(item.id).filter(ownRecord))],messages:[...oldMessages,...taskMessages(item.id).filter(ownRecord)],questions:state.questions.filter(question=>question.taskId===item.id),...taskConsoleActions(item,currentRun)};
  // A chat opened for the first time shows a skeleton until its journal, its earlier session and its run transcripts are read, then fades in whole. The live terminal stays reachable meanwhile.
  const key=scopeRun?`tile:${scopeRun.id}`:`task:${item.id}`,skeleton=host.querySelector(':scope > .console-skeleton');
  const rootPending=data.terminalRun&&data.agentSourcePath&&rootTranscriptPending(data.agentSourcePath,scheduleRender,data.terminalRun);
  if(!consoleViews.has(key)&&(!journal.loaded||history?.loading&&!history.loaded||pastRunTranscriptsLoading(data)||rootPending&&detailTab!=='terminal')){if(!skeleton)host.innerHTML=consoleSkeletonHtml();return;}
  skeleton?.remove();
  const view=mountAgentConsole(host,key,withPastRunTranscripts(data,item));if(skeleton)window.AIWSUI.motion.reveal(view.element);
  const buttons=taskHistoryButtons(item.id)+runTranscriptButtons(data.runs);
  let older=host.querySelector(':scope > [data-task-history-buttons]');
  if(!buttons)older?.remove();
  else{
    if(!older){older=document.createElement('div');older.dataset.taskHistoryButtons='';host.prepend(older);}
    if(older.dataset.taskHistoryButtons!==buttons||older.querySelector(':disabled')){
      older.innerHTML=buttons;older.dataset.taskHistoryButtons=buttons;
    }
  }
  if(!scopeRun){mountTaskAgentSessions(item,host,groups);mountHandoffNotice(item,host,state.runs.find(run=>run.id===item.currentRunId));mountQueuedHistoryNotice(item,host);}
  if(item.historyTransfer){const note=historyContextNote(host),details=document.createElement('details'),summary=document.createElement('summary'),transcript=document.createElement('pre');summary.textContent=globalThis.AIWSI18n.text('Aktarılan konuşma geçmişi');transcript.textContent=item.historyTransfer.transcript;details.append(summary,transcript);note.append(details);for(const warning of item.historyTransfer.warnings){const line=document.createElement('p');line.textContent=warning;note.append(line);}host.prepend(note);}
  if(history){const note=historyContextNote(host);note.innerHTML=`<span>${history.loading?globalThis.AIWSI18n.text('Önceki oturum okunuyor…'):history.error?esc(history.error):globalThis.AIWSI18n.text('Önceki oturum ve yeni çalışma birlikte gösteriliyor.')}</span>${history.error?globalThis.AIWSI18n.text('<button type="button" class="button small" data-history-retry>Yeniden dene</button>'):history.nextCursor?globalThis.AIWSI18n.template`<button type="button" class="button small" data-history-more ${history.loading?'disabled':''}>Önceki mesajları yükle</button>`:''}`;host.prepend(note);note.querySelector('[data-history-retry]')?.addEventListener('click',()=>{taskHistory(item,false,true);renderDetail();});note.querySelector('[data-history-more]')?.addEventListener('click',()=>{taskHistory(item,true);renderDetail();});}
}
