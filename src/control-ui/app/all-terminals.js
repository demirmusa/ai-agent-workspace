'use strict';
// The Terminal tab of All projects: the project Terminal tab's workspace showing the terminals of every project and the
// task sessions opened here. Project terminals stay owned by their project (project-terminals.js); this workspace shows
// them in panes of its own and sends their actions to the owner. A project terminal is shown here only once the user picks
// it from the + menu, drops its project here or opens it here; hiding its pane keeps it running and leaves its project untouched. Closing a
// session's pane only hides it.
const allTerminalsVisible=()=>activeScreen==='overview'&&overviewTab()==='terminal';
function terminalOwnerId(runId){for(const [id,entry] of projectShells)if(entry.items.some(item=>item.id===runId&&!item.taskId))return id;return null;}
const terminalItemProject=item=>item?.taskId?state.tasks.find(task=>task.id===item.taskId)?.projectId:terminalOwnerId(item?.id);
const saveSessionTerminals=entry=>storeSessionValue('aiws.session-terminals',JSON.stringify(entry.open));
const saveShownTerminals=entry=>storeSessionValue('aiws.session-terminals-shown',JSON.stringify(entry.shown));
const savedList=key=>{let saved=null;try{saved=JSON.parse(localStorage.getItem(key)||'null');}catch{saved=null;}return Array.isArray(saved)?saved.filter(id=>typeof id==='string'):[];};
const hideTerminalButton=(item,title)=>terminalPaneButton('hide',`data-terminal-hide="${esc(item.id)}"`,globalThis.AIWSI18n.text('Terminali gizle · Projesinde çalışmaya devam eder'),`${title} ${globalThis.AIWSI18n.text('terminalini gizle')}`);
function sessionTerminals(){
  if(sessionWorkspace)return sessionWorkspace;
  const element=document.createElement('section');element.className='project-terminal session-terminal';element.innerHTML=terminalShellHtml();
  element.querySelector('[data-terminal-grid]').setAttribute('aria-label',globalThis.AIWSI18n.text('Tüm proje terminalleri'));
  const plain=item=>plainTerminalParts(terminalOwnerId(item.id));
  const entry=terminalWorkspace(element,{storageKey:'aiws.session-terminal-layout',update:updateSessionTerminals,titles:allTerminalTitles,
    status:item=>item.taskId?sessionStatus(item):terminalStatus(item),content:(item,host)=>item.taskId?runPaneParts.content(item,host):false,
    paneClose:(item,title)=>item.taskId?runPaneParts.close(item,title):plain(item).close(item,title),
    paneHead:(item,title,status,multiple)=>item.taskId?runPaneParts.head(item,title,status,multiple):plain(item).head(item,title,status,multiple)+hideTerminalButton(item,title),
    exitHtml:(item,status)=>item.taskId?runPaneParts.exit(item,status):plain(item).exit(item,status),
    terminal:item=>item.taskId?runTerminalOptions(item):plain(item).terminal(item),close:closeSessionTerminal,
    rename:runId=>{const owner=terminalOwnerId(runId);if(owner)startTerminalRename(owner,runId,sessionWorkspace);else selectTerminal(sessionWorkspace,runId,{focus:true});},
    restart:runId=>{const owner=terminalOwnerId(runId);if(owner)return restartProjectTerminal(owner,runId);},
    toTask:runId=>{const owner=terminalOwnerId(runId);if(owner)return convertProjectTerminal(owner,runId);}});
  // Runs that ended while the page was closed are not reopened.
  Object.assign(entry,{root:element,loaded:false,emptyHtml:'',menuHtml:'',open:savedList('aiws.session-terminals').filter(id=>activeRun(state.runs.find(run=>run.id===id))),shown:savedList('aiws.session-terminals-shown')});
  element.addEventListener('click',event=>{
    const target=event.target.closest('button');if(!target||target.disabled)return;
    if(target.hasAttribute('data-terminal-menu'))setTerminalMenu(entry);
    else if(target.dataset.terminalOpen){setTerminalMenu(entry,false);const [kind,provider,account]=target.dataset.terminalOpen.split(':');if(kind==='session')openSessionTerminal(provider);else if(kind==='terminal')showAllProjectTerminal(provider);else void openAllProjectTerminal(kind==='agent'||kind==='login'?{kind,provider,...(account?{account}:{})}:{kind:'shell'});}
    else if(target.hasAttribute('data-terminal-agents-refresh')){void loadTerminalAgents(true);loadTerminalAccounts();updateSessionTerminals();}
    else if(target.dataset.terminalHide)hideAllProjectTerminal(target.dataset.terminalHide);
    else if(target.hasAttribute('data-shell-close'))void closeAllSessionTerminals();
  });
  element.querySelector('[data-terminal-menu-list]').addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setTerminalMenu(entry,false);element.querySelector('[data-terminal-menu]').focus();return;}
    window.AIWSUI.menuNavigate(event,event.currentTarget);
  });
  for(const type of ['dragover','drop'])element.addEventListener(type,event=>{
    if(!draggedProject||!allTerminalsVisible())return;
    event.preventDefault();
    if(type==='drop')void showProjectTerminals(draggedProject);
  },true);
  sessionWorkspace=entry;return entry;
}
// Panes name their project, as terminals of different projects sit side by side.
function allTerminalTitles(items){
  const own=new Map();for(const [,shell] of projectShells)for(const [id,title] of terminalTitles(shell.items.filter(item=>!item.taskId)))own.set(id,title);
  return new Map(items.map(item=>{const name=state.projects.find(value=>value.id===terminalItemProject(item))?.name,title=item.taskId?consoleTitle(item):own.get(item.id);return [item.id,name?`${name} · ${title}`:title];}));
}
// A new terminal opens in the focused pane's project, then the open project.
function allTerminalTarget(){
  const entry=sessionTerminals(),projects=workspaceProjects().filter(item=>canDo('terminal',item.id)),known=id=>projects.some(item=>item.id===id)?id:null;
  return known(terminalItemProject(entry.items.find(item=>item.id===entry.selected)))||known(projectId)||projects[0]?.id||null;
}
function allTerminalMenuHtml(){
  const target=allTerminalTarget(),t=globalThis.AIWSI18n.text;if(!target)return `<p class="terminal-menu-empty">${esc(t('Başlamak için ilk projeni oluştur.'))}</p>`;
  const projects=new Set(workspaceProjects().map(item=>item.id)),runs=sessionRuns().filter(run=>projects.has(taskById(run.taskId)?.projectId));
  return terminalMenuHtml(terminalSessionItems(runs,sessionTerminals().open,true),projectTerminalItems());
}
// The terminals of the open workspace's projects; the ones not shown here are offered so the user can bring them back.
function projectTerminalItems(){
  const t=globalThis.AIWSI18n.text,shown=sessionTerminals().shown,items=workspaceProjects().flatMap(project=>(projectShells.get(project.id)?.items||[]).filter(item=>!item.taskId));
  if(!items.length)return `<p class="terminal-menu-empty">${esc(t('Projelerde açık terminal yok.'))}</p>`;
  const titles=allTerminalTitles(items);
  return items.map(item=>{const title=titles.get(item.id),status=terminalStatus(item);return `<button type="button" role="menuitem" class="terminal-menu-item" data-terminal-open="terminal:${esc(item.id)}" aria-current="${shown.includes(item.id)}" title="${esc(title)}">${terminalItemIcon(item)}<span><strong>${esc(title)}</strong><small>${esc(status.label)}</small></span></button>`;}).join('');
}
// Shows a project terminal in a pane; its view and output load only now.
function showAllProjectTerminal(runId){
  const entry=sessionTerminals();if(!terminalOwnerId(runId))return;
  if(!entry.shown.includes(runId)){entry.shown.push(runId);saveShownTerminals(entry);insertTerminalPane(entry,runId);}
  updateSessionTerminals();selectTerminal(entry,runId,{focus:true});
}
// A sidebar drop takes a snapshot of the project's panes, including task sessions opened in its Terminal tab.
async function showProjectTerminals(id){
  if(!canDo('terminal',id))return;
  const source=shellEntry(id);
  if(!source.loading&&(!source.loaded||source.error))await loadProjectShells(id);
  if(source.loading)await source.read;
  if(!allTerminalsVisible()||projectShells.get(id)!==source||!canDo('terminal',id)||!workspaceProjects().some(project=>project.id===id))return;
  if(source.error){toast(source.error);return;}
  syncProjectSessions(id,source);
  if(!source.items.length){toast(globalThis.AIWSI18n.text('Bu projede açık terminal yok'));return;}
  const entry=sessionTerminals(),added=[];
  for(const item of source.items){
    const list=item.taskId?entry.open:entry.shown;
    if(list.includes(item.id))continue;
    list.push(item.id);added.push(item.id);
  }
  if(added.length){
    appendProjectLayout(entry,source,added);
    saveShownTerminals(entry);saveSessionTerminals(entry);
    updateSessionTerminals();
  }
  selectTerminal(entry,added[0]||source.selected||source.items[0].id,{focus:true});
}
// Hides a project terminal from All projects only: the terminal keeps running and its project's workspace is not touched.
function hideAllProjectTerminal(runId){
  const entry=sessionTerminals();if(!entry.shown.includes(runId))return;
  entry.shown=entry.shown.filter(id=>id!==runId);saveShownTerminals(entry);forgetTerminalPane(entry,runId);updateSessionTerminals();
  const next=entry.selected;if(next)requestAnimationFrame(()=>{if(entry.selected===next)entry.views.get(next)?.view?.terminal?.focus?.();});
}
async function openAllProjectTerminal(spec,placement=null,target=allTerminalTarget()){
  const entry=sessionTerminals();if(!target)return;
  const run=await openProjectTerminal(target,spec);if(!run)return;
  if(!entry.shown.includes(run.id)){entry.shown.push(run.id);saveShownTerminals(entry);}
  if(placement)insertTerminalPane(entry,run.id,placement);
  selectTerminal(entry,run.id,{focus:true});
}
function updateSessionTerminals(){
  const entry=sessionTerminals(),element=entry.element,before=JSON.stringify(entry.open),t=globalThis.AIWSI18n;
  entry.open=entry.open.filter(id=>state.runs.some(run=>run.id===id));if(JSON.stringify(entry.open)!==before)saveSessionTerminals(entry);
  // Only the open workspace's terminals show (app/workspaces.js); the others stay in the saved lists for when their workspace opens.
  const shells=workspaceProjects().filter(item=>projectHasShells(item.id)).map(item=>projectShells.get(item.id)),inWorkspace=openWorkspaceFilter();
  // A shown terminal is forgotten once its project has loaded without it.
  const pending=state.projects.some(item=>projectHasShells(item.id)&&!projectShells.get(item.id)?.loaded);
  const shownBefore=entry.shown.length;entry.shown=entry.shown.filter(id=>pending||terminalOwnerId(id));if(entry.shown.length!==shownBefore)saveShownTerminals(entry);
  entry.items=[...shells.flatMap(shell=>shell?.items.filter(item=>!item.taskId&&entry.shown.includes(item.id))||[]),...entry.open.map(id=>state.runs.find(run=>run.id===id)).filter(run=>inWorkspace(terminalItemProject(run)))];
  for(const runId of [...entry.views.keys()])if(!entry.items.some(item=>item.id===runId)){const items=entry.items;forgetTerminalPane(entry,runId);entry.items=items;}
  // A saved layout also names terminals still loading; it is applied once every project has answered.
  entry.loaded=shells.every(shell=>shell&&(shell.loaded||shell.error));
  if(entry.loaded||entry.items.length)renderTerminalPanes(entry);
  const selected=entry.items.find(item=>item.id===entry.selected),project=state.projects.find(item=>item.id===terminalItemProject(selected));
  const path=selected?.workspacePath||project?.repositoryPath||'',pathElement=element.querySelector('[data-shell-path]');pathElement.textContent=path;pathElement.title=path;
  element.querySelector('[data-shell-status]').textContent=selected?[project?.name,(selected.taskId?sessionStatus(selected):terminalStatus(selected)).label].filter(Boolean).join(' · '):'';
  element.querySelector('[data-shell-close]').hidden=!entry.items.length;element.querySelector('[data-terminal-menu]').disabled=!workspaceProjects().length;
  syncTerminalQuick(entry);
  syncTerminalMenu(entry,allTerminalMenuHtml);
  const minimized=terminalStageMinimized(entry),empty=element.querySelector('[data-terminal-empty]'),showEmpty=!entry.items.length&&entry.loaded||minimized;empty.hidden=!showEmpty;
  if(showEmpty){const html=minimized?terminalEmptyHtml('minimized'):t.template`<div class="terminal-empty-card"><div class="terminal-empty-glyph" aria-hidden="true">&gt;_</div><h2>Açık terminal yok</h2><p>Açık terminallerini görmek için kenar çubuğundan bir projeyi buraya sürükle. + ile tek bir terminal veya canlı oturum seçebilir ya da yeni terminal açabilirsin.</p><div class="terminal-empty-actions"><button type="button" class="button" data-overview-tab="sessions">Canlı oturumlar</button></div></div>`;if(entry.emptyHtml!==html){empty.innerHTML=html;entry.emptyHtml=html;}}
}
// Opens a task session in a pane and shows the tab.
function openSessionTerminal(runId){
  const entry=sessionTerminals();if(!state.runs.some(run=>run.id===runId))return;
  if(!entry.open.includes(runId)){entry.open.push(runId);insertTerminalPane(entry,runId);saveSessionTerminals(entry);}
  showOverviewTab('terminal');selectTerminal(entry,runId,{focus:true});
}
function closeSessionTerminal(runId){
  const entry=sessionTerminals(),owner=terminalOwnerId(runId);
  if(owner)return closeProjectTerminal(owner,runId);
  if(!entry.open.includes(runId))return;
  entry.open=entry.open.filter(id=>id!==runId);saveSessionTerminals(entry);forgetTerminalPane(entry,runId);updateSessionTerminals();
  const next=entry.selected;if(next)requestAnimationFrame(()=>{if(entry.selected===next)entry.views.get(next)?.view?.terminal?.focus?.();});
}
// One confirmation closes the project terminals shown here; hidden ones keep running, and task sessions only leave their panes.
async function closeAllSessionTerminals(){
  const entry=sessionTerminals(),shown=entry.items.filter(item=>!item.taskId).map(item=>item.id);
  if(shown.length&&!await confirmModal(globalThis.AIWSI18n.text('Tüm terminaller kapatılsın mı?'),globalThis.AIWSI18n.text('Çalışan işlemler sonlandırılır.'),{confirmLabel:globalThis.AIWSI18n.text('Tümünü kapat'),danger:true}))return;
  for(const runId of entry.open)forgetTerminalPane(entry,runId);entry.open=[];saveSessionTerminals(entry);
  await Promise.all(shown.map(runId=>{const owner=terminalOwnerId(runId);return owner&&closeProjectTerminal(owner,runId,true);}));updateSessionTerminals();
}
function renderAllTerminals(){
  const entry=sessionTerminals(),board=$('#board');board.className='board project-terminal-board session-terminal-board';
  if(entry.element.parentElement!==board)board.replaceChildren(entry.element);
  if(!terminalAgents.items&&!terminalAgents.loading)void loadTerminalAgents();
  updateSessionTerminals();for(const pane of entry.views.values())pane.view?.resize();
}
window.addEventListener('pagehide',()=>{for(const pane of sessionWorkspace?.views.values()||[])pane.view?.destroy();});
