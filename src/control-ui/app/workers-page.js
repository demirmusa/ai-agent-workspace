'use strict';
// Workers of an execution backend that lists them (capabilities.workloads, such as Kubernetes): the Workers page for system
// administrators (GET /api/system/workers: every Job and pod, leftovers included) and the Worker line of an active run's
// summary for the project's members (GET /api/runs/:run/worker, used by run-summaries.js). One timer refreshes what is shown.
const workersPollMs=3000;
let workersReport=null,workersError='',workersLoading=null,workersLoadedAt=0;
/** The last worker report of each active run shown in a run summary: {report, refused, error, at, loading}. */
const runWorkers=new Map();

/** A worker state's status tone and label; the run statuses' labels where they mean the same. */
function workerStateInfo(value){
  const t=globalThis.AIWSI18n.text;
  const known={creating:['idle',t('Oluşturuluyor')],pending:['needs',t('Node veya imaj bekliyor')],starting:['running',t('Başlıyor')],running:['running',statuses.running],succeeded:['done',statuses.done],
    failed:['failed',statuses.failed],stuck:['failed',t('Başlayamıyor')],terminating:['idle',t('Siliniyor')],unknown:['idle',t('Durumu bilinmiyor')]}[value];
  return known?{tone:known[0],label:known[1]}:{tone:'idle',label:String(value||'')};
}
function workerStatePill(worker){const info=workerStateInfo(worker.state);return window.AIWSUI.statusPill(info.tone,info.label);}
/** A moment as "5 dk önce", with the full date and time as its tooltip. */
const workerTimeHtml=value=>`<time datetime="${esc(value)}" title="${esc(dateTime(value))}">${esc(agoShort(value))}</time>`;
/** The pod's phase with what explains it, such as "Pending · Unschedulable". */
const workerPhaseText=worker=>[worker.phase,worker.reason].filter(Boolean).join(' · ');

function workerContainerHtml(container){
  const t=globalThis.AIWSI18n.text,tone=container.state==='running'?'running':container.state==='waiting'?'needs':container.state==='terminated'?(container.exitCode===0?'done':'failed'):'idle';
  // Like the reason, the container state is Kubernetes' own word (waiting, running, terminated).
  const detail=container.reason||container.state;
  const title=[container.init?t('Hazırlık adımı (init container)'):'',container.message,container.exitCode!==undefined?`${t('Çıkış kodu')} ${container.exitCode}`:'',container.restarts?globalThis.AIWSI18n.format('{count} kez yeniden başladı',{count:container.restarts}):''].filter(Boolean).join(' · ');
  return `<span class="ui-chip" data-tone="${tone}"${title?` title="${esc(title)}"`:''}>${esc(container.name)} · ${esc(detail)}</span>`;
}
function workerEventHtml(event){
  return `<li class="worker-event" data-tone="${event.type==='Warning'?'needs':'idle'}" title="${esc(`${event.type} · ${event.object}`)}"><strong>${esc(event.reason)}</strong><span>${esc(event.message)}</span>${event.count>1?`<small>×${esc(event.count)}</small>`:'<small></small>'}${event.lastSeen?workerTimeHtml(event.lastSeen):'<span></span>'}</li>`;
}
/** The task of a worker as a button that opens it, or its id when this state does not hold the task. */
function workerTaskHtml(worker){
  const t=globalThis.AIWSI18n,item=worker.taskId&&state.tasks.find(entry=>entry.id===worker.taskId);
  if(item)return `<button type="button" class="worker-task" data-open-task="${esc(item.id)}" title="${esc(t.text('Görevi aç'))}"><small>${esc(taskKey(item))}</small><span>${esc(window.AIWSUI.taskTitle(item))}</span></button>`;
  return `<span class="worker-task is-unknown"><span>${esc(worker.taskId?t.format('Görev {id}',{id:shortId(worker.taskId)}):t.text('Görevi bilinmiyor'))}</span></span>`;
}
function workerCardHtml(worker){
  const t=globalThis.AIWSI18n,tone=workerStateInfo(worker.state).tone,key=`worker:${worker.job}`;
  const place=worker.projectId?projectName(state.projects.find(entry=>entry.id===worker.projectId)||(isGeneralProject(worker.projectId)?state.generalWorkspace:null))||shortId(worker.projectId):'';
  const leftover=worker.followed?'':`<span class="ui-chip" data-tone="needs" data-worker-leftover title="${esc(t.text('Bu Job’u izleyen bir çalışma yok: çalışması bitti ve Job silinemedi ya da başka bir servis başlattı. Kubernetes bitmiş Job’u süresi dolunca siler.'))}">${esc(t.text('Artık Job'))}</span>`;
  const row=(label,value)=>value?`<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`:'';
  const started=worker.startedAt||worker.createdAt;
  const meta=[
    row(t.text('Proje'),place?esc(place):''),
    row(t.text('Çalışma kimliği'),worker.runId?copyField(`${key}:run`,worker.runId):''),
    row('Job',copyField(`${key}:job`,worker.job)),
    row('Pod',worker.pod?copyField(`${key}:pod`,worker.pod):`<span class="worker-none">${esc(t.text('Henüz pod yok'))}</span>`),
    row(t.text('Faz'),esc(workerPhaseText(worker))),
    row('Node',worker.node?esc(worker.node):''),
    row(t.text('Başladı'),started?workerTimeHtml(started):''),
    row(t.text('Yeniden başlatma'),`<span class="${worker.restarts?'worker-restarts':''}">${esc(worker.restarts)}</span>`)
  ].join('');
  const containers=worker.containers.length?`<div class="worker-containers" aria-label="${esc(t.text('Containerlar'))}">${worker.containers.map(workerContainerHtml).join('')}</div>`:'';
  const message=worker.message?`<p class="worker-message" data-tone="${tone}">${esc(worker.message)}</p>`:'';
  const events=worker.events.length?`<section class="worker-events"><h3>${esc(t.text('Son olaylar'))}</h3><ul>${worker.events.map(workerEventHtml).join('')}</ul></section>`:'';
  return `<article class="worker-card ui-card" data-tone="${tone}" data-worker="${esc(worker.job)}"><header class="worker-card-head">${workerTaskHtml(worker)}${leftover}${workerStatePill(worker)}</header><dl class="worker-meta">${meta}</dl>${containers}${message}${events}</article>`;
}
/** A warning above the workers, such as missing rights to read cluster events. */
const workerWarningHtml=text=>`<p class="worker-warning" data-tone="needs" role="status">${window.AIWSUI.icon('triangle')}<span>${esc(text)}</span></p>`;
function renderWorkersPage(){
  const board=$('#board'),t=globalThis.AIWSI18n;board.className='board workers-board';
  if(Date.now()-workersLoadedAt>=workersPollMs)void loadWorkers();
  const report=workersReport,workers=report?.workers||[];
  const error=workersError?`<p class="worker-warning" data-tone="failed" role="alert">${window.AIWSUI.icon('alert')}<span>${esc(t.format('Workerlar okunamadı: {error}',{error:workersError}))}</span></p>`:'';
  const bar=report?`<div class="workers-bar"><span>${t.template`Namespace <code>${esc(report.namespace)}</code> · ${esc(report.backend)}`}</span><button type="button" class="button small ghost" data-workers-refresh>${window.AIWSUI.icon('refresh')}${esc(t.text('Yenile'))}</button></div>`:'';
  const body=!report?(error?'':`<p class="workers-loading" role="status"><span class="ui-spinner" aria-hidden="true"></span>${esc(t.text('Workerlar yükleniyor…'))}</p>`)
    :workers.length?`<div class="workers-list">${workers.map(workerCardHtml).join('')}</div>`
    :emptyState({className:'workers-empty',title:esc(t.text('Çalışan worker yok')),text:esc(t.text('Bir görev başladığında Job’u, pod’u ve olayları burada görünür; çalışma bitince Job silinir.'))});
  setHtml(board,`<div class="workers-page">${error}${(report?.warnings||[]).map(workerWarningHtml).join('')}${bar}${body}</div>`);
}
/** The footer count of the Workers page: workers and leftover Jobs. */
function workersSummary(){
  const workers=workersReport?.workers;if(!workers)return '';
  const leftover=workers.filter(worker=>!worker.followed).length;
  return globalThis.AIWSI18n.format(leftover?'{count} worker · artık Job: {leftover}':'{count} worker',{count:workers.length,leftover});
}
/** Reads the workers report; a 409 means the active execution mode has no workers, so the screen goes away for it. */
function loadWorkers(){
  if(workersLoading)return workersLoading;
  const mode=state.settings?.executionMode;
  workersLoading=(async()=>{
    try{workersReport=await api('/system/workers');workersError='';}
    catch(failure){if(failure.status===409){workersRefused.add(mode);workersReport=null;workersError='';}else workersError=failure.message;}
    finally{workersLoading=null;workersLoadedAt=Date.now();}
    if(activeScreen==='workers')scheduleRender();
  })();
  return workersLoading;
}

/** Reads one run's worker for its summary line. */
async function loadRunWorker(runId){
  const entry=runWorkers.get(runId);if(entry?.loading)return;
  runWorkers.set(runId,{...entry,loading:true});
  try{runWorkers.set(runId,{report:await api(`/runs/${encodeURIComponent(runId)}/worker`),at:Date.now()});}
  catch(failure){runWorkers.set(runId,{refused:failure.status===409,error:failure.status===409?'':failure.message,at:Date.now()});}
  scheduleRender();
}
/** Whether a run summary shows a Worker line: the run is active and its execution mode lists workers. */
const runShowsWorker=run=>activeRun(run)&&listsWorkers(run.executionMode);
/** The Worker line of a run summary (a dt/dd pair): pod or Job, state, phase and the last event. Empty for runs without workers. */
function runWorkerHtml(run){
  if(!runShowsWorker(run)){runWorkers.delete(run.id);return '';}
  const t=globalThis.AIWSI18n,entry=runWorkers.get(run.id);
  if(!entry||!entry.loading&&Date.now()-entry.at>=workersPollMs)void loadRunWorker(run.id);
  if(entry?.refused)return '';
  const worker=entry?.report?.worker,event=worker?.events[0];
  const warnings=(entry?.report?.warnings||[]).map(text=>`<span class="run-worker-note" data-tone="needs">${esc(text)}</span>`).join('');
  const body=worker?`<span class="run-worker-head">${workerStatePill(worker)}${copyField(`${run.id}:worker`,worker.pod||worker.job)}</span>${workerPhaseText(worker)?`<small>${esc(workerPhaseText(worker))}</small>`:''}${event?`<span class="run-worker-event" data-tone="${event.type==='Warning'?'needs':'idle'}"><strong>${esc(event.reason)}</strong> ${esc(event.message)}</span>`:''}`
    :entry?.error?`<span class="run-worker-note" data-tone="failed">${esc(entry.error)}</span>`
    :`<small>${esc(entry?.report?t.text('Bu çalışmanın şu an bir worker’ı yok'):t.text('Worker bilgisi alınıyor…'))}</small>`;
  return `<dt>Worker</dt><dd class="run-worker" data-run-worker="${esc(run.id)}">${body}${warnings}</dd>`;
}

// One timer: the Workers page while it shows, and the worker of the open task's active runs.
const workersTimer=setInterval(()=>{
  if(document.hidden)return;
  if(activeScreen==='workers'&&workersScreenAvailable())void loadWorkers();
  const item=task();if(!item||$('#task-panel').hidden)return;
  for(const run of taskRuns(item.id))if(runShowsWorker(run)&&!runWorkers.get(run.id)?.loading)void loadRunWorker(run.id);
},workersPollMs);
document.addEventListener('click',event=>{if(event.target.closest('button[data-workers-refresh]'))void loadWorkers();});
