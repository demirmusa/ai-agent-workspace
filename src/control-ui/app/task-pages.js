'use strict';
// Records outside the live state. The state the server sends holds the live work only: active tasks, scheduled backlog
// tasks, live runs and pending questions (control-server/service/state-view.ts). Views that show more read it a page at
// a time (GET /api/tasks, /api/runs, /api/questions) into the same `state.tasks`, `state.runs` and `state.questions`, so
// the selectors work on whatever is loaded. Broadcasts keep loaded records current: a changed record travels even when
// it is not live. When the page may have missed broadcasts (a new event stream connection, or a state read while no
// stream is live), the loaded records stay on screen and are read again by id: a changed one is replaced, a deleted one
// goes, and every page entry reads its first page again.
const TASK_PAGE_LIMIT=50,RECORD_PAGE_MAX=200,RECORD_RETRY_MS=5000,TASK_PAGES_KEPT=100,RECORD_KINDS=['tasks','runs','questions'];
/** The board columns whose statuses the live state leaves out, with those statuses; each column reads them a page at a time. */
const PAGED_TASK_COLUMNS={backlog:['backlog'],needs:['failed'],done:['done','cancelled']};
const taskPages=new Map(),taskRecordLoads=new Map();
const liveRecordIds=Object.fromEntries(RECORD_KINDS.map(kind=>[kind,new Set()]));
let recordCacheEpoch=0,recordScope='';
function resetRecordLoads(){
  recordCacheEpoch++;
  patchedRecordIds.clear();recheckRunning=false;
  for(const entry of taskRecordLoads.values()){
    entry.controller?.abort();entry.controller=null;entry.loaded=false;entry.failedAt=0;
  }
  requestedTasks.clear();fullTaskLoads.clear();dashboardRecordsKey='';recentRunsKey='';
}
/** Tasks shown in the panel or in a console which remains open independently of it. */
function pinnedTaskDetails(){
  const shown=new Set(selectedTaskId?[selectedTaskId]:[]);
  for(const [key,view] of consoleViews){
    if(!view.element.isConnected)continue;
    if(key.startsWith('tile:')){
      const taskId=runById(key.slice(5))?.taskId;if(taskId)shown.add(taskId);
    }else if(key.startsWith('task:')&&floatingConsoles.has(view.element))shown.add(key.slice(5));
  }
  return shown;
}
function recordsTrimmed(){
  const runs=new Set(state.runs.map(run=>run.id));
  for(const id of runClockReceivedAt.keys())if(!runs.has(id))runClockReceivedAt.delete(id);
  derivedCache.clear();stateVersion++;dropRemovedTaskConsoles();window.AIWSPlugins?.recordsLoaded?.();
}
/**
 * Leave a small cache warm across navigation. When a larger view is left, release its pages together with
 * their cursors and pending reads. The active view may expand freely (load more, dashboard or organizer).
 * Server membership comes from snapshots and patch metadata, never a second list of live statuses.
 */
function trimLoadedRecords(){
  if(timelineView&&(view!=='timeline'||!isTaskBoardPage()))releaseTimeline();
  const shown=pinnedTaskDetails();
  trimTaskJournals(shown);trimTaskDetails(shown);
  const scope=JSON.stringify([openWorkspaceId,activeScreen,projectId,activeScreen==='board'?projectTab():activeScreen==='overview'?overviewTab():'',
    archiveView,query,milestoneFilter]);
  if(scope===recordScope)return;
  recordScope=scope;
  releaseProjectSessions();
  if(RECORD_KINDS.reduce((count,kind)=>count+state[kind].length-liveRecordIds[kind].size,0)<=RECORD_PAGE_MAX)return;
  const pinned=new Set([...shown,...optimisticMoves.keys(),...pendingTaskEdits.keys(),...selectedBoardTasks]);
  for(const kind of RECORD_KINDS)state[kind]=state[kind].filter(item=>liveRecordIds[kind].has(item.id)||
    pinned.has(kind==='tasks'?item.id:item.taskId));
  resetRecordLoads();taskPages.clear();
  recordsTrimmed();
}
/**
 * Ids the server removed (tombstones, the newest few thousand): a read that was on its way when the removal arrived
 * must not bring them back. And ids a broadcast changed since the last recheck began: the broadcast is newer than the
 * recheck's read.
 */
const goneRecordIds=new Set(),patchedRecordIds=new Set();let recheckRunning=false;
function recordGone(id){timelineHistory?.runs.delete(id);goneRecordIds.add(id);if(goneRecordIds.size>5000)goneRecordIds.delete(goneRecordIds.values().next().value);}
/**
 * Adds records read from the server. Without `replace` a held task stays unless the read one is newer, and a held run
 * or question stays (a broadcast may have changed it since the read); with `replace` (a read that checks held records
 * again) the read one wins unless a held task is newer.
 */
function mergeLoadedRecords(records,{replace=false,detail=null}={}){
  let changed=false;
  for(const kind of RECORD_KINDS){
    const items=records[kind];if(!items?.length)continue;
    let list=state[kind];const index=new Map(list.map((item,position)=>[item.id,position]));
    for(const item of items){
      if(goneRecordIds.has(item.id)||replace&&patchedRecordIds.has(item.id))continue;
      const position=index.get(item.id),held=position===undefined?null:list[position];
      // A board, recent list or dashboard read takes ownership of a row originally read for the panel.
      if(!replace&&!detail&&item.taskId)taskRecordLoads.get(item.taskId)?.extra[kind]?.delete(item.id);
      if(held&&!(kind==='tasks'?item.updatedAt>held.updatedAt||replace&&item.updatedAt===held.updatedAt:replace))continue;
      if(list===state[kind])list=list.slice();
      if(!held){index.set(item.id,list.length);list.push(item);detail?.extra[kind].add(item.id);}
      else list[position]=item;
      changed=true;
    }
    state[kind]=list;
  }
  if(!changed)return;
  stateVersion++;window.AIWSPlugins?.recordsLoaded?.();scheduleRender();
}
/** Drops held records the server no longer has (a re-read by id did not find them); a plugin hears of a deleted task. */
function dropMissingRecords(missing){
  let changed=false;
  for(const kind of RECORD_KINDS){
    const ids=missing[kind];if(!ids?.size)continue;
    for(const id of ids)if(patchedRecordIds.has(id))ids.delete(id);
    if(!ids.size)continue;
    const before=state[kind].length;state[kind]=state[kind].filter(item=>!ids.has(item.id));
    for(const id of ids)recordGone(id);
    if(state[kind].length!==before){changed=true;if(kind==='tasks')for(const id of ids)removedRecordIds.add(id);}
  }
  if(!changed)return;
  stateVersion++;dropRemovedTaskConsoles();window.AIWSPlugins?.stateChanged();removedRecordIds=new Set();scheduleRender();
}
/**
 * A full state replaces the live records; the records views loaded beside them stay. `recheck` (the page may have
 * missed broadcasts) reads them again by id and makes every page entry read its first page again.
 */
function keepLoadedRecords(data,recheck){
  const held={};
  for(const kind of RECORD_KINDS){
    if(!Array.isArray(data[kind]))continue;
    const ids=new Set(data[kind].map(item=>item.id)),loaded=(state[kind]||[]).filter(item=>!ids.has(item.id));
    liveRecordIds[kind]=ids;
    held[kind]=loaded.map(item=>item.id);if(loaded.length)data[kind]=[...data[kind],...loaded];
  }
  if(!recheck)return;
  resetRecordLoads();
  // Each entry reads its first page again; the deeper pages it held are rechecked by id, so "load more" continues after them.
  for(const entry of taskPages.values()){if(entry.loaded)entry.deepCursor=entry.nextCursor;entry.loaded=false;entry.failedAt=0;}
  void recheckRecords(held).catch(failure=>reportClientError(failure,'records'));
}
/** Reads held records again by id: a changed one is replaced and one the server no longer has is dropped. */
async function recheckRecords(held){
  const epoch=recordCacheEpoch,found={},missing={};recheckRunning=true;
  try{
  const paths={tasks:ids=>`/tasks?${new URLSearchParams({id:ids.join(','),archived:'all',limit:String(RECORD_PAGE_MAX)})}`,runs:ids=>`/runs?${new URLSearchParams({id:ids.join(','),limit:String(RECORD_PAGE_MAX)})}`,questions:ids=>`/questions?${new URLSearchParams({id:ids.join(','),limit:String(RECORD_PAGE_MAX)})}`};
  for(const kind of RECORD_KINDS){
    const ids=held[kind]||[];found[kind]=[];missing[kind]=new Set(ids);
    for(let start=0;start<ids.length&&epoch===recordCacheEpoch;start+=RECORD_PAGE_MAX){const page=await api(paths[kind](ids.slice(start,start+RECORD_PAGE_MAX)));for(const item of page.items){found[kind].push(item);missing[kind].delete(item.id);}}
  }
  if(epoch!==recordCacheEpoch)return;
  mergeLoadedRecords(found,{replace:true});dropMissingRecords(missing);
  }finally{if(epoch===recordCacheEpoch){recheckRunning=false;patchedRecordIds.clear();}}
}
/**
 * Whether a changed record a broadcast carries should join the page although it does not hold it: any record other
 * than a task, run or question (the catalogs are whole), a new one, a task of a project a page entry reads, or a run
 * or question of a task the page holds.
 */
function heldRecordWanted(kind,item,created){
  if(!RECORD_KINDS.includes(kind)||created?.includes(item.id))return true;
  if(kind!=='tasks')return Boolean(item.taskId&&taskById(item.taskId));
  for(const entry of taskPages.values())if(entry.filter.projectIds.includes(item.projectId))return true;
  return false;
}
/** Stops following a cursor when its view is gone. A consumer can release each page before requesting the next one. */
async function* readPages(path,params,signal){
  const epoch=recordCacheEpoch;
  params=new URLSearchParams(params);params.set('limit',String(RECORD_PAGE_MAX));
  while(epoch===recordCacheEpoch&&!signal?.aborted){
    const page=await api(`${path}?${params}`,'GET',undefined,{signal});
    if(epoch!==recordCacheEpoch||signal?.aborted)return;
    yield page.items;
    if(!page.nextCursor)return;
    params.set('cursor',page.nextCursor);
  }
}
async function readAllPages(path,params,signal){
  const epoch=recordCacheEpoch,items=[];
  for await(const page of readPages(path,params,signal))items.push(...page);
  return epoch===recordCacheEpoch&&!signal?.aborted?items:[];
}
/** Card labels and clocks need the latest runs. The timeline and the task panel fetch their own history. */
async function loadCardRuns(items,epoch){
  const runs=[];
  for(let start=0;start<items.length&&epoch===recordCacheEpoch;start+=TASK_PAGE_LIMIT){
    const batch=items.slice(start,start+TASK_PAGE_LIMIT);
    const latest=await readAllPages('/runs',{taskId:batch.map(item=>item.id).join(','),latest:'1'});
    if(epoch!==recordCacheEpoch)return [];
    runs.push(...latest);
    // A current run can predate a later attempt, or tie it on the same millisecond.
    runs.push(...await readMissingCurrentRuns(batch,latest));
  }
  return runs;
}
function readMissingCurrentRuns(items,latest=[]){
  const found=new Set(latest.map(run=>run.id)),missing=items.map(item=>item.currentRunId).filter(id=>id&&!found.has(id)&&!runById(id));
  return missing.length?readAllPages('/runs',{id:missing.join(',')}):[];
}
/** The projects whose tasks the board shows: the open project, or the open workspace's projects on All projects. */
function boardProjectIds(){
  if(activeScreen!=='overview')return projectId?[projectId]:[];
  const shown=openWorkspaceFilter();return [...state.projects,...(state.generalWorkspace?[state.generalWorkspace]:[])].filter(item=>shown(item.id)).map(item=>item.id);
}
/**
 * The page entry of one task filter: `projectIds`, `statuses` (null: any), `archived`, the search text, the milestone
 * filter and the order (`updated` for the views that show the latest change first). Its first page is read when first
 * asked for; one that failed is read again after RECORD_RETRY_MS.
 */
function taskPage(filter){
  const key=JSON.stringify([filter.projectIds,filter.statuses,filter.archived,filter.q||'',filter.milestoneId||'',filter.order||'']);
  let entry=taskPages.get(key);
  if(!entry){
    if(taskPages.size>=TASK_PAGES_KEPT)taskPages.delete(taskPages.keys().next().value);
    // Without a project there is nothing to read.
    taskPages.set(key,entry={filter,nextCursor:null,total:0,loaded:!filter.projectIds.length,loading:false,failedAt:0});
  }
  if(!entry.loaded&&!entry.loading&&Date.now()-entry.failedAt>=RECORD_RETRY_MS)void loadTaskPage(entry);
  return entry;
}
/** The query parameters of a task filter (GET /api/tasks); session continuations belong to the sessions tab. */
function taskFilterParams(filter){
  const params=new URLSearchParams({sessionContinuation:'0',archived:filter.archived?'1':'0',projectId:filter.projectIds.join(',')});
  if(filter.statuses)params.set('status',filter.statuses.join(','));
  if(filter.q)params.set('q',filter.q);
  if(filter.milestoneId)params.set('milestoneId',filter.milestoneId);
  if(filter.order)params.set('order',filter.order);
  return params;
}
/** Reads the entry's next page (its first one when it is not loaded, or with `first`). */
async function loadTaskPage(entry,{first=false}={}){
  if(entry.loading||!entry.filter.projectIds.length)return;
  if(first&&entry.loaded)entry.deepCursor=entry.nextCursor;
  entry.loading=true;const epoch=recordCacheEpoch,params=taskFilterParams(entry.filter);
  params.set('limit',String(TASK_PAGE_LIMIT));if(entry.loaded&&entry.nextCursor&&!first)params.set('cursor',entry.nextCursor);
  try{
    const page=await api(`/tasks?${params}`),runs=await loadCardRuns(page.items,epoch);
    if(epoch!==recordCacheEpoch)return;
    entry.nextCursor=page.nextCursor&&(entry.deepCursor||page.nextCursor);delete entry.deepCursor;entry.total=page.total;entry.loaded=true;
    mergeLoadedRecords({tasks:page.items,runs});
  }catch(failure){entry.failedAt=Date.now();reportClientError(failure,'task page');setTimeout(scheduleRender,RECORD_RETRY_MS);}
  finally{entry.loading=false;scheduleRender();}
}
/** A state read (refresh) also reads the first page of each list the board shows, so it shows what the server holds now. */
function reloadBoardPages(){return Promise.all(Object.values(boardTaskPages()).map(entry=>loadTaskPage(entry,{first:true})));}
/** Whether a held task belongs to a task filter, as the server matches it. */
function taskMatchesFilter(item,filter,needle=searchFold(filter.q||'')){
  return filter.projectIds.includes(item.projectId)&&!item.sessionContinuation&&Boolean(item.archivedAt)===Boolean(filter.archived)&&(!filter.statuses||filter.statuses.includes(item.status))
    &&(!filter.milestoneId||(filter.milestoneId==='none'?!item.milestoneId:item.milestoneId===filter.milestoneId))&&taskMatchesQuery(item,needle);
}
/**
 * How many tasks of a page entry the page does not hold yet. The total is the server's: the project statistics, which
 * every broadcast keeps current, for a column without a search or milestone; otherwise the entry's own count.
 */
function unreadTasks(entry){
  if(!entry?.loaded)return 0;
  const {filter}=entry,counted=!filter.archived&&!filter.q&&!filter.milestoneId&&filter.statuses;
  const total=counted?filter.projectIds.reduce((sum,id)=>sum+filter.statuses.reduce((count,status)=>count+(state.projectStats?.[id]?.statuses?.[status]||0),0),0):entry.total;
  const needle=searchFold(filter.q||''),held=state.tasks.reduce((count,item)=>count+(taskMatchesFilter(item,filter,needle)?1:0),0);
  return Math.max(0,total-held);
}
/**
 * The page entries of the board, list and timeline: the archive, or each column whose statuses the live state leaves
 * out (PAGED_TASK_COLUMNS), for the open project or workspace, the search text and the milestone filter.
 */
function boardTaskPages(){
  const projectIds=boardProjectIds(),q=query.trim(),milestoneId=activeScreen==='board'?milestoneFilter:'';
  if(archiveView)return {archive:taskPage({projectIds,statuses:null,archived:true,q,milestoneId,order:'updated'})};
  return Object.fromEntries(Object.entries(PAGED_TASK_COLUMNS).map(([column,statuses])=>[column,taskPage({projectIds,statuses,archived:false,q,milestoneId,order:column==='backlog'?'':'updated'})]));
}
/** A column's count: its cards and the tasks of its page entry not read yet. */
const columnTaskCount=(cards,entry)=>cards+unreadTasks(entry);
/** The "load more" button of a page entry that has more, for the end of a column or list. */
function loadMoreTasksButton(name,entry){
  const count=unreadTasks(entry);if(!entry?.nextCursor||!count)return '';
  return `<button type="button" class="add-card load-more-tasks" data-load-more-tasks="${esc(name)}"${entry.loading?' disabled':''}>${esc(globalThis.AIWSI18n.format('Daha fazla yükle ({count})',{count}))}</button>`;
}
/** One "load more" button for every page entry of a view that shows them together (the list, All projects). */
function loadMoreAllTasksButton(pages){
  const entries=Object.values(pages).filter(entry=>entry.nextCursor&&unreadTasks(entry));if(!entries.length)return '';
  const count=entries.reduce((sum,entry)=>sum+unreadTasks(entry),0);
  return `<button type="button" class="add-card load-more-tasks" data-load-more-tasks="*"${entries.some(entry=>entry.loading)?' disabled':''}>${esc(globalThis.AIWSI18n.format('Daha fazla yükle ({count})',{count}))}</button>`;
}
/** A loading or failure line while a page entry's first page is on its way. */
function taskPageStatus(entry){
  if(!entry||entry.loaded)return '';
  return `<div class="empty-column task-page-status">${esc(globalThis.AIWSI18n.text(entry.failedAt?'Görevler okunamadı; yeniden deneniyor':'Görevler yükleniyor…'))}</div>`;
}
document.addEventListener('click',event=>{
  const button=event.target.closest('button[data-load-more-tasks]');if(!button)return;
  const pages=boardTaskPages(),names=button.dataset.loadMoreTasks==='*'?Object.keys(pages):[button.dataset.loadMoreTasks];
  for(const name of names)if(pages[name]?.nextCursor)void loadTaskPage(pages[name]);
  scheduleRender();
});
/**
 * Every task of a filter, read once (then kept current by the stream): the organizer and the AI workspace work on a
 * project's whole backlog. Only retain the completion signal, since the current records live in state.
 */
const fullTaskLoads=new Map();
function loadAllTasks(filter){
  const key=JSON.stringify([filter.projectIds,filter.statuses,filter.archived,filter.q||'',filter.milestoneId||'']);
  const known=fullTaskLoads.get(key);if(known)return known;
  const epoch=recordCacheEpoch,load=(async()=>{
    const items=await readAllPages('/tasks',taskFilterParams(filter)),runs=await loadCardRuns(items,epoch);
    if(epoch===recordCacheEpoch)mergeLoadedRecords({tasks:items,runs});
  })();
  fullTaskLoads.set(key,load);load.catch(failure=>{fullTaskLoads.delete(key);reportClientError(failure,'tasks');});
  return load;
}
const DETAIL_KINDS=['runs','questions'];
/** A task panel reads its own page of attempts and questions. Later pages are explicitly requested. */
function loadTaskRecords(taskId,more=false){
  let entry=taskRecordLoads.get(taskId);
  if(!entry){
    entry={loaded:false,failedAt:0,cursors:{},extra:{runs:new Set(),questions:new Set()}};
    taskRecordLoads.set(taskId,entry);
  }
  if(entry.controller||!more&&(entry.loaded||Date.now()-entry.failedAt<RECORD_RETRY_MS))return;
  const kinds=DETAIL_KINDS.filter(kind=>!entry.loaded||entry.cursors[kind]);if(!kinds.length)return;
  const controller=entry.controller=new AbortController();
  void Promise.all(kinds.map(kind=>{
    const params=new URLSearchParams({taskId,limit:String(TASK_PAGE_LIMIT)});
    if(entry.loaded)params.set('cursor',entry.cursors[kind]);
    return api(`/${kind}?${params}`,'GET',undefined,{signal:controller.signal});
  })).then(pages=>{
    if(controller.signal.aborted)return;
    const records={};
    for(const [index,page] of pages.entries()){
      const kind=kinds[index];records[kind]=page.items;entry.cursors[kind]=page.nextCursor;
    }
    entry.loaded=true;entry.failedAt=0;mergeLoadedRecords(records,{detail:entry});
  },failure=>{
    if(controller.signal.aborted)return;
    entry.failedAt=Date.now();reportClientError(failure,'task records');
    if(!entry.loaded)setTimeout(scheduleRender,RECORD_RETRY_MS);
  }).finally(()=>{if(entry.controller===controller){entry.controller=null;scheduleRender();}});
}
/** Retain live records and cards while releasing only history fetched by a closed task panel. */
function trimTaskDetails(shown){
  let changed=false;
  for(const [id,entry] of taskRecordLoads){
    if(shown.has(id)&&taskById(id))continue;
    entry.controller?.abort();taskRecordLoads.delete(id);
    for(const kind of DETAIL_KINDS){
      if(!entry.extra[kind].size)continue;
      const current=kind==='runs'&&taskById(id)?.currentRunId,previous=state[kind];
      state[kind]=previous.filter(item=>!entry.extra[kind].has(item.id)||liveRecordIds[kind].has(item.id)||item.id===current);
      if(previous.length!==state[kind].length)changed=true;
    }
  }
  if(changed)recordsTrimmed();
}
/** A task can have many messages for one run, or many runs with very little output. Page the two independently. */
function taskHistoryButtons(taskId){
  const journal=taskJournals.get(taskId),records=taskRecordLoads.get(taskId);
  const button=(name,label,entry)=>'<button type="button" class="button small" data-'+name+'-more="'+esc(taskId)+'"'+(entry.controller?' disabled':'')+'>'+esc(globalThis.AIWSI18n.text(entry.failedAt?'Yeniden dene':label))+'</button>';
  const entries=journal?.loaded&&JOURNAL_KINDS.some(kind=>journal.older[kind])?button('journal','Önceki kayıtları yükle',journal):'';
  const attempts=records?.loaded&&DETAIL_KINDS.some(kind=>records.cursors[kind])?button('records','Önceki çalışmaları ve soruları yükle',records):'';
  return entries+attempts;
}
document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-records-more],[data-journal-more]');if(!button)return;
  button.disabled=true;
  if(button.dataset.recordsMore)loadTaskRecords(button.dataset.recordsMore,true);
  else loadTaskJournal(button.dataset.journalMore,true);
});
/** Reads tasks the page does not hold (a blocker, a link to a finished task) with their runs; returns the ones found. */
async function loadTasksById(ids,{cards=true}={}){
  const missing=[...new Set(ids)].filter(id=>id&&!taskById(id));if(!missing.length)return [];
  const epoch=recordCacheEpoch,items=[];
  for(let start=0;start<missing.length&&epoch===recordCacheEpoch;start+=RECORD_PAGE_MAX){const params=new URLSearchParams({id:missing.slice(start,start+RECORD_PAGE_MAX).join(','),archived:'all',limit:String(RECORD_PAGE_MAX)});items.push(...(await api(`/tasks?${params}`)).items);}
  const runs=cards?await loadCardRuns(items,epoch):[];
  if(epoch===recordCacheEpoch)mergeLoadedRecords({tasks:items,runs});
  return items;
}
/** Views name tasks the page may not hold (blocked-by chips, the AI workspace's mirrored tasks): each missing one is asked for once. */
const requestedTasks=new Set();
function requestTasks(ids){
  const missing=ids.filter(id=>!taskById(id)&&!requestedTasks.has(id));if(!missing.length)return;
  for(const id of missing)requestedTasks.add(id);
  void loadTasksById(missing).catch(failure=>reportClientError(failure,'tasks'));
}
/** Opens a task, reading it first when the page does not hold it; false when it does not exist or cannot be seen. */
async function revealTask(id){
  if(!taskById(id)){try{await loadTasksById([id]);}catch(failure){reportClientError(failure,'task');}}
  const item=taskById(id);if(!item)return false;
  openTask(id);return true;
}
/**
 * The dashboard's records: the open workspace's runs that started within `since`, their tasks and the tasks done since a
 * week ago; read once per workspace and day range, then kept current by the stream.
 */
let dashboardRecordsKey='',dashboardRecordsLoading=false,dashboardRetryAt=0;
function loadDashboardRecords(projectIds,since){
  const day=new Date(since);day.setHours(0,0,0,0);
  const key=JSON.stringify([projectIds,day.getTime()]);if(key===dashboardRecordsKey||dashboardRecordsLoading||!projectIds.length)return dashboardRecordsKey===key;
  if(Date.now()<dashboardRetryAt)return false;
  dashboardRecordsLoading=true;const epoch=recordCacheEpoch;
  void (async()=>{
    const runs=await readAllPages('/runs',{projectId:projectIds.join(','),startedSince:day.toISOString()});
    if(epoch!==recordCacheEpoch)return;
    const done=await readAllPages('/tasks',{projectId:projectIds.join(','),status:'done',archived:'all',updatedSince:new Date(Date.now()-dashboardWeek).toISOString()});
    if(epoch!==recordCacheEpoch)return;
    mergeLoadedRecords({runs,tasks:done});
    await loadTasksById(runs.map(run=>run.taskId),{cards:false});
    if(epoch===recordCacheEpoch)dashboardRecordsKey=key;
  })().catch(failure=>{
    dashboardRetryAt=Date.now()+RECORD_RETRY_MS;
    reportClientError(failure,'dashboard records');setTimeout(scheduleRender,RECORD_RETRY_MS);
  }).finally(()=>{dashboardRecordsLoading=false;scheduleRender();});
  return false;
}
/** Runs that finished within the last day in the open workspace, with their tasks, for Live sessions' "finished today". */
const RECENT_SESSION_LIMIT=8,RECENT_SESSION_WINDOW=864e5;
let recentRunsKey='',recentRunsLoading=false,recentRunsRetryAt=0;
function loadRecentRuns(){
  if(recentRunsLoading||Date.now()<recentRunsRetryAt)return;
  const shown=openWorkspaceFilter(),projectIds=[...state.projects,...(state.generalWorkspace?[state.generalWorkspace]:[])].filter(item=>shown(item.id)).map(item=>item.id);
  const hour=Math.floor(Date.now()/36e5),key=JSON.stringify([projectIds,hour]);
  if(key===recentRunsKey||!projectIds.length)return;
  recentRunsLoading=true;const epoch=recordCacheEpoch;
  const params=new URLSearchParams({projectId:projectIds.join(','),finishedSince:new Date(Date.now()-RECENT_SESSION_WINDOW).toISOString(),recentTasks:String(RECENT_SESSION_LIMIT)});
  void api(`/runs?${params}`).then(async({items:runs})=>{
    if(epoch!==recordCacheEpoch)return;
    await loadTasksById(runs.map(run=>run.taskId),{cards:false});
    if(epoch===recordCacheEpoch){mergeLoadedRecords({runs});recentRunsKey=key;}
  }).catch(failure=>{
    recentRunsRetryAt=Date.now()+RECORD_RETRY_MS;
    reportClientError(failure,'recent runs');setTimeout(scheduleRender,RECORD_RETRY_MS);
  }).finally(()=>{recentRunsLoading=false;scheduleRender();});
}
