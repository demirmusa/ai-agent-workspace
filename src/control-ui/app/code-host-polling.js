'use strict';
// Settings → Git → the code host subtab: what automatic sync watches (each organization or account polled, the
// projects probed one by one) and how much of the host's request budget is left (GET /api/code-hosts/polling).
async function renderCodeHostPolling(container){
  if(!container||!canAdministerService())return;
  let status;try{status=await api('/code-hosts/polling');}catch{return;}
  if(container.isConnected)container.innerHTML=codeHostPollingMarkup(status);
}
function codeHostPollingMarkup(status){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,number=window.AIWSUI.number;
  if(!status.autoSyncSeconds)return `<p class="code-host-polling-note">${esc(t('Otomatik eşitleme kapalı.'))}</p>`;
  if(!status.scopes.length&&!status.probed)return `<p class="code-host-polling-note">${esc(t('Henüz izlenen bağlı proje yok.'))}</p>`;
  const hostName=id=>(state.codeHosts||[]).find(host=>host.id===id)?.name||id;
  const scopes=status.scopes.map(scope=>{
    const facts=[f('{count} proje',{count:number(scope.projects)}),scope.lastPollAt?f('son denetim {time}',{time:time(scope.lastPollAt)}):t('henüz denetlenmedi')];
    const budget=(scope.budget||[]).map(item=>f('{resource}: {remaining} / {limit} istek kaldı, {time} yenilenir',{resource:item.resource,remaining:number(item.remaining),limit:number(item.limit),time:time(item.resetAt)}));
    const problem=scope.waitingUntil?f('{host} beklemeyi istedi; {time} itibarıyla devam eder.',{host:hostName(scope.host),time:time(scope.waitingUntil)}):scope.error||'';
    return `<li><strong>${esc(hostName(scope.host))} · ${esc(scope.scope)}</strong><small>${esc(facts.join(' · '))}</small>${budget.map(line=>`<small>${esc(line)}</small>`).join('')}${problem?`<small class="code-host-polling-problem">${esc(problem)}</small>`:''}</li>`;
  }).join('');
  const probed=status.probed?`<li><strong>${esc(f('{count} proje tek tek denetleniyor',{count:number(status.probed)}))}</strong></li>`:'';
  return `<div class="code-host-polling-title">${esc(t('Değişiklik denetimi'))}</div><ul class="code-host-polling-list">${scopes}${probed}</ul><p class="code-host-polling-note">${esc(f('Her kuruluş veya hesap için tek sorgu; her proje ayrıca {minutes} dakikada bir tam eşitlenir.',{minutes:number(status.reconcileMinutes)}))}</p>`;
}
