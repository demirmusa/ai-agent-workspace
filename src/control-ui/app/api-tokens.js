'use strict';
// Personal and service API tokens of a multi-user service (auth/api-tokens.ts on the server): the list of the tokens the
// person may manage, creating one (shown once) and revoking. Opened from the account menu; the server checks every change.
const apiTokenScopes=['read','write','terminal','admin'];
const apiTokenExpiryDays=[7,30,90,365];
function apiTokenScopeLabel(scope){const t=globalThis.AIWSI18n.text;return {read:t('Okuma'),write:t('Değiştirme'),terminal:t('Terminal ve dosyalar'),admin:t('Yönetim')}[scope]||scope;}
function apiTokenScopeHint(scope){const t=globalThis.AIWSI18n.text;return {read:t('Görebildiğin her şeyi okur; her anahtarda vardır.'),write:t('Görev oluşturur, çalıştırır, yanıtlar ve birleştirir.'),terminal:t('Proje terminallerini, scriptleri ve dosyaları kullanır.'),admin:t('Kullanıcıları, ekipleri ve servisi yönetir; yalnız yöneticiler için.')}[scope]||'';}
/** What a token is, when it ends and when it was last used: one line of plain text. */
function apiTokenDetail(token){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,date=value=>dateTime(value,{dateStyle:'medium'});
  return [token.hint,token.kind==='service'?f('{team} ekibinde {role}',{team:token.teamName||token.teamId,role:teamRoleLabel(token.role)}):token.userName||'',
    f('Oluşturulma: {date}',{date:date(token.createdAt)}),token.expiresAt?f('Bitiş: {date}',{date:date(token.expiresAt)}):t('Süresi dolmaz'),
    token.lastUsedAt?f('Son kullanım: {time} önce',{time:relative(token.lastUsedAt)}):t('Hiç kullanılmadı')].filter(Boolean).join(' · ');
}

/** Opens the token list with fresh data. A connection that itself uses an API token lists and revokes, but cannot create. */
async function showApiTokens(){
  const session=await reloadAuthSession(),me=session.user;
  renderAccount(session);
  let tokens;
  try{tokens=await api('/tokens');}catch(cause){error(cause.message);return;}
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,viaToken=me?.method==='api-token';
  const rows=tokens.map(token=>`<li class="team-admin-row"><div class="team-admin-main"><span class="team-admin-name">${esc(token.name)}${teamAdminChip(token.kind==='service'?t('Servis'):t('Kişisel'))}${token.expired?teamAdminChip(t('Süresi doldu')):''}</span><small>${esc(apiTokenDetail(token))}</small></div><div class="team-admin-chips">${token.scopes.map(scope=>teamAdminChip(apiTokenScopeLabel(scope))).join('')}</div><button type="button" class="button small ghost danger" data-token-revoke="${esc(token.id)}" data-token-name="${esc(token.name)}">${esc(t('Geçersiz kıl'))}</button></li>`);
  const action=viaToken?'':`<button type="button" class="button small primary" data-token-new><span aria-hidden="true">+</span> ${esc(t('Yeni anahtar'))}</button>`;
  showModal(t('API anahtarları'),`<div class="api-tokens">${viaToken?`<p class="form-hint">${esc(t('Bu bağlantı bir API anahtarı kullanıyor. Yeni anahtar, tarayıcıda oturum açınca oluşturulur.'))}</p>`:''}${teamAdminToolbar(f('Anahtar sayısı: {count}',{count:tokens.length}),action)}${teamAdminList(rows,t('Henüz API anahtarı yok'))}</div>`,undefined,{size:'wide',description:t('Kişisel anahtarla CLI ve masaüstü uygulaması senin adına bağlanır; servis anahtarları otomasyon içindir. Anahtar yalnız oluşturulurken bir kez gösterilir.')});
}

/** The form of a new token; service tokens are offered to team admins and system administrators. */
async function showApiTokenForm(){
  const session=await reloadAuthSession(),t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format;
  let teams=[];
  if(canAdministerTeams(session.user)){try{teams=await api('/teams');}catch{teams=[];}}
  const expiry=`<div class="form-field"><label for="field-token-expiry">${esc(t('Geçerlilik'))}</label><select id="field-token-expiry" name="expiresInDays">${apiTokenExpiryDays.map(days=>`<option value="${days}"${days===90?' selected':''}>${esc(days===365?t('1 yıl'):f('{days} gün',{days}))}</option>`).join('')}<option value="">${esc(t('Süresi dolmaz'))}</option></select></div>`;
  const scopes=`<fieldset class="api-token-scopes"><legend>${esc(t('İzinler'))}</legend>${apiTokenScopes.map(scope=>`<label class="api-token-scope"><input type="checkbox" name="scopes" value="${scope}"${scope==='read'?' checked disabled':''}${scope==='admin'?' data-token-admin-scope':''}><span><strong>${esc(apiTokenScopeLabel(scope))}</strong><small>${esc(apiTokenScopeHint(scope))}</small></span></label>`).join('')}<small class="form-hint">${esc(t('Anahtar hiçbir zaman senin yapabildiğinden fazlasını yapamaz; rolün değişirse anahtar da hemen değişir.'))}</small></fieldset>`;
  const service=teams.length?`<div class="form-field"><label for="field-token-kind">${esc(t('Tür'))}</label><select id="field-token-kind" name="kind" data-token-kind><option value="personal" selected>${esc(t('Kişisel anahtar'))}</option><option value="service">${esc(t('Servis anahtarı (otomasyon)'))}</option></select></div><div class="form-grid" data-token-service hidden><div class="form-field"><label for="field-token-team">${esc(t('Ekip'))}</label><select id="field-token-team" name="team">${teams.map(team=>`<option value="${esc(team.id)}">${esc(team.name)}</option>`).join('')}</select></div><div class="form-field"><label for="field-token-role">${esc(t('Ekipteki rol'))}</label><select id="field-token-role" name="role">${teamRoleOptions('member')}</select></div></div>`:'';
  showModal(t('Yeni API anahtarı'),`<form>${field(esc(t('Anahtar adı')),'name','','text','required maxlength="80" autocomplete="off" autofocus')}${service}${expiry}${scopes}${formFooter(esc(t('Oluştur')))}</form>`,async data=>{
    const kind=data.get('kind')||'personal',days=data.get('expiresInDays');
    const created=await api('/tokens','POST',{name:String(data.get('name')||'').trim(),kind,scopes:['read',...data.getAll('scopes').map(String)],...(days?{expiresInDays:Number(days)}:{}),...(kind==='service'?{team:String(data.get('team')),role:String(data.get('role'))}:{})});
    showApiTokenCreated(created);
  });
}

/** Shows a new token the one time it can be seen. */
function showApiTokenCreated({token,view}){
  const t=globalThis.AIWSI18n.text;
  showModal(t('API anahtarın hazır'),`<div class="api-token-created"><p class="form-hint">${esc(t('Anahtarı şimdi kopyala: bir daha gösterilmez. CLI ve masaüstü uygulaması onu AIWS_CONTROL_TOKEN değişkeninden okur.'))}</p><div class="api-token-secret">${field(esc(view.name),'token',token,'text','readonly spellcheck="false" autocomplete="off"')}<button type="button" class="button small" data-token-copy>${esc(t('Kopyala'))}</button></div><footer class="modal-footer"><button type="button" class="button" data-token-list>${esc(t('Anahtarlara dön'))}</button></footer></div>`);
}

async function revokeApiToken(button){
  const t=globalThis.AIWSI18n.text;
  if(!await confirmModal(t('Anahtar geçersiz kılınsın mı?'),globalThis.AIWSI18n.format('{name} anahtarı hemen çalışmayı bırakır; onu kullanan CLI, masaüstü uygulaması veya otomasyon artık bağlanamaz.',{name:button.dataset.tokenName}),{confirmLabel:t('Geçersiz kıl'),danger:true}))return;
  try{await api(`/tokens/${encodeURIComponent(button.dataset.tokenRevoke)}`,'DELETE');}catch(cause){error(cause.message);return;}
  toast(t('Anahtar geçersiz kılındı'));
  await showApiTokens();
}

document.addEventListener('click',event=>{
  const target=event.target.closest?.('#modal [data-token-new],#modal [data-token-revoke],#modal [data-token-copy],#modal [data-token-list]');if(!target)return;
  if(target.matches('[data-token-new]'))void showApiTokenForm();
  else if(target.matches('[data-token-revoke]'))void revokeApiToken(target);
  else if(target.matches('[data-token-list]'))void showApiTokens();
  else void copyText($('#modal [name=token]').value).then(copied=>copied?toast(globalThis.AIWSI18n.text('Kopyalandı')):error(globalThis.AIWSI18n.text('Panoya erişilemiyor')));
});
document.addEventListener('change',event=>{if(event.target.matches?.('#modal [data-token-kind]')){const service=event.target.value==='service';$('#modal [data-token-service]').hidden=!service;const admin=$('#modal [data-token-admin-scope]');admin.disabled=service;if(service)admin.checked=false;}});
$('#open-api-tokens').addEventListener('click',()=>{closeAccountMenu();void showApiTokens();});
