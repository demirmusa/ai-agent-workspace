'use strict';
// Rendering the task detail panel of the selected task or history session.
let detailFoldTaskId=null;
function renderDetail(){
  if(selectedTaskId!==detailFoldTaskId){
    openActivityEntries.clear();openRunSummaries.clear();openCopyFields.clear();detailFoldTaskId=selectedTaskId;
  }
  const item=task(),panel=$('#task-panel');if(childAgentSelection?.taskId&&childAgentSelection.taskId!==item?.id)closeChildAgent(false);if(!item&&!selectedHistory){if(!footerChangesOpen())closeChildAgent(false);for(const target of panel.querySelectorAll('form,[data-info-row="model"]'))target.dispatchEvent(new Event('modalreset'));finishDetailResize();panel.hidden=true;applyDetailWidth();return;}
  if(selectedHistory){const history=selectedHistory,session=history.session;detailFrame({key:`${history.external?'external':'history'}:${history.projectId}/${history.id}`,title:session.title||globalThis.AIWSI18n.text('Geçmiş oturum'),status:history.external?(session.active===false?globalThis.AIWSI18n.text('Harici oturum kapandı'):globalThis.AIWSI18n.text('Harici canlı oturum')):globalThis.AIWSI18n.text('Geçmiş oturum'),statusKey:history.external&&session.active!==false?'running':'',information:globalThis.AIWSI18n.template`<dl class="task-meta"><dt>Sağlayıcı</dt><dd>${providerIcon(session.provider)} ${esc(providers[session.provider])}</dd><dt>Oturum</dt><dd><code>${esc(session.sessionId)}</code></dd><dt>Proje klasörü</dt><dd>${esc(session.cwd)}</dd><dt>Güncellendi</dt><dd>${esc(dateTime(session.updatedAt))}</dd></dl>${history.external?globalThis.AIWSI18n.text('<p class="field-info">Harici CLI oturumu salt okunur izleniyor. Terminal girişi kendi sağlayıcı penceresinde kalır; çalışan oturum burada yeniden başlatılmaz.</p>'):globalThis.AIWSI18n.template`<p class="field-info">Geçmiş salt okunurdur. Devam et, aynı sağlayıcının mevcut oturumunu sürdürür.</p><button class="button primary" data-history-continue ${!session.canResume||history.loading?'disabled':''}>Devam et →</button>`}`,mount:host=>mountHistoryConsole(history,host)});return;}
  // The information panel and console share a task's loaded journal pages.
  loadTaskJournal(item.id);
  // First page of runs and questions, followed by explicit reads of earlier pages.
  loadTaskRecords(item.id);
  const run=state.runs.find(value=>value.id===item.currentRunId),active=run&&['running','waiting','paused'].includes(run.status),agent=run?.executionSnapshot?.agent||(!run?taskAgent(item):null);
  if(infoEdit.taskId!==item.id)infoEdit={taskId:item.id,description:null,status:'',error:'',provider:null};
  const draft=document.querySelector('#info-description');if(draft&&infoEdit.description!==null)infoEdit.description=draft.value;
  const information=()=>taskInformationHtml(item,run,active,agent);
  detailFrame({key:`task:${item.id}`,title:item.title,titleControl:taskTitleControl(item),taskKey:taskKeyButton(item),status:statuses[item.status],statusKey:item.status,...(()=>{const primary=headerRunAction(item,run,active),pinned=/data-(?:move|archive)-task/.test(primary);return {actions:pinned?primary:'',menu:globalThis.AIWSI18n.template`${pinned?'':primary}${runControls(run)}${!active&&!item.externalDependency?'<button class="button small ghost" data-action="fork-task">Fork</button>':''}${run&&!item.externalDependency&&!item.archivedAt?globalThis.AIWSI18n.text('<button class="button small ghost" data-action="handoff-task">Başka agentla devam et</button>'):''}<button class="button small ghost danger" data-action="delete-task">Sil</button>${window.AIWSPlugins?.taskActionsHtml(item)||''}`};})(),information,terminalAvailable:run?.terminalMode==='pty',changes:taskSideTabs(item),mount:host=>mountTaskConsole(item,host),pluginTabs:window.AIWSPlugins?.detailTabs(item)||[],mountPlugin:(host,tab)=>window.AIWSPlugins?.mountDetailTab(host,tab,item)});
  if(detailTab==='info'){enhanceTaskInformation(item);window.AIWSPlugins?.mountTaskDetail($('#task-panel'),item);}
  if(childAgentSelection?.kind==='session')renderChildAgent();
}
