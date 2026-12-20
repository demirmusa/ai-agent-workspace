'use strict';
// Applying server state and the live event stream.
// Consoles of deleted tasks are closed and destroyed with them.
function dropRemovedTaskConsoles(narrowed=false){
  if(consoleViews.size){
    const taskIds=new Set(state.tasks.map(task=>`task:${task.id}`)),runIds=new Set(state.runs.map(run=>`tile:${run.id}`));
    for(const [id,view] of consoleViews)if((id.startsWith('task:')&&!taskIds.has(id))||(id.startsWith('tile:')&&!runIds.has(id))||
      narrowed&&(id.startsWith('history:')||id.startsWith('external:'))){
      floatingConsoles.get(view.element)?.close();view.controller.destroy();consoleViews.delete(id);
    }
  }
  if(narrowed&&sessionWorkspace)for(const run of sessionWorkspace.items)if(run.taskId&&!runById(run.id))forgetTerminalPane(sessionWorkspace,run.id);
  if(!projectShells.size&&!deferredShellReads.size)return;
  const projectIds=visibleProjectIds(state);
  const allowed=id=>projectIds.has(id)&&canDo('terminal',id);
  for(const id of deferredShellReads)if(!allowed(id))deferredShellReads.delete(id);
  for(const [id,entry] of projectShells)if(!allowed(id)){
    for(const run of entry.items)if(sessionWorkspace?.views.has(run.id))forgetTerminalPane(sessionWorkspace,run.id);
    for(const runId of [...entry.views.keys()])forgetTerminalPane(entry,runId);
    entry.element.remove();projectShells.delete(id);
  }
}
// The first state the page receives, from the event stream or a state read.
let resolveFirstState;const firstState=new Promise(resolve=>{resolveFirstState=resolve;});
// A performance mark when it arrives: the startup measurement (wiki/Development.md, Performance) reads it, and DevTools shows it.
void firstState.then(()=>performance.mark('aiws:first-state'));
// A full state holds the live tasks, runs and questions; the records views loaded beside them stay. The page may have
// missed their changes when the state is the first of an event stream connection (`fresh`) or a read while no stream is
// live: then they are read again (app/task-pages.js).
// A full broadcast after the first also names the records that went away and were created (`records`), as a patch does.
function applyState(data,delta,{deferRender=false,fresh=false,records=null}={}) {
  const snapshot='schemaVersion' in data,visible=snapshot&&narrowedReadScope(data);
  if(snapshot)refreshDashboard();
  if(visible){
    accessEpoch++;
    // A reconnect can carry only the journal delta since the previous audience's cursor.
    // Forget the old tail immediately, then ask for a complete tail in the new scope.
    needJournal=!('events' in data&&'messages' in data);
    data.events??=[];data.messages??=[];
    for(const key of Object.keys(state))if(!(key in data))delete state[key];
  }else if(snapshot&&'events' in data&&'messages' in data)needJournal=false;
  stateReceivedAt=Date.now();stateVersion++;if('events' in data||'messages' in data){journalVersion++;forgetTaskJournals();}
  // A full broadcast carries changed records outside its live snapshot separately. Update held records
  // before keepLoadedRecords combines them with that snapshot.
  for(const [key,change] of Object.entries(records||{}))state[key]=applyCollectionChange(key,change,true);
  if(snapshot)keepLoadedRecords(data,Boolean(visible)||fresh||!streamLive,visible);
  if(data.aiProviders)applyAIProviders(data.aiProviders);
  // A full state (every one carries schemaVersion) without an access summary belongs to someone who may do everything.
  if(snapshot&&!('access' in data))delete state.access;
  Object.assign(state,data);
  if(visible)releaseRestrictedViews(visible);
  syncAccess();
  if(data.aiProviders||data.settings)window.AIWSVoice?.refresh();
  if(data.settings)applyTerminalGpu();
  applyOptimisticMoves();applyPendingTaskEdits();if(delta)mergeJournal(delta);
  notifyInputRequests();notifyOrganizations();aiNoticeTasks();
  if(selectedHistory&&!selectedHistory.external&&!state.projects.some(project=>project.id===selectedHistory.projectId))selectedHistory=null;
  dropRemovedTaskConsoles(Boolean(visible));
  // A reconnect may have missed a shells event such as a rename. Refresh only workspaces already opened.
  if(fresh)for(const id of projectShells.keys())void loadProjectShells(id);
  // Run clocks count on from the moment their reported active time arrived; finished or removed runs are forgotten.
  if('runs' in data){runClockReceivedAt.clear();for(const run of state.runs)runClockReceivedAt.set(run.id,stateReceivedAt);}
  // A project that went away gives its place to the first project of the open workspace (app/workspaces.js); an empty workspace keeps none open.
  if (!state.projects.some(item => item.id === projectId) && !isGeneralProject(projectId)) projectId = workspaceProjects()[0]?.id || null;
  window.AIWSPlugins?.stateChanged(Boolean(visible));removedRecordIds=new Set();createdRecordIds={tasks:new Set(),runs:new Set()};
  if(deferRender&&!visible)scheduleRender();else render();
  if(visible&&needJournal)void refresh();
  resolveFirstState();
}
// Broadcasts after the first carry only what changed (control-server/http/state-patches.ts): whole top-level values and,
// per collection, the records that changed and the ids that went away. A changed record keeps its place and a new one
// is appended, as on the server; only the small catalogs users reorder (projects, agents, ...) carry their new order.
// A changed task, run or question outside the live state travels too (a task that was just done, a new backlog task): the
// page keeps it with the records it loaded (app/task-pages.js).
/**
 * Ids the latest patch removed, and ids of records it carries that were just created (the server's `created`): plugin
 * events and the AI workspace tell a deleted or new task from one the page merely stopped or started holding.
 */
let removedRecordIds=new Set(),createdRecordIds={tasks:new Set(),runs:new Set()};
function applyStatePatch(patch,delta){
  // A broadcast that changed nothing the page keeps (a timer, a save) costs no render.
  if(!patch.values&&!patch.collections&&!delta?.events?.length&&!delta?.messages?.length)return;
  const data={...patch.values};
  for(const [key,change] of Object.entries(patch.collections||{}))data[key]=applyCollectionChange(key,change,false);
  applyState(data,delta,{deferRender:true});
}
function applyCollectionChange(key,change,allOutside){
    const records=new Map((state[key]||[]).map(item=>[item.id,item]));
    if(change.remove?.length)dashboardRecordChanged(key,null,null);
    for(const id of change.remove||[]){liveRecordIds[key]?.delete(id);recordGone(id);if(records.delete(id))removedRecordIds.add(id);}
    for(const id of change.created||[])createdRecordIds[key]?.add(id);
    // A changed record the page does not hold joins it only when a view could show it (heldRecordWanted), so the
    // records of other projects do not pile up in the page.
    const outside=new Set(change.outside);
    for(const item of change.upsert||[]){
      dashboardRecordChanged(key,records.get(item.id),item);
      if(recheckRunning)patchedRecordIds.add(item.id);
      goneRecordIds.delete(item.id);
      const live=!allOutside&&!outside.has(item.id);
      if(live)liveRecordIds[key]?.add(item.id);else liveRecordIds[key]?.delete(item.id);
      if(records.has(item.id)||live||heldRecordWanted(key,item,change.created))records.set(item.id,item);
    }
    return change.order?change.order.map(id=>records.get(id)).filter(Boolean):[...records.values()];
}
// Live journal entries join the newest entries of the whole journal and the task journals the page keeps (app/task-journal.js).
function mergeJournal(update) {
  if(!update.events?.length&&!update.messages?.length)return;
  for(const kind of JOURNAL_KINDS)state[kind]=mergeJournalEntries(state[kind]||[],update[kind],TASK_JOURNAL_PAGE);
  mergeTaskJournals(update);journalVersion++;
}
function applyActivityUpdate(update) {
  mergeJournal(update);stateVersion++;
  for(const patch of update.runs||[]){const run=runById(patch.id);if(run){
    if(patch.usage&&(patch.usage.totalTokens!==run.usage?.totalTokens||patch.usage.costUsd!==run.usage?.costUsd))refreshDashboard();
    Object.assign(run,patch);if(typeof patch.activeMs==='number')runClockReceivedAt.set(run.id,Date.now());
  }}
  // The summaries of the tasks the entries belong to (their message count and newest events).
  for(const patch of update.tasks||[]){const item=taskById(patch.id);if(item)item.journal=patch.journal;}
  scheduleRender();
}
// The journal cursor of the last stream message that carried one (its `id`): a reconnect sends it back as Last-Event-ID
// and receives exactly the journal entries it missed (control-server/http/state-stream.ts).
let streamLive=false,streamController,streamCursor='';
function discardSignedOutState(){
  if(!state.schemaVersion)return;
  streamController?.abort();streamLive=false;window.AIWSTerminal?.subscribe?.(null);
  streamGeneration++;streamCursor='';appliedStateRevision=0;authSessionLoad=null;
  applyState({...emptyUiState(),schemaVersion:0,access:{roles:{},actions:{}}});
}
let narrowTerminalFeed=true;
function terminalSubscription(subscription){
  if (!subscription || !narrowTerminalFeed) { window.AIWSTerminal?.subscribe?.(); return; }
  const controller=streamController,generation=streamGeneration;
  window.AIWSTerminal?.subscribe?.(async terminals=>{
    try {
      await api('/events','PUT',{subscription,terminals},{quiet:true,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
    } catch {
      // A proxy may not allow PUT. Reconnect once with the original unfiltered feed.
      if(generation!==streamGeneration||!streamLive||controller!==streamController||controller.signal.aborted)return;
      narrowTerminalFeed=false;
      window.AIWSTerminal.subscribe(null);
      void stream();
    }
  });
}
async function stream() {
  streamLive=false;streamGeneration++;
  streamController?.abort(); streamController = new AbortController();
  const controller = streamController;
  while(!controller.signal.aborted) {
    try {
      const response = await fetch('/api/events',{headers:{...(token ? {Authorization:`Bearer ${token}`} : {}),...(streamCursor&&!needJournal ? {'Last-Event-ID':streamCursor} : {})},signal:controller.signal});
      if(controller.signal.aborted)return;
      if (!response.ok) { if(response.status === 401) void showSignInDialog(); throw new Error(globalThis.AIWSI18n.text('Canlı bağlantı kurulamadı')); }
      connection(true);
      // Search only newly received text for frame boundaries; rescanning a large
      // initial state on every network chunk is quadratic.
      const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', scanned = 0;
      while(true) { const {value,done} = await reader.read(); if(controller.signal.aborted)return; if(done) break; buffer += decoder.decode(value,{stream:true}).replace(/\r\n/g,'\n'); let split; while((split=buffer.indexOf('\n\n',Math.max(0,scanned-1))) !== -1) { const frame=buffer.slice(0,split); buffer=buffer.slice(split+2); scanned=0; const lines=frame.split('\n'),payload=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n'),id=lines.findLast(line=>line.startsWith('id:')); if(payload) handleStreamEvent(JSON.parse(payload)); if(id!==undefined) streamCursor=id.slice(3).trim(); } scanned=buffer.length; }
    } catch { if(controller.signal.aborted) return; }
    if(controller.signal.aborted)return;
    window.AIWSTerminal?.subscribe?.(null);
    streamLive=false; connection(false); await new Promise(resolve=>setTimeout(resolve,2500));
  }
}
function handleStreamEvent(event){
  if(event.type==='state'){
    const fresh=!streamLive&&!event.patch;
    // A restarted controller may have a lower revision. A read from the previous
    // connection cannot be compared to the new stream even if the numbers match.
    if(fresh){streamGeneration++;appliedStateRevision=0;streamLive=true;}
    noteStateRevision(event.revision);
    if(event.patch)applyStatePatch(event.patch,event.delta);
    else applyState(event.state,event.delta,{deferRender:true,fresh,records:event.records});
    if(fresh)terminalSubscription(event.subscription);
  }
  else if(event.type==='update')applyActivityUpdate(event);
  else if(event.type==='draft')aiWorkspaceActivity(event);
  else if(event.type==='organize')organizeProgress(event);
  else if(event.type==='terminal')window.AIWSTerminal?.receive(event.runId,event.offset,event.data);
  else if(event.type==='shells')projectShellsChanged(event);
  else if(event.type==='files')projectFilesChanged(event);
  else if(event.type==='plugins')void window.AIWSPlugins?.reload();
}
window.addEventListener('pagehide',()=>streamController?.abort());
