'use strict';
// The timeline view.
// Timeline view: one row per agent (its profile, else its provider and model) and one bar per run of the tasks the toolbar shows,
// within the longest range. AIWSTimeline keeps its DOM between renders; this gathers the data and hands it the app's actions.
let timelineView=null,timelineHistory=null;
function releaseTimeline(){
  timelineView?.destroy();timelineView=null;
  clearTimeout(timelineHistory?.timer);timelineHistory?.controller.abort();timelineHistory=null;
}
// A custom timeline can pan far into the past. Keep only the runs in the requested window alongside live
// data, replacing the old window when the user moves. Coalesce drag events and let the stream fill the live end.
function loadTimelineWindow(shown,from,to,live){
  const epoch=recordCacheEpoch,taskIds=[...shown.keys()],key=JSON.stringify(taskIds),span=to-from;
  const previous=timelineHistory;
  if(previous?.epoch===epoch&&previous.key===key&&previous.from<=from&&previous.to>=to&&previous.span<=2*span)return;
  clearTimeout(previous?.timer);previous?.controller.abort();
  const margin=Math.max(60000,span/10),controller=new AbortController();
  const entry=timelineHistory={epoch,key,span,from:from-margin,to:live?Infinity:to+margin,controller,runs:new Map()};
  if(!taskIds.length)return;
  entry.timer=setTimeout(async()=>{
    try{
      const windowParams={finishedSince:new Date(entry.from).toISOString()};
      if(!live)windowParams.startedThrough=new Date(entry.to).toISOString();
      for(let start=0;start<taskIds.length;start+=TASK_PAGE_LIMIT){
        const params={taskId:taskIds.slice(start,start+TASK_PAGE_LIMIT).join(','),...windowParams};
        for await(const page of readPages('/runs',params,controller.signal)){
          if(timelineHistory!==entry||epoch!==recordCacheEpoch)return;
          for(const {id,taskId,startedAt,finishedAt,status,provider,executionInfo,executionSnapshot} of page){
            if(runById(id)&&!taskRecordLoads.get(taskId)?.extra.runs.has(id))continue;
            // A bar never needs the prompt, reply, command queue or the full agent definition.
            const agent=executionSnapshot?.agent,model=executionInfo?.model||executionSnapshot?.model;
            entry.runs.set(id,{id,taskId,startedAt,finishedAt,status,provider,executionSnapshot:{model,agent:agent&&{id:agent.id,name:agent.name}}});
          }
        }
        if(timelineHistory!==entry||epoch!==recordCacheEpoch)return;
      }
      scheduleRender();
    }catch(failure){
      if(controller.signal.aborted||epoch!==recordCacheEpoch)return;
      reportClientError(failure,'timeline');
      entry.timer=setTimeout(()=>{if(timelineHistory===entry){timelineHistory=null;scheduleRender();}},RECORD_RETRY_MS);
    }
  },120);
}
function renderTimeline(){
  const t=globalThis.AIWSI18n.text,needle=searchFold(query),clock=value=>dateTime(value,{hour:'2-digit',minute:'2-digit'});
  const shown=new Map(boardTasks().filter(item=>taskMatchesQuery(item,needle)).map(item=>[item.id,item]));
  const matches=run=>shown.has(run.taskId)&&(!providerFilter||run.provider===providerFilter),runs=state.runs.filter(matches);
  for(const run of timelineHistory?.runs.values()||[])if(matches(run)&&!runById(run.id)&&!goneRecordIds.has(run.id))runs.push(run);
  runs.sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
  const allProjects=activeScreen==='overview',requests=new Map(activeInputRequests().map(question=>[question.runId,question])),byTask=groupByTask(runs),rows=new Map();
  const bars=runs.map(run=>{
    const item=shown.get(run.taskId),agent=run.executionSnapshot?.agent,model=run.executionInfo?.model||run.executionSnapshot?.model||'',row=agent?`agent:${agent.id}`:`provider:${run.provider}:${model}`,request=requests.get(run.id);
    rows.set(row,{key:row,name:agent?state.agents.find(value=>value.id===agent.id)?.name||agent.name:providers[run.provider]||run.provider,model:model||(agent?providers[run.provider]||run.provider:t('Varsayılan model')),icon:providerIconPaths[run.provider]||''});
    return {id:run.id,row,task:item.id,project:allProjects?projectName(taskProject(item)):'',title:item.title,start:Date.parse(run.startedAt),end:run.finishedAt?Date.parse(run.finishedAt):null,tone:request?'needs':window.AIWSUI.tone(run.status),label:request?t('Seni bekliyor'):runStatusLabel(run.status),startText:clock(run.startedAt),endText:run.finishedAt?clock(run.finishedAt):'',request:request?{id:request.id,kind:request.kind==='approval'?'approval':'question',terminal:request.source==='terminal',excerpt:requestExcerpt(request.text,180)}:null};
  });
  // A dependency joins the blocking task's last run started before the dependent task's latest run.
  const links=[...byTask.values()].flatMap(list=>{const run=list.at(-1);return (shown.get(run.taskId).dependsOn||[]).map(id=>byTask.get(id)?.findLast(source=>source.startedAt<=run.startedAt)).filter(Boolean).map(source=>({from:source.id,to:run.id}));});
  const data={rows:[...rows.values()],bars,links,onWindow:(from,to,live)=>loadTimelineWindow(shown,from,to,live),onOpen:openTask,onAnswer:openInputRequest,onDecide:decideApproval,activity:runId=>{const run=runById(runId)||timelineHistory?.runs.get(runId),events=run?taskEvents(run.taskId):[],lines=[];for(let index=events.length-1;index>=0&&lines.length<3;index--){const event=events[index];if(event.runId!==runId||!activityEvent(event))continue;const line=activityLine(event);if(line!==lines[0])lines.unshift(line);}return lines;}};
  const board=$('#board');
  if(!timelineView){board.replaceChildren();timelineView=window.AIWSTimeline.create(board,data);}
  else{if(timelineView.element.parentNode!==board)board.replaceChildren(timelineView.element);timelineView.update(data);}
}
