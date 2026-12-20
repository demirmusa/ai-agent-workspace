'use strict';
// Live snapshots carry a short journal tail. Read older pages only for an open task, and release
// expanded pages when its last view closes. A few first pages stay warm for quick tab changes.
const TASK_JOURNALS_KEPT=8,TASK_JOURNAL_PAGE=300,JOURNAL_KINDS=['events','messages'],taskJournals=new Map();
const isAgentReply=entry=>entry.authorType==='agent'&&entry.text?.trim();
/**
 * Merges journal entries into a list, oldest first, keeping the newest `limit`: an entry already in the list (by id) is
 * updated in place, a new one is appended. A few new entries at the end of a long list cost only a look at its tail.
 */
function mergeJournalEntries(current,incoming,limit){
  if(!incoming?.length)return current;
  if(current.length>256&&incoming.length<=16){
    const tailIds=new Map();for(let i=current.length-256;i<current.length;i++)tailIds.set(current[i].id,i);
    if(incoming.every(item=>tailIds.has(item.id)||item.createdAt>=current.at(-1).createdAt)){
      let copy=null;
      for(const item of incoming){const index=tailIds.get(item.id);if(index!==undefined)Object.assign((copy||current)[index],item);else{(copy??=[...current]).push(item);tailIds.set(item.id,copy.length-1);}}
      const merged=copy||current;return merged.length>limit?merged.slice(-limit):merged;
    }
  }
  const byId=new Map(current.map(item=>[item.id,item]));let appended=false;
  for(const item of incoming){const previous=byId.get(item.id);if(previous)Object.assign(previous,item);else{byId.set(item.id,item);appended=true;}}
  const merged=appended?[...byId.values()]:current;return merged.length>limit?merged.slice(-limit):merged;
}
function trimTaskJournals(){
  if(!taskJournals.size)return;
  const shown=new Set([selectedTaskId]);
  for(const [key,view] of consoleViews){
    if(!view.element.isConnected)continue;
    if(key.startsWith('tile:'))shown.add(runById(key.slice(5))?.taskId);
    else if(key.startsWith('task:')&&floatingConsoles.has(view.element))shown.add(key.slice(5));
  }
  for(const [id,entry] of taskJournals){
    if(shown.has(id))continue;
    entry.lookups?.clear();
    if(taskJournals.size>TASK_JOURNALS_KEPT||entry.expanded||!taskById(id)){
      entry.controller?.abort();taskJournals.delete(id);
    }
  }
}
/** A stream can push out the first entry of the original page. Resume just before the new oldest id. */
function keepTaskJournalTail(entry,kind){
  if(entry[kind].length<=entry.limit[kind])return;
  entry[kind]=entry[kind].slice(-entry.limit[kind]);
  entry.older[kind]={beforeId:entry[kind][0].id};
}
function loadTaskJournal(taskId,more=false){
  let entry=taskJournals.get(taskId);
  if(!entry){
    entry={events:[],messages:[],loaded:false,reading:false,failedAt:0,older:{},limit:{events:TASK_JOURNAL_PAGE,messages:TASK_JOURNAL_PAGE}};
    taskJournals.set(taskId,entry);
  }
  if(entry.reading||!more&&(entry.loaded||Date.now()-entry.failedAt<RECORD_RETRY_MS))return entry;
  const kinds=JOURNAL_KINDS.filter(kind=>!entry.loaded||entry.older[kind]);
  if(!kinds.length)return entry;
  if(more)entry.expanded=true;
  entry.reading=true;entry.controller=new AbortController();
  const path='/tasks/'+encodeURIComponent(taskId);
  void Promise.all(kinds.map(kind=>{
    const params=new URLSearchParams({limit:String(TASK_JOURNAL_PAGE),...entry.older[kind]});
    return api(path+'/'+kind+'?'+params,'GET',undefined,{signal:entry.controller.signal});
  })).then(pages=>{
    if(taskJournals.get(taskId)!==entry)return;
    for(const [index,page] of pages.entries()){
      const kind=kinds[index];
      if(more)entry.limit[kind]+=TASK_JOURNAL_PAGE;
      // Pages come oldest first. Stream entries received during the request win over an earlier read.
      entry[kind]=mergeJournalEntries(page.items,entry[kind],Infinity);
      entry.older[kind]=page.nextCursor?{cursor:page.nextCursor}:null;
      keepTaskJournalTail(entry,kind);
    }
    entry.loaded=true;entry.failedAt=0;
  },failure=>{
    if(entry.controller.signal.aborted)return;
    entry.failedAt=Date.now();reportClientError(failure,'task journal');
    if(!entry.loaded)setTimeout(scheduleRender,RECORD_RETRY_MS);
  }).finally(()=>{
    entry.reading=false;entry.controller=null;
    if(taskJournals.get(taskId)===entry){journalVersion++;scheduleRender();}
  });
  return entry;
}
function taskJournalButton(taskId){
  const entry=taskJournals.get(taskId);
  if(!entry?.loaded||!JOURNAL_KINDS.some(kind=>entry.older[kind]))return '';
  const label=globalThis.AIWSI18n.text(entry.failedAt?'Yeniden dene':'Önceki kayıtları yükle');
  return '<button type="button" class="button small" data-journal-more="'+esc(taskId)+'"'+(entry.reading?' disabled':'')+'>'+esc(label)+'</button>';
}
/** A task's closing note or an expanded run summary can predate the retained page. Look up only its last row. */
function olderTaskEntry(taskId,kind,filter){
  const entry=taskJournals.get(taskId);
  if(!entry?.older[kind])return;
  const params=new URLSearchParams({limit:'1',...filter}),path=`/tasks/${encodeURIComponent(taskId)}/${kind}?${params}`;
  const saved=entry.lookups??=new Map(),known=saved.get(path);
  if(known&&(!known.retryAt||Date.now()<known.retryAt))return known.value;
  const lookup={kind,filter};
  saved.set(path,lookup);
  void api(path).then(page=>{
    if(taskJournals.get(taskId)!==entry||saved.get(path)!==lookup)return;
    lookup.value=page.items[0];scheduleRender();
  },failure=>{
    if(taskJournals.get(taskId)!==entry||saved.get(path)!==lookup)return;
    lookup.retryAt=Date.now()+RECORD_RETRY_MS;
    reportClientError(failure,'journal summary');setTimeout(scheduleRender,RECORD_RETRY_MS);
  });
}
document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-journal-more]');if(!button)return;
  button.disabled=true;loadTaskJournal(button.dataset.journalMore,true);
});
/** Keep active journals current without growing them beyond the pages the user requested. */
function mergeTaskJournals(update){
  if(!taskJournals.size)return;
  for(const kind of JOURNAL_KINDS)for(const [taskId,items] of groupByTask(update[kind]||[])){
    const entry=taskJournals.get(taskId);if(!entry)continue;
    for(const [path,lookup] of entry.lookups||[]){
      if(lookup.kind!==kind)continue;
      const {type,authorType,runId,completionId}=lookup.filter;
      if(items.some(item=>(!type||item.type===type)&&(!runId||item.runId===runId)&&(!authorType||item.authorType===authorType)
        &&(!completionId||item.authorType==='system')))entry.lookups.delete(path);
    }
    entry[kind]=mergeJournalEntries(entry[kind],items,Infinity);
    if(!entry.reading)keepTaskJournalTail(entry,kind);
  }
}
function forgetTaskJournals(){
  for(const entry of taskJournals.values())entry.controller?.abort();
  taskJournals.clear();
}
const taskById=taskId=>derived('taskById',stateVersion,()=>new Map(state.tasks.map(item=>[item.id,item]))).get(taskId);
/**
 * A task's events, oldest first: its loaded pages, else what the page knows of it (the newest events of its
 * summary, then its entries among the newest of the whole journal).
 */
function taskEvents(taskId){
  const entry=taskJournals.get(taskId);if(entry?.loaded)return entry.events;
  const cache=derived('knownTaskEvents',`${journalVersion}.${stateVersion}`,()=>new Map());let events=cache.get(taskId);
  if(!events){
    const known=derived('events',journalVersion,()=>groupByTask(state.events||[])).get(taskId)||[],ids=new Set(known.map(event=>event.id));
    const older=(taskById(taskId)?.journal?.events||[]).filter(event=>!ids.has(event.id));
    cache.set(taskId,events=older.length?[...older,...known]:known);
  }
  return events;
}
/** A task's messages, oldest first: its loaded pages, else its entries among the newest of the whole journal. */
function taskMessages(taskId){
  const entry=taskJournals.get(taskId);if(entry?.loaded)return entry.messages;
  return derived('messages',journalVersion,()=>groupByTask(state.messages||[])).get(taskId)||[];
}
/** How many messages a task has: its summary counts them all, also those the page has not read. */
const taskMessageCount=item=>item.journal?.messages??taskMessages(item.id).length;
