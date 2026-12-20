'use strict';
// Applying server state and the live event stream.
// Consoles of deleted tasks are closed and destroyed with them.
function dropRemovedTaskConsoles(){const taskIds=new Set(state.tasks.map(task=>`task:${task.id}`)),runIds=new Set(state.runs.map(run=>`tile:${run.id}`));for(const [id,view] of consoleViews)if((id.startsWith('task:')&&!taskIds.has(id))||(id.startsWith('tile:')&&!runIds.has(id))){floatingConsoles.get(view.element)?.close();view.controller.destroy();consoleViews.delete(id);}const projectIds=new Set([...state.projects.map(item=>item.id),...(state.generalWorkspace?[state.generalWorkspace.id]:[])]);for(const [id,entry] of projectShells)if(!projectIds.has(id)){for(const runId of [...entry.views.keys()])forgetTerminalPane(entry,runId);projectShells.delete(id);}}
// The first state the page receives, from the event stream or a state read.
let resolveFirstState;const firstState=new Promise(resolve=>{resolveFirstState=resolve;});
// A performance mark when it arrives: the startup measurement (wiki/Development.md, Performance) reads it, and DevTools shows it.
void firstState.then(()=>performance.mark('aiws:first-state'));
function applyState(data,delta,{deferRender=false}={}) {
  stateReceivedAt=Date.now();stateVersion++;if('events' in data||'messages' in data){journalVersion++;forgetTaskJournals();}
  if(data.aiProviders)applyAIProviders(data.aiProviders);
  // A full state (every one carries schemaVersion) without an access summary belongs to someone who may do everything.
  if('schemaVersion' in data&&!('access' in data))delete state.access;
  Object.assign(state,data);syncAccess();
  if(data.aiProviders||data.settings)window.AIWSVoice?.refresh();
  if(data.settings)applyTerminalGpu();
  applyOptimisticMoves();applyPendingTaskEdits();if(delta)mergeJournal(delta);
  notifyInputRequests();notifyOrganizations();aiNoticeTasks();
  if(selectedHistory&&!selectedHistory.external&&!state.projects.some(project=>project.id===selectedHistory.projectId))selectedHistory=null;
  dropRemovedTaskConsoles();
  // Run clocks count on from the moment their reported active time arrived; finished or removed runs are forgotten.
  if('runs' in data){runClockReceivedAt.clear();for(const run of state.runs)runClockReceivedAt.set(run.id,stateReceivedAt);}
  // A project that went away gives its place to the first project of the open workspace (app/workspaces.js); an empty workspace keeps none open.
  if (!state.projects.some(item => item.id === projectId) && !isGeneralProject(projectId)) projectId = workspaceProjects()[0]?.id || null;
  window.AIWSPlugins?.stateChanged();
  if(deferRender)scheduleRender();else render();
  resolveFirstState();
}
// Broadcasts after the first carry only what changed (control-server/http/state-patches.ts): whole top-level values and,
// per collection, the records that changed and the ids that went away. A changed record keeps its place and a new one
// is appended, as on the server; only the small catalogs users reorder (projects, agents, ...) carry their new order.
function applyStatePatch(patch,delta){
  // A broadcast that changed nothing the page keeps (a timer, a save) costs no render.
  if(!patch.values&&!patch.collections&&!delta?.events?.length&&!delta?.messages?.length)return;
  const data={...patch.values};
  for(const [key,change] of Object.entries(patch.collections||{})){
    const records=new Map((state[key]||[]).map(item=>[item.id,item]));
    for(const id of change.remove||[])records.delete(id);
    for(const item of change.upsert||[])records.set(item.id,item);
    data[key]=change.order?change.order.map(id=>records.get(id)).filter(Boolean):[...records.values()];
  }
  applyState(data,delta,{deferRender:true});
}
// Live journal entries join the newest entries of the whole journal and the task journals the page keeps (app/task-journal.js).
function mergeJournal(update) {
  if(!update.events?.length&&!update.messages?.length)return;
  state.events=mergeJournalEntries(state.events||[],update.events,JOURNAL_ENTRIES_KEPT.events);state.messages=mergeJournalEntries(state.messages||[],update.messages,JOURNAL_ENTRIES_KEPT.messages);
  mergeTaskJournals(update);journalVersion++;
}
function applyActivityUpdate(update) {
  mergeJournal(update);stateVersion++;
  for(const patch of update.runs||[]){const run=runById(patch.id);if(run){Object.assign(run,patch);if(typeof patch.activeMs==='number')runClockReceivedAt.set(run.id,Date.now());}}
  // The summaries of the tasks the entries belong to (their message count and newest events).
  for(const patch of update.tasks||[]){const item=taskById(patch.id);if(item)item.journal=patch.journal;}
  scheduleRender();
}
// The journal cursor of the last stream message that carried one (its `id`): a reconnect sends it back as Last-Event-ID
// and receives exactly the journal entries it missed (control-server/http/state-stream.ts).
let streamLive=false,streamController,streamCursor='';
async function stream() {
  streamController?.abort(); streamController = new AbortController();
  const controller = streamController;
  while(!controller.signal.aborted) {
    try {
      const response = await fetch('/api/events',{headers:{...(token ? {Authorization:`Bearer ${token}`} : {}),...(streamCursor ? {'Last-Event-ID':streamCursor} : {})},signal:controller.signal});
      if (!response.ok) { if(response.status === 401) void showSignInDialog(); throw new Error(globalThis.AIWSI18n.text('Canlı bağlantı kurulamadı')); }
      connection(true);
      // Search only newly received text for frame boundaries; rescanning a large
      // initial state on every network chunk is quadratic.
      const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', scanned = 0;
      while(true) { const {value,done} = await reader.read(); if(done) break; buffer += decoder.decode(value,{stream:true}).replace(/\r\n/g,'\n'); let split; while((split=buffer.indexOf('\n\n',Math.max(0,scanned-1))) !== -1) { const frame=buffer.slice(0,split); buffer=buffer.slice(split+2); scanned=0; const lines=frame.split('\n'),payload=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n'),id=lines.findLast(line=>line.startsWith('id:')); if(payload) handleStreamEvent(JSON.parse(payload)); if(id!==undefined) streamCursor=id.slice(3).trim(); } scanned=buffer.length; }
    } catch { if(controller.signal.aborted) return; }
    streamLive=false; connection(false); await new Promise(resolve=>setTimeout(resolve,2500));
  }
}
function handleStreamEvent(event){
  if(event.type==='state'){noteStateRevision(event.revision);if(event.patch)applyStatePatch(event.patch,event.delta);else{streamLive=true;applyState(event.state,event.delta,{deferRender:true});}}
  else if(event.type==='update')applyActivityUpdate(event);
  else if(event.type==='draft')aiWorkspaceActivity(event);
  else if(event.type==='organize')organizeProgress(event);
  else if(event.type==='terminal')window.AIWSTerminal?.receive(event.runId,event.offset,event.data);
  else if(event.type==='shells')void loadProjectShells(event.projectId);
  else if(event.type==='files')projectFilesChanged(event);
  else if(event.type==='plugins')void window.AIWSPlugins?.reload();
}
window.addEventListener('pagehide',()=>streamController?.abort());
