'use strict';
// Signing in to the control server: the access token dialog of a service with a control token, the sign-in dialog of a
// multi-user service (identity provider, code host, first-run and break-glass tokens), the account menu and signing out.
const signInErrors={expired:'Oturum açma süresi doldu ya da başka bir sekmede başladı. Yeniden dene.',denied:'Kimlik sağlayıcı oturum açmayı sonlandırdı.','not-allowed':'Bu hesabın bu sunucuda oturum açmasına izin verilmiyor.',unavailable:'Kimlik sağlayıcıya şu an ulaşılamıyor.',invalid:'Oturum açma doğrulanamadı. Yeniden dene.'};
/** A parameter the server's sign-in redirect added to the address (`?sign-in-error=<reason>`), read once and removed from it; '' when absent. */
function takeAddressParameter(name){
  const url=new URL(location.href),value=url.searchParams.get(name);if(!value)return '';
  url.searchParams.delete(name);history.replaceState(history.state,'',`${url.pathname}${url.search}${url.hash}`);
  return value;
}
/** Why a sign-in that came back to the app failed. */
function takeSignInError(){
  const reason=takeAddressParameter('sign-in-error');
  return reason?globalThis.AIWSI18n.text(signInErrors[reason]||signInErrors.invalid):'';
}
let signInDialogOpening=false;
// The API-token creation dialog also has a field-token, but its secret is read-only.
const signInDialogOpen=()=>$('#modal[open] #field-token[type="password"],#modal[open] #sign-in-methods');
/** Opens on a 401: the access token dialog, or on a multi-user service its sign-in choices. */
async function showSignInDialog(){
  if(signInDialogOpening||signInDialogOpen())return;
  signInDialogOpening=true;
  let config;try{discardSignedOutState();config=await authSession();}finally{signInDialogOpening=false;}
  if(signInDialogOpen())return;
  if(config.mode==='sign-in')showSignInChoices(config);else showAccessTokenDialog();
}
function showAccessTokenDialog(){showModal(globalThis.AIWSI18n.text('Kontrol merkezine bağlan'),globalThis.AIWSI18n.template`<form><p class="form-hint">Bu sunucu erişim anahtarı istiyor. Anahtar yalnız bu sekmenin oturumunda saklanır.</p>${field(globalThis.AIWSI18n.text('Erişim anahtarı'),'token','','password','required autofocus autocomplete="off"')}${formFooter(globalThis.AIWSI18n.text('Bağlan'))}</form>`,async data=>{const previous=token;token=String(data.get('token')).trim();try{await api('/state');}catch(cause){token=previous;throw cause;} sessionStorage.setItem('aiws.token',token); stream();});}
/** Each method is a link to /auth/login/<method>, a top-level navigation to the identity provider; a token signs in through /auth/token. */
function showSignInChoices(config){
  const t=globalThis.AIWSI18n,message=takeSignInError(),available=config.methods.filter(method=>method.available);
  // A token kept from a single-user session would be sent instead of the session cookie.
  token='';sessionStorage.removeItem('aiws.token');
  const label=method=>esc(t.format('{name} ile oturum aç',{name:method.name}));
  const methods=config.methods.map(method=>method.available?`<a class="button primary sign-in-method" href="/auth/login/${encodeURIComponent(method.id)}" data-sign-in-method="${esc(method.id)}">${label(method)}</a>`:`<button type="button" class="button sign-in-method" disabled title="${esc(t.text('Bu oturum açma yöntemi şu an kullanılamıyor.'))}">${label(method)}</button>`).join('');
  const tokenHint=config.bootstrap?t.text('İlk yönetici, sunucunun oluşturduğu ilk kurulum anahtarıyla oturum açar.'):t.text('Kimlik sağlayıcıya ulaşılamadığında acil durum anahtarı kısa bir yönetici oturumu açar.');
  const methodChoice=config.bootstrap&&available.length>1?`<div class="form-field"><label for="field-sign-in-method">${esc(t.text('Oturum açma yöntemi'))}</label><select id="field-sign-in-method" name="method">${available.map(method=>`<option value="${esc(method.id)}">${esc(method.name)}</option>`).join('')}</select></div>`:'';
  const tokenForm=config.bootstrap||config.breakGlass?`<details class="sign-in-token"${config.bootstrap?' open':''}><summary>${esc(t.text('Anahtarla oturum aç'))}</summary><p class="form-hint">${esc(tokenHint)}</p>${field(esc(t.text('Anahtar')),'token','','password','required autocomplete="off"')}${methodChoice}</details>${formFooter(esc(t.text('Anahtarla devam et')))}`:'';
  showModal(t.text('Oturum aç'),`<form>${message?`<p class="form-hint sign-in-error" role="alert">${esc(message)}</p>`:''}<p class="form-hint">${esc(t.text('Bu kontrol merkezini birden çok kişi kullanıyor. Devam etmek için oturum aç.'))}</p><div id="sign-in-methods" class="sign-in-methods">${methods||`<p class="form-hint">${esc(t.text('Kullanılabilir oturum açma yöntemi yok.'))}</p>`}</div>${tokenForm}</form>`,tokenForm?async data=>{
    const result=await api('/auth/token','POST',{token:String(data.get('token')||'').trim(),...(data.get('method')?{method:String(data.get('method'))}:{})});
    if(result.redirect)location.assign(result.redirect);else location.reload();
    // The page leaves; the dialog stays as it is until then.
    await new Promise(()=>{});
  }:undefined);
}

// The account menu: who is signed in, team administration, API tokens and signing out. Shown only on a multi-user service.
/** A person's code host account as people read it: the host and the login (linked-accounts.js, team-admin.js). */
const linkedAccountText=(host,login)=>login?`${host} @${login}`:host;
/** Code host sign-in methods of the service, whose accounts people link to theirs (linked-accounts.js). */
const codeHostSignInMethods=session=>(session?.methods||[]).filter(method=>method.id!=='oidc');
/** System administrators and team admins may open the users and teams dialog (team-admin.js). */
const canAdministerTeams=user=>!!user&&(user.admin||(user.teams||[]).some(team=>team.role==='admin'));
function accountInitials(name){return String(name||'?').trim().split(/\s+/).slice(0,2).map(part=>part[0]||'').join('').toUpperCase()||'?';}
function renderAccount(session){
  const user=session?.user,box=$('#account');box.hidden=!user;if(!user)return;
  const t=globalThis.AIWSI18n,label=t.format('Hesap: {name}',{name:user.name});
  $('#account-initials').textContent=accountInitials(user.name);$('#account-button').setAttribute('aria-label',label);$('#account-button').title=label;
  $('#account-name').textContent=user.name;$('#account-detail').textContent=[user.email||user.login,user.admin?t.text('Yönetici'):''].filter(Boolean).join(' · ');
  $('#open-team-admin').hidden=!canAdministerTeams(user);
  // Linking a code host account needs the browser session and a code host to link.
  $('#open-linked-accounts').hidden=user.method==='api-token'||!codeHostSignInMethods(session).length&&!(user.accounts||[]).length;
  // The audit log is for system administrators; a token without the admin scope cannot read it.
  $('#open-audit-log').hidden=!user.admin||!canAdministerService();
  // A connection with an API token (the desktop app) has no browser session to end.
  $('#sign-out').hidden=user.method==='api-token';
}
const accountMenuItems=()=>[...$('#account-menu').querySelectorAll('[role=menuitem]:not([hidden])')];
function openAccountMenu(){$('#account-menu').hidden=false;$('#account-button').setAttribute('aria-expanded','true');accountMenuItems()[0]?.focus({preventScroll:true});}
function closeAccountMenu(returnFocus=false){$('#account-menu').hidden=true;const button=$('#account-button');button.setAttribute('aria-expanded','false');if(returnFocus)button.focus({preventScroll:true});}
async function signOut(){
  closeAccountMenu();
  try{await api('/auth/logout','POST');}catch(cause){error(cause.message);return;}
  location.reload();
}
$('#account-button').addEventListener('click',()=>{if($('#account-menu').hidden)openAccountMenu();else closeAccountMenu();});
$('#account').addEventListener('keydown',event=>{if($('#account-menu').hidden)return;if(event.key==='Escape'){event.stopPropagation();closeAccountMenu(true);return;}window.AIWSUI.menuNavigate(event,$('#account-menu'),accountMenuItems());});
document.addEventListener('click',event=>{if(!$('#account-menu').hidden&&!$('#account').contains(event.target))closeAccountMenu();});
$('#sign-out').addEventListener('click',()=>void signOut());
void authSession().then(renderAccount);
