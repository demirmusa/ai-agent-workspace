'use strict';
// Bulk repository onboarding (service/onboarding.ts): many repositories of a code host become projects at once. The
// dialog lists the host's repositories to pick from, takes the defaults every new project gets (a repository's own
// .aiws.yml may only narrow them), then follows the job: repositories that already are projects are skipped, failures are reported one by
// one, and running it again finishes what failed. Opt-in discovery (a .aiws.yml or a topic) is set up in its own dialog.
const onboardingStatusLabel=status=>globalThis.AIWSI18n.text({queued:'Sırada',running:'Klonlanıyor',created:'Eklendi',skipped:'Zaten proje',failed:'Başarısız',cancelled:'İptal edildi'}[status]||status);
/** Repositories (lowercase owner/name) the projects of `hostId` are connected to; the server also checks each folder's remote. */
const onboardedRepositories=hostId=>new Set((state.projects||[]).filter(item=>item.connection?.host===hostId&&item.connection.repository).map(item=>String(item.connection.repository).toLowerCase()));

/** The bulk onboarding dialog for `hostId` (default: the first host that lists repositories). */
function openRepositoryOnboarding(hostId){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,hosts=repositoryListHosts();
  if(!hosts.length){error(t('Depolarını listeleyebilen bir kod barındırıcı eklentisi yok.'));return;}
  let host=hosts.find(item=>item.id===hostId)||hosts[0],listing=null,controller;const chosen=new Set();
  const hostField=hosts.length>1?`<div class="form-field"><label for="onboarding-host">${esc(t('Kod barındırıcı'))}</label><select id="onboarding-host" name="host">${hosts.map(item=>`<option value="${esc(item.id)}" ${item.id===host.id?'selected':''}>${esc(item.name)}</option>`).join('')}</select></div>`:'';
  const switchRow=(id,name,label,hint)=>`<div class="settings-switch-row"><div class="settings-row-text"><label for="${id}">${esc(label)}</label><small>${esc(hint)}</small></div><input type="checkbox" class="ui-switch" role="switch" id="${id}" name="${name}"></div>`;
  const body=`<form class="repository-onboarding" novalidate>${hostField}
<section class="repository-onboarding-picker"><div class="repository-onboarding-toolbar"><input type="search" id="onboarding-filter" aria-label="${esc(t('Depo ara'))}" placeholder="${esc(t('Depo ara…'))}"><label class="repository-onboarding-all"><input type="checkbox" id="onboarding-select-all"> ${esc(t('Görünenleri seç'))}</label></div>
<p class="folder-browser-status" id="onboarding-status" role="status"></p><div class="repository-onboarding-list" id="onboarding-list" role="group" aria-label="${esc(t('Depolar'))}"></div></section>
<details class="repository-onboarding-defaults"><summary>${esc(t('Yeni projelerin varsayılanları'))}</summary><div class="form-grid">
<div class="form-field"><label for="onboarding-maxConcurrent">${esc(t('Aynı anda en çok agent'))} <span class="form-optional">${esc(t('(isteğe bağlı)'))}</span></label><input id="onboarding-maxConcurrent" name="maxConcurrent" type="number" ${concurrencyLimitAttrs()}></div>
<div class="form-field"><label for="onboarding-workerImage">${esc(t('Worker imajı'))} <span class="form-optional">${esc(t('(isteğe bağlı)'))}</span></label><input id="onboarding-workerImage" name="workerImage" maxlength="300" spellcheck="false" autocomplete="off"></div>
<div class="form-field"><label for="onboarding-autoStartLabel">${esc(t('Otomatik başlatma etiketi'))} <span class="form-optional">${esc(t('(isteğe bağlı)'))}</span></label><input id="onboarding-autoStartLabel" name="autoStartLabel" maxlength="50" autocomplete="off"></div>
<div class="form-field" id="onboarding-team-field" hidden><label for="onboarding-team">${esc(t('Ekip'))}</label><select id="onboarding-team" name="team"><option value="">${esc(t('Varsayılan ekip'))}</option></select></div></div>
${switchRow('onboarding-autoStart','autoStartWorkItems',t('Yeni iş kayıtlarını otomatik başlat'),t('Yazma izni olanların açtığı yeni iş kayıtları tetik kelimesi olmadan Hazır olur.'))}
${switchRow('onboarding-connect','connect',t('Projeleri kod barındırıcıyla bağla'),t('Her proje deponun bağlı panosuna bağlanır; bağlanamayan proje yine eklenir ve uyarı gösterilir.'))}
<small class="form-hint">${esc(f('Deponun kökündeki {file} bu varsayılanları yalnız daraltabilir: sınırları düşürebilir, otomatik başlatmayı kapatabilir.',{file:'.aiws.yml'}))}</small></details>
${formFooter(t('Seçilenleri ekle'),`<button type="button" class="button ghost" data-action="repository-discovery">${esc(t('Otomatik keşif…'))}</button>`)}</form>`;
  showModal(t('Depoları toplu ekle'),body,async(data,form)=>{
    if(!chosen.size)throw new Error(t('En az bir depo seç.'));
    const number=Number(data.get('maxConcurrent')),image=String(data.get('workerImage')||'').trim(),label=String(data.get('autoStartLabel')||'').trim();
    const defaults={...(data.get('maxConcurrent')?{maxConcurrent:number}:{}),...(image?{worker:{image}}:{}),...(data.get('autoStartWorkItems')?{autoStartWorkItems:true}:{}),...(label?{autoStartLabel:label}:{})};
    const team=String(data.get('team')||'');
    const job=await api('/onboarding','POST',{host:host.id,repositories:[...chosen],...(Object.keys(defaults).length?{defaults}:{}),...(data.get('connect')?{connect:true}:{}),...(team?{team}:{})});
    showOnboardingJob(job);
  },{size:'wide',description:t('Seçtiğin her depo projelerin klasör köküne klonlanır ve proje olur. Zaten proje olan depolar atlanır; yeniden çalıştırmak yalnız eksik kalanları ekler.')});
  const form=$('#modal form'),list=$('#onboarding-list',form),filter=$('#onboarding-filter',form),all=$('#onboarding-select-all',form),status=$('#onboarding-status',form);
  const visible=()=>{const query=filter.value.trim().toLowerCase();return (listing||[]).filter(item=>item.repository.toLowerCase().includes(query));};
  const draw=message=>{
    const known=onboardedRepositories(host.id),shown=visible(),limited=shown.slice(0,500);
    status.textContent=message||(!listing?t('Depolar yükleniyor…'):globalThis.AIWSI18n.format('{chosen} seçili · {shown} / {total} depo',{chosen:chosen.size,shown:limited.length,total:listing.length}));
    setHtml(list,limited.map(item=>{const key=item.repository.toLowerCase(),done=known.has(key);return `<label class="repository-onboarding-row${done?' is-onboarded':''}"><input type="checkbox" value="${esc(item.repository)}" ${chosen.has(item.repository)?'checked':''}><span>${esc(item.repository)}</span>${item.private?`<span class="source-badge">${esc(t('Gizli'))}</span>`:''}${item.archived?`<span class="source-badge">${esc(t('Arşivli'))}</span>`:''}${done?`<span class="source-badge">${esc(t('Zaten proje'))}</span>`:''}</label>`;}).join('')||(listing?`<p class="form-hint">${esc(t('Eşleşen depo yok.'))}</p>`:''));
    all.checked=limited.length>0&&limited.every(item=>chosen.has(item.repository));
  };
  const load=async()=>{
    listing=null;chosen.clear();draw();controller?.abort();controller=new AbortController();const current=host;
    try{const repositories=await api(`/code-hosts/${encodeURIComponent(current.id)}/repositories`,'GET',undefined,{signal:controller.signal});if(current!==host||!form.isConnected)return;listing=repositories;draw();}
    catch(cause){if(cause.name!=='AbortError'&&form.isConnected)draw(cause.message);}
  };
  list.addEventListener('change',event=>{const box=event.target.closest('input[type=checkbox]');if(!box)return;if(box.checked)chosen.add(box.value);else chosen.delete(box.value);draw();});
  all.addEventListener('change',()=>{for(const item of visible().slice(0,500)){if(all.checked)chosen.add(item.repository);else chosen.delete(item.repository);}draw();});
  filter.addEventListener('input',()=>draw());
  $('#onboarding-host',form)?.addEventListener('change',event=>{host=hosts.find(item=>item.id===event.target.value)||host;void load();});
  form.addEventListener('click',event=>{if(event.target.closest('[data-action="repository-discovery"]'))openRepositoryDiscovery(host.id);});
  form.addEventListener('modalreset',()=>controller?.abort(),{once:true});
  // Teams exist only with sign-in; without them the field stays hidden.
  if(canAdministerService())void api('/teams').then(teams=>{if(!form.isConnected||!Array.isArray(teams)||!teams.length)return;$('#onboarding-team',form).insertAdjacentHTML('beforeend',teams.map(team=>`<option value="${esc(team.id)}">${esc(team.name)}</option>`).join(''));$('#onboarding-team-field',form).hidden=false;}).catch(()=>{});
  void load();
}

/** The rows of a job: each repository with its outcome, the project it became and what did not work. */
function onboardingJobRows(job){
  return job.items.map(item=>`<li class="repository-onboarding-item" data-status="${esc(item.status)}"><span class="repository-onboarding-state">${esc(onboardingStatusLabel(item.status))}</span><span class="repository-onboarding-name">${esc(item.repository)}${item.projectName&&item.status!=='failed'?` → ${esc(item.projectName)}`:''}</span>${item.connected?`<span class="source-badge">${esc(globalThis.AIWSI18n.text('Bağlandı'))}</span>`:''}${item.message?`<small>${esc(item.message)}</small>`:''}${(item.warnings||[]).map(warning=>`<small class="is-warning">${esc(warning)}</small>`).join('')}</li>`).join('');
}
/** Follows a job until every repository is done; closing the dialog stops following it, never the job. */
function showOnboardingJob(job){
  const t=globalThis.AIWSI18n.text,id=job.id;
  showModal(globalThis.AIWSI18n.format('{count} depo ekleniyor',{count:job.items.length}),`<div class="repository-onboarding-job" data-job="${esc(id)}"><p class="form-hint" id="onboarding-job-summary" role="status"></p><ol class="repository-onboarding-items" id="onboarding-job-items"></ol></div><footer class="modal-footer"><div class="modal-footer-right"><button type="button" class="button ghost" data-action="close-modal">${esc(t('Kapat'))}</button><button type="button" class="button" id="onboarding-job-cancel">${esc(t('Durdur'))}</button></div></footer>`,null,{size:'wide',description:t('Depolar birkaç tanesi aynı anda klonlanır. Pencereyi kapatmak işi durdurmaz.')});
  const render=current=>{
    const frame=$(`.repository-onboarding-job[data-job="${id}"]`);if(!frame||!$('#modal').open)return false;const counts=current.counts;
    $('#onboarding-job-summary').textContent=globalThis.AIWSI18n.format('{created} eklendi · {skipped} zaten proje · {failed} başarısız · {waiting} bekliyor',{created:counts.created,skipped:counts.skipped,failed:counts.failed,waiting:counts.queued+counts.running})+(current.status==='cancelled'?` · ${t('Durduruldu')}`:'');
    setHtml($('#onboarding-job-items'),onboardingJobRows(current));$('#onboarding-job-cancel').hidden=current.status!=='running';return current.status==='running';
  };
  $('#onboarding-job-cancel').onclick=async()=>{try{render(await api(`/onboarding/${encodeURIComponent(id)}/cancel`,'POST',{}));}catch(cause){error(cause.message);}};
  const follow=async()=>{if(!render(job))return;await new Promise(resolve=>setTimeout(resolve,1000));try{job=await api(`/onboarding/${encodeURIComponent(id)}`);}catch(cause){error(cause.message);return;}void follow();};
  void follow();
}

/** Opt-in discovery: a code host is scanned every few minutes and its repositories with a .aiws.yml (or the topic) become projects. */
function openRepositoryDiscovery(hostId){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,hosts=repositoryListHosts(),current=state.settings?.repositoryDiscovery||null,chosen=current?.host||hostId||hosts[0]?.id;
  const body=`<form class="repository-discovery" novalidate>
<div class="settings-switch-row"><div class="settings-row-text"><label for="discovery-enabled">${esc(t('Otomatik keşif açık'))}</label><small>${esc(f('{file} dosyası olan (veya konu etiketini taşıyan) yeni depolar bir sonraki taramada proje olur.',{file:'.aiws.yml'}))}</small></div><input type="checkbox" class="ui-switch" role="switch" id="discovery-enabled" name="enabled" ${current?'checked':''}></div>
<div class="form-grid"><div class="form-field"><label for="discovery-host">${esc(t('Kod barındırıcı'))}</label><select id="discovery-host" name="host">${hosts.map(item=>`<option value="${esc(item.id)}" ${item.id===chosen?'selected':''}>${esc(item.name)}</option>`).join('')}</select></div>
<div class="form-field"><label for="discovery-interval">${esc(t('Tarama aralığı (dakika)'))}</label><input id="discovery-interval" name="intervalMinutes" type="number" min="5" max="1440" required value="${esc(String(current?.intervalMinutes??60))}"></div>
<div class="form-field"><label for="discovery-topic">${esc(t('Konu etiketi'))} <span class="form-optional">${esc(t('(isteğe bağlı)'))}</span></label><input id="discovery-topic" name="topic" maxlength="50" pattern="[a-z0-9][a-z0-9\\-]*" spellcheck="false" autocomplete="off" value="${esc(current?.topic||'')}"></div></div>
<div class="settings-switch-row"><div class="settings-row-text"><label for="discovery-connect">${esc(t('Projeleri kod barındırıcıyla bağla'))}</label><small>${esc(t('Her yeni proje deponun bağlı panosuna bağlanır.'))}</small></div><input type="checkbox" class="ui-switch" role="switch" id="discovery-connect" name="connect" ${current?.connect?'checked':''}></div>
<p class="form-hint" id="discovery-last-scan" role="status"></p>
${formFooter(t('Kaydet'),`<button type="button" class="button ghost" id="discovery-scan" ${current?'':'disabled'}>${esc(t('Şimdi tara'))}</button>`)}</form>`;
  showModal(t('Otomatik depo keşfi'),body,async data=>{
    const topic=String(data.get('topic')||'').trim();
    await api('/settings','PATCH',{repositoryDiscovery:data.get('enabled')?{host:String(data.get('host')),intervalMinutes:Number(data.get('intervalMinutes')),...(topic?{topic}:{}),...(data.get('connect')?{connect:true}:{})}:null});
    toast(t('Keşif ayarları kaydedildi'));
  },{description:t('Yalnız sistem yöneticileri değiştirebilir. Depodaki .aiws.yml proje varsayılanlarını (worker, sınırlar, otomatik başlatma, etiketler) taşıyabilir.')});
  const form=$('#modal form'),last=$('#discovery-last-scan',form);
  const describe=scan=>scan?f('Son tarama {time}: {listed} depo, {checked} dosya okundu, {matched} yeni depo.',{time:new Date(scan.at).toLocaleString(globalThis.AIWSI18n.locale),listed:scan.listed,checked:scan.checked,matched:scan.matched})+(scan.error?` ${scan.error}`:''):t('Henüz tarama yapılmadı.');
  void api('/onboarding').then(overview=>{if(form.isConnected)last.textContent=describe(overview.discovery?.lastScan);}).catch(()=>{});
  $('#discovery-scan',form).onclick=async event=>{
    const button=event.currentTarget;button.disabled=true;last.textContent=t('Taranıyor…');
    try{const result=await api('/onboarding/scan','POST',{});if(result.job){showOnboardingJob(result.job);return;}if(form.isConnected)last.textContent=describe(result.scan);}
    catch(cause){if(form.isConnected)last.textContent=cause.message;}finally{button.disabled=false;}
  };
}
