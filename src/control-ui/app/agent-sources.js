'use strict';
// Agent hierarchies and subagent transcripts read from provider sessions, kept fresh while shown.
function refreshAgentViews(path){const source=agentSourceCache.get(path);if(!source)return;source.revision=(source.revision||0)+1;for(const view of consoleViews.values())if(view.sourcePath===path&&view.element.isConnected){view.snapshot=withRootTranscript({...view.snapshot,events:view.data.events,messages:view.data.messages,agentTree:source.agentTree,agentTranscripts:source.transcripts,agentSource:{loading:source.loading&&!source.loaded,error:source.error,sourceAvailable:source.sourceAvailable,warnings:source.warnings}},source);view.controller.update(view.snapshot);}if(childAgentSelection?.path===path)renderChildAgent();if(agentScreen?.path===path)renderAgentScreen();}
function ensureAgentSource(path){
  scheduleAgentPoll();
  let source=agentSourceCache.get(path);
  if(source)return source;
  if(agentSourceCache.size>=64)for(const [old,entry] of agentSourceCache){
    if(entry.taskId&&taskRecordLoads.has(entry.taskId)||childAgentSelection?.path===old||agentScreen?.path===old||
      [...consoleViews.values()].some(view=>view.sourcePath===old&&view.element.isConnected))continue;
    entry.controller.abort();agentSourceCache.delete(old);
    if(agentSourceCache.size<64)break;
  }
  source={controller:new AbortController(),agentTree:undefined,transcripts:{},loading:false,error:'',warnings:[],sourceAvailable:undefined,loaded:false,selectedId:null};
  agentSourceCache.set(path,source);source.treeLoad=loadAgentTree(path);return source;
}
function releaseRunSources(taskId){
  for(const [path,source] of agentSourceCache)if(source.taskId===taskId){
    source.controller.abort();agentSourceCache.delete(path);
  }
}
const agentRoot=source=>source?.agentTree?.agents.find(agent=>agent.id===source.agentTree.rootId);
function selectSourceChild(source,id){
  if(!source||source.selectedId===id)return;
  if(source.selectedId&&source.selectedId!==source.agentTree?.rootId)delete source.transcripts[source.selectedId];
  source.selectedId=id;
}
const runAgentPath=id=>'/runs/'+encodeURIComponent(id)+'/agents';
// Native terminal runs share the same root transcript reader for the current run and past runs.
function rootTranscriptPending(path,onReady,run){
  const source=ensureAgentSource(path);
  if(run)source.taskId=run.taskId;
  source.rootRead||=source.treeLoad.then(()=>{
    if(source.controller.signal.aborted)return;
    const root=agentRoot(source);
    if(root?.transcriptAvailable)return loadAgentTranscript(path,root);
  }).finally(()=>{source.rootReady=true;if(!source.controller.signal.aborted)onReady();});
  if(run){
    const live=activeRun(run);
    if(source.wasLive&&!live)void source.rootRead.then(async()=>{
      if(source.controller.signal.aborted)return;
      await loadAgentTree(path);
      const root=agentRoot(source),entry=source.transcripts[root?.id];
      if(source.controller.signal.aborted||!root?.transcriptAvailable||entry?.cursor)return;
      // Completion can arrive while the last live request is still in flight.
      if(entry?.loading)source.readAfterExit=true;
      else void loadAgentTranscript(path,root);
    });
    source.wasLive=live;
  }
  return !source.rootReady;
}
async function loadAgentTree(path){
  const source=agentSourceCache.get(path);if(!source||source.loading)return;
  const wasLoaded=source.loaded,signature=()=>JSON.stringify([source.agentTree,source.sourceAvailable,source.warnings,source.error]),before=wasLoaded?signature():'';
  source.loading=true;
  try{
    const response=await api(path,'GET',undefined,{signal:source.controller.signal});
    source.agentTree=response.agentTree;source.sourceAvailable=response.sourceAvailable;source.warnings=response.warnings||[];source.error='';source.loaded=true;
  }catch(error){source.error=error.message;source.loaded=true;}
  finally{source.loading=false;if(!source.controller.signal.aborted&&(!wasLoaded||signature()!==before))refreshAgentViews(path);}
}
// A provider can rewrite a partial line without changing its offset or length.
function sameTranscriptRows(before=[],after=[]){
  return before.length===after.length&&before.every((row,index)=>{
    const next=after[index];
    return row.id===next.id&&row.createdAt===next.createdAt&&row.type===next.type&&row.text===next.text&&
      row.message===next.message&&row.status===next.status&&row.finishedAt===next.finishedAt;
  });
}
async function loadAgentTranscript(path,agent,cursor){
  const source=ensureAgentSource(path),previous=source.transcripts[agent.id]||{runs:[],events:[],messages:[],questions:[]};
  const wasLoaded=Boolean(previous.readOnly),root=source.agentTree?.rootId===agent.id;
  if(previous.loading)return previous;
  const pending={...previous,loading:true,error:''};
  source.transcripts[agent.id]=pending;
  const cancelled=()=>source.controller.signal.aborted||source.transcripts[agent.id]!==pending;
  if(!wasLoaded)refreshAgentViews(path);
  try{
    const params=new URLSearchParams({limit:root?'200':'100',tail:'1',...(cursor?{cursor}:{})});
    const response=await api(path+'/'+encodeURIComponent(agent.id)+'/transcript?'+params,'GET',undefined,{signal:source.controller.signal});
    if(cancelled())return;
    const snapshot={...response,questions:[],readOnly:true,loading:false,error:'',cursor:cursor||null};
    source.transcripts[agent.id]=snapshot;
    if(!wasLoaded||previous.error||previous.nextCursor!==snapshot.nextCursor||previous.cursor!==snapshot.cursor||
      ['runs','events','messages'].some(kind=>!sameTranscriptRows(previous[kind],snapshot[kind]))){
      refreshAgentViews(path);
      if(root)scheduleRender();
    }
    return snapshot;
  }catch(error){
    if(cancelled())return;
    const failed={...previous,loading:false,error:error.message};source.transcripts[agent.id]=failed;
    refreshAgentViews(path);if(root)scheduleRender();return failed;
  }finally{
    if(root&&source.readAfterExit&&!source.controller.signal.aborted){
      source.readAfterExit=false;
      if(!cursor)void loadAgentTranscript(path,agent);
    }
  }
}
// Only mounted visible consoles are polled. A completed PTY and a page the user is reading
// in the past are stable. Resume with the newest page when the user returns to live output.
let agentSourceTimer=0;
function scheduleAgentPoll(){
  if(!document.hidden&&!agentSourceTimer)agentSourceTimer=setTimeout(pollAgentSources,2000);
}
function pollAgentSources(){
  agentSourceTimer=0;if(document.hidden)return;
  const paths=new Map();
  for(const view of consoleViews.values()){
    if(!view.sourcePath||!view.element.isConnected||view.element.closest('[hidden]'))continue;
    const run=view.data?.terminalRun;
    if(run&&!activeRun(run))continue;
    paths.set(view.sourcePath,Boolean(run)||paths.get(view.sourcePath));
  }
  for(const path of [childAgentSelection?.path,agentScreen?.path])if(path&&!paths.has(path))paths.set(path,false);
  for(const [path,terminal] of paths){
    const source=agentSourceCache.get(path);if(!source)continue;
    void loadAgentTree(path);
    const root=agentRoot(source);
    if(terminal&&root?.transcriptAvailable&&!source.transcripts[root.id]?.cursor)void loadAgentTranscript(path,root);
    if(childAgentSelection?.path!==path)continue;
    const selected=source.agentTree?.agents.find(agent=>agent.id===source.selectedId);
    if(selected&&selected.id!==root?.id){
      const transcript=source.transcripts[selected.id];
      if(!transcript?.loading&&!transcript?.cursor)void loadAgentTranscript(path,selected);
    }
  }
  if(paths.size)scheduleAgentPoll();
}
function stopAgentPoll(){clearTimeout(agentSourceTimer);agentSourceTimer=0;}
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopAgentPoll();else scheduleAgentPoll();});
window.addEventListener('pagehide',stopAgentPoll);
