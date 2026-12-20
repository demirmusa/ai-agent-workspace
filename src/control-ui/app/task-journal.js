'use strict';
// Task journals: the events and messages of a task. The state carries only the newest entries of the whole journal
// (`state.events`, `state.messages`) and each task's summary (`task.journal`: its message count and newest events); the
// stream adds every new entry. A task whose console or information is open reads its whole journal from the server once
// (GET /api/tasks/:id/events and /messages), and the stream keeps it up to date. Journals no view used for a while go
// once more than a few are kept; one a view still shows stays, so open views never read theirs again and again.
const TASK_JOURNALS_KEPT=8,TASK_JOURNAL_IDLE_MS=30000,TASK_JOURNAL_RETRY_MS=5000,JOURNAL_ENTRIES_KEPT={events:20000,messages:10000},taskJournals=new Map();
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
/**
 * Reads a task's whole journal unless it is kept already, and renders again once it arrives. A read that failed leaves
 * the task with what the page knows of it and is tried again by a render after TASK_JOURNAL_RETRY_MS.
 */
function loadTaskJournal(taskId){
  const now=Date.now();let entry=taskJournals.get(taskId);
  if(entry){entry.usedAt=now;if(entry.loaded||entry.reading||now-entry.failedAt<TASK_JOURNAL_RETRY_MS)return entry;}
  else{
    entry={events:[],messages:[],loaded:false,reading:false,failedAt:0,usedAt:now};taskJournals.set(taskId,entry);
    for(const [key,kept] of taskJournals){if(taskJournals.size<=TASK_JOURNALS_KEPT)break;if(now-kept.usedAt>TASK_JOURNAL_IDLE_MS)taskJournals.delete(key);}
  }
  const path=`/tasks/${encodeURIComponent(taskId)}`,reading=entry;reading.reading=true;
  void Promise.all([api(`${path}/events`),api(`${path}/messages`)]).then(([events,messages])=>{
    // Entries the stream brought while the read was on its way are kept.
    reading.events=mergeJournalEntries(events,reading.events,JOURNAL_ENTRIES_KEPT.events);reading.messages=mergeJournalEntries(messages,reading.messages,JOURNAL_ENTRIES_KEPT.messages);reading.loaded=true;
  },()=>{reading.failedAt=Date.now();setTimeout(scheduleRender,TASK_JOURNAL_RETRY_MS);}).finally(()=>{reading.reading=false;if(taskJournals.get(taskId)===reading){journalVersion++;scheduleRender();}});
  return entry;
}
/** Adds live journal entries to the kept task journals. */
function mergeTaskJournals(update){
  for(const kind of ['events','messages'])for(const [taskId,items] of groupByTask(update[kind]||[])){const entry=taskJournals.get(taskId);if(entry)entry[kind]=mergeJournalEntries(entry[kind],items,JOURNAL_ENTRIES_KEPT[kind]);}
}
/** A full state replaces the newest entries: kept journals may have missed entries in between, so they are read again. */
function forgetTaskJournals(){taskJournals.clear();}
const taskById=taskId=>derived('taskById',stateVersion,()=>new Map(state.tasks.map(item=>[item.id,item]))).get(taskId);
/**
 * A task's events, oldest first: its whole journal once read, else what the page knows of it (the newest events of its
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
/** A task's messages, oldest first: its whole journal once read, else its entries among the newest of the whole journal. */
function taskMessages(taskId){
  const entry=taskJournals.get(taskId);if(entry?.loaded)return entry.messages;
  return derived('messages',journalVersion,()=>groupByTask(state.messages||[])).get(taskId)||[];
}
/** How many messages a task has: its summary counts them all, also those the page has not read. */
const taskMessageCount=item=>item.journal?.messages??taskMessages(item.id).length;
