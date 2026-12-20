'use strict';
// The dashboard combines live work with a compact SQL summary for the open workspace.
// Only the visible range has a cache. Coalesce relevant state pushes without polling on idle.
let dashboardSummary=null;
function releaseDashboard(){
  if(!dashboardSummary)return;
  clearTimeout(dashboardSummary.timer);clearTimeout(dashboardSummary.expiryTimer);
  dashboardSummary.controller?.abort();dashboardSummary=null;
}
function refreshDashboard(){
  const entry=dashboardSummary;if(!entry)return;
  entry.dirty=true;
  if(!entry.timer&&!entry.controller&&!document.hidden)entry.timer=setTimeout(()=>readDashboard(entry),entry.failed?RECORD_RETRY_MS:500);
}
async function readDashboard(entry){
  if(entry!==dashboardSummary)return;
  clearTimeout(entry.expiryTimer);
  entry.timer=0;entry.dirty=false;entry.controller=new AbortController();
  try{
    const result=await api('/dashboard?'+entry.params,'GET',undefined,{signal:entry.controller.signal});
    if(entry!==dashboardSummary)return;
    result.providers.sort((a,b)=>b.total-a.total);
    entry.metrics=result;entry.failed=false;
    // Wake once when a rolling total expires, batching closely spaced expiries. A hidden tab
    // checks the same deadline on its next visible render. Midnight changes the calendar key.
    const now=Date.now(),midnight=new Date(now).setHours(24,0,0,0);
    entry.until=Math.min(midnight,Math.max(now+60000,result.nextExpiry??Infinity));
    entry.expiryTimer=setTimeout(()=>{if(entry===dashboardSummary&&!document.hidden)scheduleRender();},entry.until-now);
    scheduleRender();
  }catch(failure){
    if(entry!==dashboardSummary)return;
    entry.failed=true;entry.dirty=true;reportClientError(failure,'dashboard');scheduleRender();
  }finally{
    entry.controller=null;
    if(entry.dirty&&entry===dashboardSummary)refreshDashboard();
  }
}
function dashboardMetrics(projectIds){
  const day=new Date().setHours(0,0,0,0),key=JSON.stringify([projectIds,dashboardDays,day]);
  if(dashboardSummary?.key!==key){
    releaseDashboard();
    const params=new URLSearchParams({projectId:projectIds.join(','),days:String(dashboardDays),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});
    dashboardSummary={key,params,metrics:null};
    void readDashboard(dashboardSummary);
  }else if(!document.hidden&&!dashboardSummary.timer&&!dashboardSummary.controller){
    if(dashboardSummary.dirty)refreshDashboard();
    else if(Date.now()>=dashboardSummary.until)void readDashboard(dashboardSummary);
  }
  return dashboardSummary.metrics;
}
// A clock tick, prompt edit or journal append does not affect aggregate values.
function dashboardRecordChanged(kind,before,next){
  if(!dashboardSummary||!['runs','tasks'].includes(kind))return;
  if(!before||!next||before.status!==next.status){refreshDashboard();return;}
  if(kind==='runs'){
    if(before.taskId!==next.taskId||before.provider!==next.provider||before.startedAt!==next.startedAt||before.finishedAt!==next.finishedAt||
      before.usage?.totalTokens!==next.usage?.totalTokens||before.usage?.costUsd!==next.usage?.costUsd||
      before.executionSnapshot?.agent?.name!==next.executionSnapshot?.agent?.name)refreshDashboard();
  }else if(before.projectId!==next.projectId||next.status==='done'&&(before.updatedAt!==next.updatedAt||
    before.archivedAt!==next.archivedAt||before.sessionContinuation!==next.sessionContinuation))refreshDashboard();
}
const dashboardRanges=[7,14,30];
let dashboardDays=(()=>{try{const saved=Number(localStorage.getItem('aiws.dashboard-range'));return dashboardRanges.includes(saved)?saved:14;}catch{return 14;}})();
const dashboardLiveLimit=8;
const dashboardAgentLabel=agent=>agent.name===agent.provider?providers[agent.provider]||agent.name:agent.name;
const successRate=(done,failed)=>done+failed?tokenPercent(done/(done+failed)*100):'—';
const dashboardCost=usage=>usage?.costUsd==null?'—':usageCost(usage);
function dashboardScope(){
  const projects=workspaceProjects(),projectIds=workspaceProjectIds(projects),live=workspaceSessionRuns(),runIds=new Set(live.map(run=>run.id));
  return {projects,projectIds,live,questions:activeInputRequests().filter(item=>runIds.has(item.runId))};
}
/**
 * Board task counts by status of the scope's projects (state.projectStats, counted by the server): the page holds the
 * live tasks and the ones it loaded, not every task.
 */
function dashboardStatusCount(scope,statuses,projectId=null){
  let total=0;for(const id of projectId?[projectId]:scope.projectIds){const counts=state.projectStats?.[id]?.statuses||{};for(const status of statuses)total+=counts[status]||0;}return total;
}
/** Run and task totals behind the dashboard. */
function dashboardStats(scope,metrics){
  const t=globalThis.AIWSI18n.text,count=states=>dashboardStatusCount(scope,states);
  const live=scope.live,questions=scope.questions.length,failed=count(['failed']),recent=metrics?.recent;
  const usage=recent?.usage?usageText(recent.usage):t('kullanım yok');
  const tile=(dot,label,value,detail,alert=false)=>statTile(dot,label,value,detail,{alert});
  return `<section class="overview-stats" aria-label="${esc(t('Genel durum'))}">${[
    tile('running',t('Çalışan agent'),live.length,statProviders(live.map(run=>run.provider))||t('Şu an çalışan yok')),
    tile('needs',t('Seni bekliyor'),questions,questions?t('Soru veya onay isteği'):t('Bekleyen istek yok'),questions>0),
    tile('review',t('İncelemede'),count(['review','failed']),failed?globalThis.AIWSI18n.template`${failed} başarısız`:t('Sonuçlar onayını bekliyor'),failed>0),
    tile('ready',t('Sırada'),count(['backlog','ready']),t('Hazır ve bekleyen görevler')),
    tile('done',t('Son 24 saat'),recent?.done??'—',!recent?t('Yükleniyor…'):globalThis.AIWSI18n.template`tamamlandı · ${usage}`)
  ].join('')}</section>`;
}
function dashboardPanel(className,title,detail,body,action=''){return `<section class="dashboard-panel ${className}"><header class="dashboard-panel-head"><h2>${title}</h2>${detail?`<small>${detail}</small>`:''}${action}</header>${body}</section>`;}
// The change from the period before, once there is one to compare with.
function dashboardDelta(value,previous){
  if(!previous)return '';const change=Math.round((value-previous)/previous*100),t=globalThis.AIWSI18n.text;
  return `<em class="dashboard-delta" title="${esc(t('önceki döneme göre'))}">${change>0?'↑':change<0?'↓':'→'} ${esc(tokenPercent(Math.abs(change)))}</em>`;
}
function dashboardRangeControl(){return `<div class="view-tabs dashboard-range" role="group" aria-label="${esc(globalThis.AIWSI18n.text('Dönem'))}">${dashboardRanges.map(days=>`<button type="button" class="view-tab${days===dashboardDays?' active':''}" data-dashboard-range="${days}" aria-pressed="${days===dashboardDays}">${days} ${esc(globalThis.AIWSI18n.text('gün'))}</button>`).join('')}</div>`;}
function dashboardActivity(metrics){
  const t=globalThis.AIWSI18n,max=Math.max(1,...metrics.days.map(day=>day.total)),todayStart=metrics.days.at(-1).start;
  const segments=day=>['done','failed','running','other'].map(key=>day[key]?`<span class="is-${key}" style="flex-grow:${day[key]}"></span>`:'').join('');
  const bars=metrics.days.map(day=>{const date=dateTime(day.start,{day:'numeric',month:'short',weekday:'short'});return t.template`<div class="dashboard-day${day.start===todayStart?' is-today':''}" title="${esc(date)}: ${day.total} çalışma · ${day.done} tamamlandı · ${day.failed} başarısız"><span class="dashboard-track"><span class="dashboard-bar" style="height:${day.total/max*100}%">${segments(day)}</span></span><small>${new Date(day.start).getDate()}</small></div>`;}).join('');
  const usage=metrics.chartUsage,{done,failed}=metrics.outcomes;
  const before=metrics.previous.usage;
  const summary=[[t.text('Toplam çalışma'),metrics.total,dashboardDelta(metrics.total,metrics.previous.total)],[t.text('Başarı oranı'),successRate(done,failed),''],[t.text('Toplam token'),usage?tokenCount(usage.totalTokens):'0',dashboardDelta(usage?.totalTokens||0,before?.totalTokens||0)],[t.text('Maliyet'),dashboardCost(usage),dashboardDelta(usage?.costUsd||0,before?.costUsd||0)]].map(([label,value,delta])=>`<div><small>${label}</small><strong>${esc(value)}</strong>${delta}</div>`).join('');
  const legend=[['done',t.text('Tamamlandı')],['failed',t.text('Başarısız')],['running',t.text('Çalışıyor')],['other',t.text('Durduruldu')]].map(([key,label])=>`<span><span class="dashboard-swatch is-${key}"></span>${label}</span>`).join('');
  const chart=metrics.total?`<div class="dashboard-chart" role="img" aria-label="${esc(t.template`${metrics.total} çalışma · ${dashboardDays} gün`)}">${bars}</div><div class="dashboard-legend">${legend}</div>`:`<p class="dashboard-empty">${t.text('Bu dönemde agent çalışması yok.')}</p>`;
  return dashboardPanel('dashboard-activity',t.text('Agent etkinliği'),t.text('Seçili dönem'),`<div class="dashboard-summary">${summary}</div>${chart}`);
}
// Who works on what: every live run, the ones waiting for the user first.
function dashboardLive(scope){
  const t=globalThis.AIWSI18n,questions=scope.questions,waiting=run=>questions.some(item=>item.runId===run.id)||run.status==='waiting';
  const live=scope.live.sort((a,b)=>waiting(b)-waiting(a)||b.startedAt.localeCompare(a.startedAt));
  const rows=live.slice(0,dashboardLiveLimit).map(run=>{
    const item=taskById(run.taskId),place=state.projects.find(value=>value.id===item?.projectId)?.name,question=questions.find(value=>value.runId===run.id);
    const pill=question?window.AIWSUI.statusPill('needs',t.text(question.kind==='approval'?'Onay bekliyor':'Soru soruyor')):window.AIWSUI.statusPill(run.status,statuses[run.status]||run.status);
    return `<button type="button" class="dashboard-live-row" data-open-task="${esc(run.taskId)}">${terminalIcon(run.provider)}<span class="dashboard-live-text"><strong>${esc(runAgentName(run))}</strong><span>${esc(consoleTitle(run))}</span><small>${esc(place||'')}</small></span>${pill}<time data-run-timer="${esc(run.id)}" title="${esc(t.text('Çalışma süresi'))}"></time></button>`;
  }).join('');
  const more=live.length>dashboardLiveLimit?`<button type="button" class="button small ghost" data-dashboard-sessions>${esc(t.template`+${live.length-dashboardLiveLimit} oturum daha`)}</button>`:'';
  const body=rows?`<div class="dashboard-live">${rows}</div>${more}`:`<p class="dashboard-empty">${t.text('Şu an çalışan agent yok. Bir görev başladığında burada görünür.')}</p>`;
  const action=`<button type="button" class="button small ghost" data-dashboard-sessions>${t.text('Canlı oturumlar')}</button>`;
  return dashboardPanel('dashboard-now',t.text('Şu an kim ne yapıyor'),live.length?t.template`${live.length} agent çalışıyor`:'',body,action);
}
function dashboardAgents(metrics){
  const t=globalThis.AIWSI18n,list=metrics.agents,max=Math.max(1,...list.map(agent=>agent.total));
  const rows=list.map(agent=>{const usage=agent.usage;return t.template`<li class="dashboard-agent">${terminalIcon(agent.provider)}<span class="dashboard-agent-name"><strong>${esc(dashboardAgentLabel(agent))}</strong><small>${agent.live?`<span class="ui-dot is-live" data-tone="running"></span>`:''}${agent.total} çalışma · ${successRate(agent.done,agent.failed)} başarı</small></span><span class="dashboard-agent-meter"><span style="width:${agent.total/max*100}%"></span></span><span class="dashboard-agent-usage"><strong>${esc(usage?tokenCount(usage.totalTokens):'0')}</strong><small>${esc(dashboardCost(usage))}</small></span></li>`;}).join('');
  const body=rows?`<ol class="dashboard-agents">${rows}</ol>`:`<p class="dashboard-empty">${t.text('Son yedi günde çalışan agent yok.')}</p>`;
  return dashboardPanel('dashboard-agent-panel',t.text('Agentlar'),t.text('Son 7 gün · token ve maliyet'),body);
}
function dashboardProjects(metrics,scope){
  const t=globalThis.AIWSI18n,projects=new Map(metrics?.projects.map(row=>[row.projectId,row]));
  const items=scope.projects.map(item=>{
    const row=projects.get(item.id),counts=state.projectStats?.[item.id];
    const stats={...row,live:row?.live??counts?.runningAgents??0,open:counts?.open,review:dashboardStatusCount(scope,['review','failed'],item.id)};
    return {item,stats,latest:projectLatest(item.id)};
  }).sort((a,b)=>b.stats.live-a.stats.live||b.latest.localeCompare(a.latest));
  const number=(value,tone='')=>`<td class="is-number${value&&tone?` is-${tone}`:''}">${value||'<span class="dashboard-zero">0</span>'}</td>`;
  const rows=items.map(({item,stats,latest})=>{const usage=stats.usage;return `<tr><th scope="row"><button class="project-group-link" data-project="${esc(item.id)}">${projectBadge(item)}<span class="project-group-name"><strong>${esc(item.name)}</strong><small>${esc(item.repositoryPath)}</small></span></button></th>${number(stats.live,'running')}${number(stats.open)}${number(stats.review,'review')}${number(stats.done,'done')}${number(stats.total)}<td class="is-number">${esc(usage?tokenCount(usage.totalTokens):'0')}<small>${esc(dashboardCost(usage))}</small></td><td class="dashboard-latest">${latest?esc(relative(latest)):'—'}</td><td class="dashboard-row-action"><button type="button" class="button small ghost" data-overview-new-task="${esc(item.id)}" title="${esc(t.text('Yeni görev'))}" aria-label="${esc(item.name)} · ${esc(t.text('Yeni görev'))}">+</button></td></tr>`;}).join('');
  const head=[t.text('Proje'),t.text('Canlı agent'),t.text('Açık görev'),t.text('İnceleme'),t.text('Biten · 7g'),t.text('Çalışma · 7g'),t.text('Token · 7g'),t.text('Son etkinlik')].map((label,index)=>`<th scope="col"${index?' class="is-number"':''}>${label}</th>`).join('');
  return dashboardPanel('dashboard-projects',t.text('Projeler'),t.template`${scope.projects.length} proje`,`<div class="dashboard-table-scroll"><table class="dashboard-table"><thead><tr>${head}<th scope="col"><span class="sr-only">${t.text('İşlemler')}</span></th></tr></thead><tbody>${rows}</tbody></table></div>`);
}
function dashboardTokens(metrics){
  const t=globalThis.AIWSI18n,usage=metrics.days.map(day=>({day,usage:day.usage})),max=Math.max(1,...usage.map(item=>item.usage?.totalTokens||0));
  if(!metrics.chartUsage)return dashboardPanel('dashboard-tokens',t.text('Token kullanımı'),t.text('Seçili dönem'),`<p class="dashboard-empty">${t.text('Bu dönemde agent çalışması yok.')}</p>`);
  const bars=usage.map(({day,usage:value})=>{const tokens=value?.totalTokens||0;return `<div class="dashboard-day" title="${esc(dateTime(day.start,{day:'numeric',month:'short',weekday:'short'}))}: ${esc(tokenCount(tokens))} · ${esc(dashboardCost(value))}"><span class="dashboard-track"><span class="dashboard-bar is-usage" style="height:${tokens/max*100}%"></span></span><small>${new Date(day.start).getDate()}</small></div>`;}).join('');
  return dashboardPanel('dashboard-tokens',t.text('Token kullanımı'),t.text('Seçili dönem'),`<div class="dashboard-chart is-usage" role="img" aria-label="${esc(t.text('Token kullanımı'))}">${bars}</div>`);
}
// Plain facts read from the period's runs and the open tasks; a row is left out when the data does not support it.
function dashboardInsights(metrics,scope){
  const t=globalThis.AIWSI18n,rows=[],names=new Map(scope.projects.map(project=>[project.id,project.name]));
  const top=key=>metrics.projects.reduce((best,row)=>names.has(row.projectId)&&row[key]>(best?.[key]||0)?row:best,null);
  const busiest=metrics.days.reduce((best,day)=>day.total>best.total?day:best,metrics.days[0]);
  if(busiest.total)rows.push([t.text('En yoğun gün'),dateTime(busiest.start,{day:'numeric',month:'short',weekday:'short'}),t.template`${busiest.total} çalışma`]);
  if(metrics.total)rows.push([t.text('Günlük ortalama çalışma'),(metrics.total/dashboardDays).toFixed(1),'']);
  if(metrics.medianSeconds!=null)rows.push([t.text('Medyan çalışma süresi'),clockDuration(metrics.medianSeconds),'']);
  const active=top('chartTotal');if(active)rows.push([t.text('En çok çalışan proje'),names.get(active.projectId),t.template`${active.chartTotal} çalışma`]);
  const costly=top('chartTokens');if(costly)rows.push([t.text('En çok token kullanan proje'),names.get(costly.projectId),tokenCount(costly.chartTokens)]);
  const failing=metrics.failing;if(failing)rows.push([t.text('En çok hata veren agent'),dashboardAgentLabel(failing),t.template`${failing.total} başarısız`]);
  const waiting=state.tasks.reduce((oldest,item)=>item.status==='review'&&!item.archivedAt&&!item.sessionContinuation&&
    scope.projectIds.includes(item.projectId)&&(!oldest||item.updatedAt<oldest.updatedAt)?item:oldest,null);
  if(waiting)rows.push([t.text('En uzun süredir incelemede'),window.AIWSUI.taskTitle(waiting),relative(waiting.updatedAt),waiting.id]);
  const body=rows.length?`<dl class="dashboard-insights">${rows.map(([label,value,detail,taskId])=>`<div><dt>${esc(label)}</dt><dd>${taskId?`<button type="button" class="dashboard-insight-link" data-open-task="${esc(taskId)}">${esc(value)}</button>`:`<strong>${esc(value)}</strong>`}${detail?`<small>${esc(detail)}</small>`:''}</dd></div>`).join('')}</dl>`:`<p class="dashboard-empty">${t.text('Analiz için yeterli veri yok.')}</p>`;
  return dashboardPanel('dashboard-insight-panel',t.text('Öne çıkanlar'),t.text('Seçili dönem'),body);
}
function dashboardHeatmap(metrics){
  const t=globalThis.AIWSI18n,cells=metrics.heatmap;
  const max=Math.max(1,...cells.flat());
  const rows=cells.map((hours,index)=>{const day=dateTime(new Date(2024,0,1+index),{weekday:'short'});return `<span class="dashboard-heat-day">${esc(day)}</span>${hours.map((count,hour)=>`<span class="dashboard-heat-cell" style="--heat:${count?Math.round(20+count/max*80):0}%" title="${esc(day)} ${String(hour).padStart(2,'0')}:00 · ${esc(t.template`${count} çalışma`)}"></span>`).join('')}`;}).join('');
  const hours=[0,6,12,18].map(hour=>`<span style="grid-column:${hour+2}/span 6">${String(hour).padStart(2,'0')}</span>`).join('');
  return dashboardPanel('dashboard-heat-panel',t.text('Yoğunluk haritası'),t.text('Gün ve saate göre agent çalışmaları'),`<div class="dashboard-heat" role="img" aria-label="${esc(t.text('Gün ve saate göre agent çalışmaları'))}">${rows}<span></span>${hours}</div>`);
}
// Open and finished tasks by board column, then runs and tokens by provider.
function dashboardDistribution(metrics,scope){
  const t=globalThis.AIWSI18n;
  const counts=columns.map(column=>({column,count:dashboardStatusCount(scope,column.statuses)})),max=Math.max(1,...counts.map(item=>item.count));
  const tasks=counts.some(item=>item.count)?`<ul class="dashboard-bars">${counts.map(({column,count})=>`<li><span class="dashboard-bars-label"><span class="column-dot ${column.id}"></span>${esc(column.name)}</span><span class="dashboard-agent-meter"><span style="width:${count/max*100}%"></span></span><strong>${count}</strong></li>`).join('')}</ul>`:`<p class="dashboard-empty">${t.text('Henüz görev yok.')}</p>`;
  const byProvider=metrics?.providers||[],providerMax=Math.max(1,...byProvider.map(row=>row.total));
  const rows=byProvider.map(({provider,total,usage})=>{return `<li><span class="dashboard-bars-label">${terminalIcon(provider)}${esc(providers[provider]||provider)}</span><span class="dashboard-agent-meter"><span style="width:${total/providerMax*100}%"></span></span><strong>${total}</strong><small>${esc(usage?tokenCount(usage.totalTokens):'0')}</small></li>`;}).join('');
  return dashboardPanel('dashboard-distribution',t.text('Görev dağılımı'),'',tasks+(rows?`<h3 class="dashboard-subhead">${t.text('Sağlayıcılar')}</h3><ul class="dashboard-bars">${rows}</ul>`:''));
}
function renderDashboard(){
  const board=$('#board'),scope=dashboardScope(),metrics=dashboardMetrics(scope.projectIds);
  board.className='board dashboard-board';
  const pending=dashboardSummary.failed?'İstatistikler okunamadı. Yeniden deneniyor…':'Yükleniyor…';
  const activity=metrics?dashboardActivity(metrics):'<p class="dashboard-empty" role="status">'+esc(globalThis.AIWSI18n.text(pending))+'</p>';
  const charts=(metrics?dashboardTokens(metrics)+dashboardInsights(metrics,scope)+dashboardHeatmap(metrics):'')+dashboardDistribution(metrics,scope);
  setHtml(board,`<div class="dashboard-page">${dashboardStats(scope,metrics)}<div class="dashboard-toolbar">${dashboardRangeControl()}</div><div class="dashboard-grid">${activity}${dashboardLive(scope)}${charts}${dashboardProjects(metrics,scope)}${metrics?dashboardAgents(metrics):''}</div></div>`);
}
document.addEventListener('click',event=>{
  if(event.target.closest('button[data-dashboard-sessions]')){switchScreen('sessions');return;}
  const range=event.target.closest('button[data-dashboard-range]');if(!range)return;
  dashboardDays=Number(range.dataset.dashboardRange);storeSessionValue('aiws.dashboard-range',String(dashboardDays));renderBoard();
});
