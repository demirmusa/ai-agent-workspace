'use strict';
// The PTY conversation is read in pages from the provider. Retain one page per open run.
function runTranscriptRecords(run){
  if(run.terminalMode!=='pty'||!transcriptProviders.includes(run.provider)||activeRun(run))return null;
  const path=runAgentPath(run.id);
  if(rootTranscriptPending(path,scheduleRender,run))return {loading:true};
  const source=agentSourceCache.get(path),root=agentRoot(source);
  return root?source.transcripts[root.id]:null;
}
function runTranscriptButtons(runs){
  const text=globalThis.AIWSI18n.text,controls=[];
  for(const run of runs){
    if(run.terminalMode!=='pty')continue;
    const source=agentSourceCache.get(runAgentPath(run.id)),root=agentRoot(source),entry=source?.transcripts[root?.id];
    if(!entry)continue;
    const button=(action,label)=>'<button class="button small" type="button" data-transcript-page="'+action+'" data-transcript-run="'+esc(run.id)+'"'+(entry.loading?' disabled':'')+'>'+esc(text(label))+(runs.length>1?' · '+esc(shortId(run.id)):'')+'</button>';
    if(entry.error)controls.push(button('retry','Yeniden dene'));
    else if(entry.nextCursor)controls.push(button('older','Önceki terminal kayıtları'));
    if(entry.cursor)controls.push(button('latest','Son terminal kayıtları'));
  }
  return controls.join('');
}
document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-transcript-run]');if(!button)return;
  const path=runAgentPath(button.dataset.transcriptRun),source=agentSourceCache.get(path),root=agentRoot(source);
  const entry=source?.transcripts[root?.id];if(!entry||entry.loading)return;
  const action=button.dataset.transcriptPage;button.disabled=true;
  void loadAgentTranscript(path,root,action==='older'?entry.nextCursor:action==='retry'?entry.cursor:null);
});
/** Whether a past run of the console's task is still reading its transcript; the chat waits behind a skeleton until it has. */
const pastRunTranscriptsLoading=data=>data.runs.some(run=>run.taskId===data.taskId&&run.id!==data.terminalRun?.id&&runTranscriptRecords(run)?.loading);
// Records of a resumed or copied session that predate this run belong to an earlier run.
const runWindow=(run,items)=>{const start=Date.parse(run.startedAt)-5000;return Number.isFinite(start)?items.filter(item=>!(Date.parse(item.createdAt)<start)):items;};
function withPastRunTranscripts(data,item){
  return withTranscriptRecords(data,data.runs.filter(run=>run.taskId===item.id&&run.id!==data.terminalRun?.id),runTranscriptRecords);
}
function withRootTranscript(snapshot,source){
  if(!snapshot.terminalRun)return snapshot;
  return withTranscriptRecords(snapshot,[snapshot.terminalRun],()=>source?.transcripts[source.agentTree?.rootId]);
}
function withTranscriptRecords(data,runs,read){
  const loaded=new Set(),records={};
  for(const run of runs){
    const transcript=read(run);
    if(!transcript?.readOnly)continue;
    loaded.add(run.id);
    for(const kind of ['events','messages']){
      if(!transcript[kind]?.length)continue;
      const rows=records[kind]||=new Map((data[kind]||[]).map(row=>[row.id,row]));
      for(const row of runWindow(run,transcript[kind])){
        if(!rows.has(row.id))rows.set(row.id,{...row,runId:run.id,taskId:run.taskId||data.taskId});
      }
    }
  }
  if(!loaded.size)return data;
  const result={...data,runs:(data.runs||[]).map(run=>loaded.has(run.id)?{...run,terminalMode:'stream'}:run)};
  for(const kind in records)result[kind]=Array.from(records[kind].values());
  return result;
}
