'use strict';
// A team's provider credentials (auth/provider-credentials.ts on the server): the provider keys the team stored, setting
// and removing them (write-only: a value is never shown again, only its last characters), whether the team may use the
// installation's keys, and the team's usage by provider and credential source. Opened from the team list of the
// administration dialog by the team's admins; the server checks every change.
const teamUsageDays=30;
function credentialSourceLabel(source){const t=globalThis.AIWSI18n.text;return {team:t('Ekibin anahtarı'),installation:t('Kurulumun anahtarı'),none:t('Anahtar yok')}[source]||source;}

/** One credential variable: whether it is set (its last characters and when), a write-only field and its actions. */
function teamCredentialRow(item){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format;
  const detail=item.set?[item.hint,f('Güncellendi: {date}',{date:dateTime(item.updatedAt,{dateStyle:'medium'})})].filter(Boolean).join(' · '):t('Ayarlanmadı');
  return `<li class="team-admin-row team-credential-row" data-credential-row="${esc(item.name)}"><div class="team-admin-main"><span class="team-admin-name team-credential-name">${esc(item.name)}${item.set?teamAdminChip(t('Ayarlı')):''}</span><small>${esc(detail)}</small></div><input type="password" data-credential-value="${esc(item.name)}" autocomplete="new-password" spellcheck="false" maxlength="4096" placeholder="${esc(item.set?t('Yeni değer'):t('Değer'))}" aria-label="${esc(f('{name} değeri',{name:item.name}))}"><button type="button" class="button small" data-credential-save="${esc(item.name)}">${esc(t('Kaydet'))}</button>${item.set?`<button type="button" class="button small ghost danger" data-credential-remove="${esc(item.name)}">${esc(t('Kaldır'))}</button>`:''}</li>`;
}
/** The team's runs of the last days by provider and credential source. */
function teamUsageTable(usage,providerNames){
  const t=globalThis.AIWSI18n.text,cost=row=>row.costUsd===null?'—':usageCost({...row,costComplete:true});
  if(!usage.providers.length)return `<p class="form-hint team-admin-empty">${esc(t('Bu dönemde çalıştırma yok'))}</p>`;
  const row=(cells,head=false)=>`<tr>${cells.map(cell=>head?`<th scope="col">${esc(cell)}</th>`:`<td>${esc(cell)}</td>`).join('')}</tr>`;
  return `<table class="team-usage-table"><thead>${row([t('Sağlayıcı'),t('Kaynak'),t('Çalıştırmalar'),t('Tokenler'),t('Maliyet')],true)}</thead><tbody>${usage.providers.map(item=>row([providerNames.get(item.provider)||item.provider,credentialSourceLabel(item.source),String(item.runs),tokenCount(item.totalTokens),cost(item)])).join('')}</tbody><tfoot>${row([t('Toplam'),'',String(usage.total.runs),tokenCount(usage.total.totalTokens),cost(usage.total)])}</tfoot></table>`;
}

/** Opens a team's provider credentials and usage with fresh data. */
async function showTeamCredentials(teamId){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,me=teamAdminData?.session.user,path=`/teams/${encodeURIComponent(teamId)}`;
  let view,usage;
  try{[view,usage]=await Promise.all([api(`${path}/credentials`),api(`${path}/usage?days=${teamUsageDays}`)]);}catch(cause){error(cause.message);return;}
  const providerNames=new Map(view.providers.map(provider=>[provider.id,provider.name]));
  const providers=view.providers.map(provider=>`<section class="team-editor-section"><div class="team-admin-toolbar"><h3>${esc(provider.name)}</h3>${teamAdminChip(credentialSourceLabel(provider.source))}</div><ul class="team-admin-list">${provider.variables.map(teamCredentialRow).join('')}</ul></section>`).join('');
  const policy=`<section class="team-credentials-policy"><label class="team-admin-switch"><input type="checkbox" class="ui-switch" role="switch" data-credential-installation="${esc(view.teamId)}"${view.installationCredentials?' checked':''}${me?.admin?'':' disabled'}><span>${esc(t('Ekibin anahtarı olmayan sağlayıcılarda kurulumun anahtarlarını kullan'))}</span></label><p class="form-hint">${esc(me?.admin?t('Kapalıyken ekibin projeleri yalnız ekibin kendi anahtarlarıyla çalışır.'):t('Bunu yalnız sistem yöneticileri değiştirebilir.'))}</p></section>`;
  const usageSection=`<section class="team-editor-section"><div class="team-admin-toolbar"><h3>${esc(t('Kullanım'))}</h3><span class="team-admin-summary">${esc(f('Son {days} gün',{days:usage.days}))}</span></div>${teamUsageTable(usage,providerNames)}</section>`;
  showModal(f('Sağlayıcı anahtarları: {team}',{team:view.teamName}),`<div class="team-credentials" data-team-credentials="${esc(view.teamId)}">${policy}${providers}${usageSection}<footer class="modal-footer"><button type="button" class="button ghost" data-team-back><span aria-hidden="true">←</span> ${esc(t('Geri'))}</button></footer></div>`,undefined,{size:'wide',description:t('Ekibin projelerindeki çalıştırmalar bu anahtarları kullanır. Değerler şifreli saklanır ve bir daha gösterilmez; yalnız son karakterleri görünür.')});
}

async function teamCredentialAction(target){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format;
  if(target.matches('[data-team-credentials-open]')){await showTeamCredentials(target.dataset.teamCredentialsOpen);return;}
  const teamId=target.closest('[data-team-credentials]').dataset.teamCredentials,path=`/teams/${encodeURIComponent(teamId)}/credentials`;
  if(target.matches('[data-credential-save]')){
    const name=target.dataset.credentialSave,field=$(`#modal [data-credential-value="${CSS.escape(name)}"]`),value=field.value.trim();
    if(!value){field.focus();return;}
    target.disabled=true;
    try{await api(`${path}/${encodeURIComponent(name)}`,'PUT',{value});}catch(cause){target.disabled=false;error(cause.message);return;}
    field.value='';toast(f('{name} kaydedildi',{name}));await showTeamCredentials(teamId);return;
  }
  if(target.matches('[data-credential-remove]')){
    const name=target.dataset.credentialRemove;
    if(!await confirmModal(t('Anahtar kaldırılsın mı?'),f('{name} ekipten kaldırılsın mı? Ekibin çalıştırmaları izin verildiyse kurulumun anahtarını kullanır.',{name}),{confirmLabel:t('Kaldır'),danger:true}))return;
    try{await api(`${path}/${encodeURIComponent(name)}`,'DELETE');}catch(cause){error(cause.message);return;}
    toast(f('{name} kaldırıldı',{name}));await showTeamCredentials(teamId);
  }
}
async function teamCredentialPolicy(target){
  target.disabled=true;
  try{await api(`/teams/${encodeURIComponent(target.dataset.credentialInstallation)}/credentials`,'PATCH',{installationCredentials:target.checked});toast(globalThis.AIWSI18n.text('Ekibin anahtar kuralı güncellendi'));}
  catch(cause){target.checked=!target.checked;error(cause.message);}
  await showTeamCredentials(target.dataset.credentialInstallation);
}
document.addEventListener('click',event=>{const target=event.target.closest?.('#modal [data-team-credentials-open],#modal [data-credential-save],#modal [data-credential-remove]');if(target)void teamCredentialAction(target);});
document.addEventListener('change',event=>{if(event.target.matches?.('#modal [data-credential-installation]'))void teamCredentialPolicy(event.target);});
// Enter in a value field saves that variable.
document.addEventListener('keydown',event=>{if(event.key==='Enter'&&event.target.matches?.('#modal [data-credential-value]')){event.preventDefault();$(`#modal [data-credential-save="${CSS.escape(event.target.dataset.credentialValue)}"]`)?.click();}});
