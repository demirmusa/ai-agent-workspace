'use strict';
// Settings → Git → the code host subtab: what automatic sync watches (each organization or account polled, the
// projects probed one by one), how much of the host's request budget is left and the webhook endpoints with the
// deliveries they took (GET /api/code-hosts/polling).
async function renderCodeHostPolling(container){
  if(!container||!canAdministerService())return;
  let status;try{status=await api('/code-hosts/polling');}catch{return;}
  if(container.isConnected)container.innerHTML=codeHostPollingMarkup(status);
}
function codeHostPollingMarkup(status){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,number=window.AIWSUI.number;
  if(!status.autoSyncSeconds)return `<p class="code-host-polling-note">${esc(t('Otomatik eşitleme kapalı.'))}</p>`;
  if(!status.scopes.length&&!status.probed&&!status.webhooks?.length)return `<p class="code-host-polling-note">${esc(t('Henüz izlenen bağlı proje yok.'))}</p>`;
  const hostName=id=>(state.codeHosts||[]).find(host=>host.id===id)?.name||id;
  const scopes=status.scopes.map(scope=>{
    const facts=[f('{count} proje',{count:number(scope.projects)}),scope.lastPollAt?f('son denetim {time}',{time:time(scope.lastPollAt)}):t('henüz denetlenmedi')];
    const budget=(scope.budget||[]).map(item=>f('{resource}: {remaining} / {limit} istek kaldı, {time} yenilenir',{resource:item.resource,remaining:number(item.remaining),limit:number(item.limit),time:time(item.resetAt)}));
    const problem=scope.waitingUntil?f('{host} beklemeyi istedi; {time} itibarıyla devam eder.',{host:hostName(scope.host),time:time(scope.waitingUntil)}):scope.error||'';
    return `<li><strong>${esc(hostName(scope.host))} · ${esc(scope.scope)}</strong><small>${esc(facts.join(' · '))}</small>${budget.map(line=>`<small>${esc(line)}</small>`).join('')}${problem?`<small class="code-host-polling-problem">${esc(problem)}</small>`:''}</li>`;
  }).join('');
  const probed=status.probed?`<li><strong>${esc(f('{count} proje tek tek denetleniyor',{count:number(status.probed)}))}</strong></li>`:'';
  const webhooks=(status.webhooks||[]).map(hook=>{
    const facts=hook.active?[f('{accepted} teslim alındı · {duplicates} tekrar · {refused} reddedildi',{accepted:number(hook.accepted),duplicates:number(hook.duplicates),refused:number(hook.refused)}),hook.lastDeliveryAt?f('son teslim {time}',{time:time(hook.lastDeliveryAt)}):t('henüz teslim yok')]:[t('Kapalı: değişiklik algılamada webhook seçili değil.')];
    return `<li><strong>${esc(f('{host} webhook',{host:hostName(hook.host)}))}</strong><small><code>${esc(hook.url||hook.path)}</code></small><small>${esc(facts.join(' · '))}</small>${hook.error?`<small class="code-host-polling-problem">${esc(hook.error)}</small>`:''}</li>`;
  }).join('');
  return `<div class="code-host-polling-title">${esc(t('Değişiklik denetimi'))}</div><ul class="code-host-polling-list">${scopes}${probed}${webhooks}</ul><p class="code-host-polling-note">${esc(f('Her kuruluş veya hesap için tek sorgu; her proje ayrıca {minutes} dakikada bir tam eşitlenir.',{minutes:number(status.reconcileMinutes)}))}</p>`;
}
