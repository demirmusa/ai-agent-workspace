'use strict';
// Code host accounts linked to AIWS users (auth/directory.ts on the server). A person links their own account by signing
// in with the host from the account menu; a system administrator links someone's account by its login from the users
// list. Work items and comments of a linked account act as its person, with their project roles.
const accountLinkErrors={'in-use':'Bu hesap başka bir kişiye bağlı. Önce oradan bağlantısını kaldır.',expired:'Hesap bağlama süresi doldu ya da başka bir oturumda başladı. Yeniden dene.',denied:'Kod barındırma servisi bağlamayı sonlandırdı.',unavailable:'Bu kod barındırma servisiyle şu an hesap bağlanamıyor.'};

/**
 * The linked accounts of a person: the signed-in person's own (no `userId`), or for a system administrator anyone's.
 * Each code host the service offers is a row: the linked login, or how to link one.
 */
async function showLinkedAccounts(userId){
  const session=await reloadAuthSession(),me=session.user;renderAccount(session);
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,self=!userId||userId===me.id;
  let person=me,accounts=me.accounts||[];
  if(!self){
    let users;try{users=await api('/users');}catch(cause){error(cause.message);return;}
    person=users.find(user=>user.id===userId);if(!person){error(t('Kullanıcı bulunamadı'));return;}
    accounts=person.identities.filter(identity=>identity.method!=='oidc');
  }
  // A person links through the host's sign-in; an administrator links for anyone through the host's account lookup.
  const signIn=new Map(codeHostSignInMethods(session).map(method=>[method.id,method]));
  const lookup=new Map((state.codeHosts||[]).filter(host=>me.admin&&host.capabilities.includes('users')).map(host=>[host.id,host]));
  const hostIds=[...new Set([...signIn.keys(),...lookup.keys(),...accounts.map(account=>account.method)])];
  const rows=hostIds.map(id=>{
    const name=signInMethodName(session,id),account=accounts.find(item=>item.method===id);
    const detail=account?[f('Bağlı hesap: {account}',{account:linkedAccountText(name,account.login)}),account.linkedBy?t('yönetici bağladı'):''].filter(Boolean).join(' · '):t('Bağlı hesap yok');
    const action=account?`<button type="button" class="button small ghost danger" data-account-unlink="${esc(id)}" data-account-user="${esc(person.id)}" data-account-name="${esc(linkedAccountText(name,account.login))}">${esc(t('Bağlantıyı kaldır'))}</button>`
      :self&&signIn.get(id)?.available?`<button type="button" class="button small primary" data-account-sign-in-link="${esc(id)}">${esc(f('{host} ile bağla',{host:name}))}</button>`
      :lookup.has(id)?`<button type="button" class="button small" data-account-link-form="${esc(id)}" data-account-user="${esc(person.id)}">${esc(t('Hesap bağla'))}</button>`:'';
    return `<li class="team-admin-row"><div class="team-admin-main"><span class="team-admin-name">${esc(name)}</span><small>${esc(detail)}</small></div>${action}</li>`;
  });
  const back=self?'':`<footer class="modal-footer"><button type="button" class="button" data-account-back>${esc(t('Kullanıcılara dön'))}</button></footer>`;
  showModal(self?t('Bağlı hesaplar'):f('{name} · bağlı hesaplar',{name:person.name}),`<div class="linked-accounts">${teamAdminList(rows,t('Bu sunucuda bağlanabilecek kod barındırma hesabı yok'))}${back}</div>`,undefined,{size:'wide',description:t('Bağlı hesabın iş kayıtlarında ve yorumlarında başlattığı işler, sorduğu istekler ve verdiği cevaplar bu kişi adına, onun proje rolleriyle çalışır. Proje yalnız bağlı kullanıcılara izin veriyorsa başka hesaplar iş başlatamaz.')});
}

/** A system administrator links someone's account by the login (or id) the host looks up. */
function showAccountLinkForm(hostId,userId){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,host=(state.codeHosts||[]).find(item=>item.id===hostId)?.name||hostId;
  showModal(f('{host} hesabı bağla',{host}),`<form><p class="form-hint">${esc(f('{host} hesabı değişmeyen kimliğiyle saklanır; hesap adı sonradan değişse de bağlantı kalır. Yöneticinin bağladığı hesap bu kişiyi yalnız iş kayıtlarında ve yorumlarda temsil eder, onunla oturum açılamaz; kişi hesabını kendisi bağlarsa onunla oturum da açabilir.',{host}))}</p>${field(esc(t('Hesap adı')),'account','','text','required maxlength="100" autocomplete="off" autofocus spellcheck="false"')}${formFooter(esc(t('Bağla')))}</form>`,async data=>{
    await api(`/users/${encodeURIComponent(userId)}/accounts/${encodeURIComponent(hostId)}`,'PUT',{account:String(data.get('account')||'').trim()});
    toast(t('Hesap bağlandı'));await showLinkedAccounts(userId);
  });
}

/** Starts linking the person's own account: the host's sign-in proves the account is theirs and comes back to the app. */
async function linkOwnAccount(hostId){
  try{const {redirect}=await api(`/auth/link/${encodeURIComponent(hostId)}`,'POST');location.assign(redirect);}catch(cause){error(cause.message);}
}

async function unlinkAccount(button){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,userId=button.dataset.accountUser,self=userId===(await authSession()).user?.id;
  if(!await confirmModal(t('Hesap bağlantısı kaldırılsın mı?'),f('{account} artık bu kişi adına iş başlatamaz ve cevap veremez.',{account:button.dataset.accountName}),{confirmLabel:t('Bağlantıyı kaldır'),danger:true}))return;
  try{await api(`/users/${encodeURIComponent(userId)}/accounts/${encodeURIComponent(button.dataset.accountUnlink)}`,'DELETE');}catch(cause){error(cause.message);return;}
  toast(t('Hesap bağlantısı kaldırıldı'));await showLinkedAccounts(self?undefined:userId);
}

// The host's sign-in sends the browser back with the linked host (`?account-linked=<host>`) or why it failed.
{
  const t=globalThis.AIWSI18n.text,linked=takeAddressParameter('account-linked'),failed=takeAddressParameter('account-link-error');
  if(linked)void authSession().then(session=>toast(globalThis.AIWSI18n.format('{host} hesabın bağlandı',{host:codeHostSignInMethods(session).find(method=>method.id===linked)?.name||linked})));
  if(failed)error(t(accountLinkErrors[failed]||'Hesap bağlanamadı. Yeniden dene.'));
}

document.addEventListener('click',event=>{
  const target=event.target.closest?.('#modal [data-account-sign-in-link],#modal [data-account-link-form],#modal [data-account-unlink],#modal [data-account-back],#modal [data-account-list]');if(!target)return;
  if(target.matches('[data-account-sign-in-link]'))void linkOwnAccount(target.dataset.accountSignInLink);
  else if(target.matches('[data-account-link-form]'))showAccountLinkForm(target.dataset.accountLinkForm,target.dataset.accountUser);
  else if(target.matches('[data-account-unlink]'))void unlinkAccount(target);
  else if(target.matches('[data-account-list]'))void showLinkedAccounts(target.dataset.accountList);
  else void showTeamAdmin('users');
});
$('#open-linked-accounts').addEventListener('click',()=>{closeAccountMenu();void showLinkedAccounts();});
