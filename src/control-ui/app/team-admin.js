'use strict';
// Users and teams of a multi-user service (auth/directory.ts on the server): the administration dialog with its teams,
// people and project ownership, and the team editor with group mappings and members (a team's provider credentials:
// app/team-credentials.js). Opened from the account menu by
// system administrators and team admins; the server checks every change again.
const teamRoles=['viewer','member','admin'];
let teamAdminData=null;
function teamRoleLabel(role){const t=globalThis.AIWSI18n.text;return {viewer:t('İzleyici'),member:t('Üye'),admin:t('Ekip yöneticisi')}[role]||role;}
/** Options of a role select; `empty` adds a first option for no role. */
function teamRoleOptions(selected,empty=''){return `${empty?`<option value=""${selected?'':' selected'}>${esc(empty)}</option>`:''}${teamRoles.map(role=>`<option value="${role}"${role===selected?' selected':''}>${esc(teamRoleLabel(role))}</option>`).join('')}`;}
/** A sign-in method's name, or a code host's (whose accounts can be linked without being a sign-in method). */
const signInMethodName=(session,id)=>session.methods?.find(method=>method.id===id)?.name||state.codeHosts?.find(host=>host.id===id)?.name||id;
/** Where a role comes from: added by hand, the team's role for everyone, or a group of a sign-in method. Plain text. */
function membershipSourceText(session,source){const i18n=globalThis.AIWSI18n,from=source.kind==='manual'?i18n.text('elle eklendi'):source.kind==='everyone'?i18n.text('herkes'):i18n.format('{method} grubu {group}',{method:signInMethodName(session,source.method),group:source.group});return `${from}: ${teamRoleLabel(source.role)}`;}
/** A list chip; `tone` (foundation.css data-tone, for example `needs` for a warning) colors it. */
const teamAdminChip=(text,tone)=>`<span class="team-admin-chip"${tone?` data-tone="${esc(tone)}"`:''}>${esc(text)}</span>`;
function teamAdminPerson(user,detail){return `<span class="team-admin-avatar" aria-hidden="true">${esc(accountInitials(user?.name))}</span><div class="team-admin-main"><span class="team-admin-name">${esc(user?.name||'?')}</span>${detail?`<small>${esc(detail)}</small>`:''}</div>`;}
const teamAdminList=(rows,empty)=>rows.length?`<ul class="team-admin-list">${rows.join('')}</ul>`:`<p class="form-hint team-admin-empty">${esc(empty)}</p>`;
const teamAdminToolbar=(summary,action='')=>`<div class="team-admin-toolbar"><span class="team-admin-summary">${esc(summary)}</span>${action}</div>`;

/** Opens the administration dialog with fresh data; `tab` selects teams, users or projects. */
async function showTeamAdmin(tab){
  const session=await reloadAuthSession(),me=session.user;
  renderAccount(session);
  // Someone who just gave up their last admin role is shown out of the dialog.
  if(!canAdministerTeams(me)){if($('#modal .team-admin'))$('#modal').close();return;}
  let teams,users;
  try{[teams,users]=await Promise.all([api('/teams'),api('/users')]);}catch(cause){error(cause.message);return;}
  teamAdminData={session,teams,users};
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,teamNames=new Map(teams.map(team=>[team.id,team.name]));
  const teamRows=teams.map(team=>`<li class="team-admin-row"><div class="team-admin-main"><span class="team-admin-name">${esc(team.name)}${team.isDefault?teamAdminChip(t('Varsayılan ekip')):''}</span>${team.description?`<small>${esc(team.description)}</small>`:''}<small>${esc([f('Üye: {members} · Proje: {projects}',{members:team.members.filter(member=>member.sources.some(source=>source.kind!=='everyone')).length,projects:team.projectIds.length}),team.everyone?f('Herkes: {role}',{role:teamRoleLabel(team.everyone)}):'',team.maxConcurrent?f('Agent sınırı: {count}',{count:team.maxConcurrent}):''].filter(Boolean).join(' · '))}</small></div><button type="button" class="button small ghost" data-team-credentials-open="${esc(team.id)}">${esc(t('Sağlayıcı anahtarları'))}</button><button type="button" class="button small" data-team-edit="${esc(team.id)}">${esc(t('Düzenle'))}</button></li>`);
  const userRows=users.map(user=>{
    // A code host identity is also the person's linked account there (linked-accounts.js).
    const methods=user.identities.map(identity=>identity.method==='oidc'?signInMethodName(session,identity.method):linkedAccountText(signInMethodName(session,identity.method),identity.login)).join(', ');
    const chips=user.teams.filter(membership=>teamNames.has(membership.teamId)).map(membership=>teamAdminChip(`${teamNames.get(membership.teamId)} · ${teamRoleLabel(membership.role)}`)).join('');
    const controls=me.admin?`<button type="button" class="button small ghost" data-account-list="${esc(user.id)}">${esc(t('Bağlı hesaplar'))}</button><label class="team-admin-switch"><input type="checkbox" class="ui-switch" role="switch" data-user-admin="${esc(user.id)}"${user.admin?' checked':''}><span>${esc(t('Sistem yöneticisi'))}</span></label><button type="button" class="button small ghost danger" data-user-remove="${esc(user.id)}"${user.id===me.id?' disabled':''}>${esc(t('Kaldır'))}</button>`:user.admin?teamAdminChip(t('Sistem yöneticisi')):'';
    return `<li class="team-admin-row">${teamAdminPerson(user,[user.email||user.login,methods].filter(Boolean).join(' · '))}${chips?`<div class="team-admin-chips">${chips}</div>`:''}${controls}</li>`;
  });
  const ownerOf=projectId=>teams.find(team=>team.projectIds.includes(projectId))?.id||'default';
  const projectRows=me.admin?state.projects.filter(project=>!project.general).map(project=>`<li class="team-admin-row"><div class="team-admin-main"><span class="team-admin-name">${esc(project.name)}</span><small>${esc(project.repositoryPath)}</small></div><select data-project-team="${esc(project.id)}" aria-label="${esc(f('{project} projesinin ekibi',{project:project.name}))}">${teams.map(team=>`<option value="${esc(team.id)}"${ownerOf(project.id)===team.id?' selected':''}>${esc(team.name)}</option>`).join('')}</select></li>`):[];
  const sections=[
    {id:'teams',label:t('Ekipler'),body:teamAdminToolbar(f('Ekip sayısı: {count}',{count:teams.length}),me.admin?`<button type="button" class="button small primary" data-team-new><span aria-hidden="true">+</span> ${esc(t('Yeni ekip'))}</button>`:'')+teamAdminList(teamRows,t('Henüz ekip yok'))},
    {id:'users',label:t('Kullanıcılar'),description:t('Oturum açmış herkes burada görünür. Kimin oturum açabileceğini AIWS_AUTH_ALLOWED belirler.'),body:teamAdminToolbar(f('Kullanıcı sayısı: {count}',{count:users.length}))+teamAdminList(userRows,t('Henüz kimse oturum açmadı'))},
    ...me.admin?[{id:'projects',label:t('Projeler'),description:t('Her proje bir ekibe aittir; ekip seçilmemiş projeler varsayılan ekibindir.'),body:teamAdminList(projectRows,t('Henüz proje yok'))}]:[],
  ];
  showModal(t('Kullanıcılar ve ekipler'),`<div class="team-admin">${settingsSubtabsMarkup('team-admin',t('Kullanıcı ve ekip bölümleri'),sections)}</div>`,undefined,{size:'wide',description:t('Ekipleri, üyelerini ve rollerini, kimlik sağlayıcı grup eşlemelerini ve projelerin hangi ekibe ait olduğunu yönet.')});
  if(tab)selectSettingsSubtab($('#modal [data-settings-subtabs="team-admin"]'),tab);
}

function teamGroupRow(session,mapping={method:session.methods?.[0]?.id||'oidc',group:'',role:'member'}){
  const t=globalThis.AIWSI18n.text,methods=session.methods?.length?session.methods:[{id:mapping.method,name:mapping.method}];
  return `<li class="team-admin-row team-editor-group" data-group-row><select data-group-method aria-label="${esc(t('Oturum açma yöntemi'))}">${methods.map(method=>`<option value="${esc(method.id)}"${method.id===mapping.method?' selected':''}>${esc(method.name)}</option>`).join('')}</select><input data-group-name value="${esc(mapping.group)}" maxlength="200" spellcheck="false" autocomplete="off" placeholder="engineering · acme/devs" aria-label="${esc(t('Grup adı'))}"><select data-group-role aria-label="${esc(t('Rol'))}">${teamRoleOptions(mapping.role)}</select><button type="button" class="icon-button" data-team-group-remove aria-label="${esc(t('Eşlemeyi kaldır'))}" title="${esc(t('Eşlemeyi kaldır'))}">×</button></li>`;
}
/** A member row; one added by hand has a role select and can be removed, the others show where their role comes from. */
function teamMemberRow(session,user,member){
  const t=globalThis.AIWSI18n.text,manual=member.sources.find(source=>source.kind==='manual');
  const detail=[user?.email||user?.login,...member.sources.filter(source=>source.kind!=='manual').map(source=>membershipSourceText(session,source))].filter(Boolean).join(' · ');
  const controls=manual?`<select data-member-role aria-label="${esc(globalThis.AIWSI18n.format('{name} rolü',{name:user?.name||''}))}">${teamRoleOptions(manual.role)}</select><button type="button" class="icon-button" data-team-member-remove aria-label="${esc(t('Elle eklenen üyeliği kaldır'))}" title="${esc(t('Elle eklenen üyeliği kaldır'))}">×</button>`:teamAdminChip(teamRoleLabel(member.role));
  return `<li class="team-admin-row" data-member-row="${esc(member.userId)}"${manual?' data-manual':''}>${teamAdminPerson(user,detail)}${controls}</li>`;
}
function teamMemberPickOptions(form){
  const {users}=teamAdminData,added=new Set([...form.querySelectorAll('[data-member-row][data-manual]')].map(row=>row.dataset.memberRow));
  const left=users.filter(user=>!added.has(user.id));
  return left.length?left.map(user=>`<option value="${esc(user.id)}">${esc(user.email?`${user.name} · ${user.email}`:user.name)}</option>`).join(''):`<option value="">${esc(globalThis.AIWSI18n.text('Eklenecek kimse yok'))}</option>`;
}
/** The team editor; `team` is a team of the administration dialog, or null for a new team. Saving returns to the dialog. */
function showTeamEditor(team){
  const {session,users}=teamAdminData,me=session.user,t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,people=new Map(users.map(user=>[user.id,user]));
  // People who are members only through the role for everyone are summed up by that role, not listed one by one.
  const members=(team?.members||[]).filter(member=>member.sources.some(source=>source.kind!=='everyone'));
  const removable=team&&!team.isDefault&&me.admin;
  const extra=`<button type="button" class="button ghost" data-team-back><span aria-hidden="true">←</span> ${esc(t('Geri'))}</button>${removable?`<button type="button" class="button ghost danger" data-team-delete="${esc(team.id)}">${esc(t('Ekibi sil'))}</button>`:''}`;
  const body=`<form class="team-editor" data-team-editor>
    <div class="form-grid">${field(esc(t('Ad')),'name',team?.name||'','text','required maxlength="80" autocomplete="off"')}<div class="form-field"><label for="field-everyone">${esc(t('Herkesin rolü'))}</label><select id="field-everyone" name="everyone">${teamRoleOptions(team?team.everyone||'':'',t('Yok · yalnız üyeler ve gruplar'))}</select><small>${esc(t('Oturum açan herkes bu ekipte en az bu role sahip olur.'))}</small></div><div class="form-field"><label for="field-teamMaxConcurrent">${esc(t('Ekipte eş zamanlı agent sınırı'))}</label><input id="field-teamMaxConcurrent" name="maxConcurrent" type="number" ${concurrencyLimitAttrs()} value="${team?.maxConcurrent??''}" placeholder="${esc(t('Sınırsız'))}"${me.admin?'':' disabled'}><small>${esc(me.admin?t('Ekibin projeleri aynı anda en fazla bu kadar agent çalıştırır; proje ve genel sınır da geçerlidir. Sınıra ulaşan ekibin görevleri beklerken diğer ekiplerinkiler başlar.'):t('Ekip sınırını yalnız sistem yöneticisi değiştirebilir.'))}</small></div></div>
    ${field(esc(t('Açıklama')),'description',team?.description||'','text','maxlength="500" autocomplete="off"')}
    <section class="team-editor-section"><div class="team-admin-toolbar"><h3>${esc(t('Grup eşlemeleri'))}</h3><button type="button" class="button small" data-team-group-add><span aria-hidden="true">+</span> ${esc(t('Eşleme ekle'))}</button></div><p class="form-hint">${esc(t('Oturum açma yöntemi bu grubu bildiren herkes, her oturum açışta bu rolü alır: kimlik sağlayıcı grup talepleri ya da kod barındırma organizasyonları ve ekipleri (acme, acme/devs).'))}</p><ul class="team-admin-list" data-team-groups>${(team?.groups||[]).map(mapping=>teamGroupRow(session,mapping)).join('')}</ul></section>
    <section class="team-editor-section"><div class="team-admin-toolbar"><h3>${esc(t('Üyeler'))}</h3><div class="team-editor-add"><select data-team-member-pick aria-label="${esc(t('Eklenecek kişi'))}"></select><select data-team-member-pick-role aria-label="${esc(t('Rol'))}">${teamRoleOptions('member')}</select><button type="button" class="button small" data-team-member-add>${esc(t('Ekle'))}</button></div></div><p class="form-hint">${esc(t('Elle eklenen üyeler grup eşlemelerinden bağımsız kalır. Bir kişinin rolü, kaynaklarının en yükseğidir.'))}</p><ul class="team-admin-list" data-team-members>${members.map(member=>teamMemberRow(session,people.get(member.userId),member)).join('')}</ul></section>
    ${formFooter(esc(team?t('Kaydet'):t('Ekibi oluştur')),extra)}</form>`;
  showModal(team?f('Ekip: {team}',{team:team.name}):t('Yeni ekip'),body,async(data,form)=>{
    const groups=[...form.querySelectorAll('[data-group-row]')].map(row=>({method:$('[data-group-method]',row).value,group:$('[data-group-name]',row).value.trim(),role:$('[data-group-role]',row).value})).filter(mapping=>mapping.group);
    const manual=[...form.querySelectorAll('[data-member-row][data-manual]')].map(row=>({userId:row.dataset.memberRow,role:$('[data-member-role]',row).value}));
    const input={name:String(data.get('name')).trim(),description:String(data.get('description')||'').trim(),everyone:data.get('everyone')||null,groups,members:manual,...(me.admin?{maxConcurrent:data.get('maxConcurrent')?Number(data.get('maxConcurrent')):null}:{})};
    if(team)await api(`/teams/${encodeURIComponent(team.id)}`,'PATCH',input);else await api('/teams','POST',input);
    toast(team?t('Ekip kaydedildi'):t('Ekip oluşturuldu'));
    await showTeamAdmin('teams');
  },{size:'wide'});
  const form=$('#modal [data-team-editor]');setHtml($('[data-team-member-pick]',form),teamMemberPickOptions(form));
}

async function teamAdminAction(target){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,form=target.closest('[data-team-editor]');
  if(target.matches('[data-team-new]')){showTeamEditor(null);return;}
  if(target.matches('[data-team-edit]')){showTeamEditor(teamAdminData.teams.find(team=>team.id===target.dataset.teamEdit));return;}
  if(target.matches('[data-team-back]')){await showTeamAdmin('teams');return;}
  if(target.matches('[data-team-group-add]')){const list=$('[data-team-groups]',form);list.insertAdjacentHTML('beforeend',teamGroupRow(teamAdminData.session));$('[data-group-row]:last-child [data-group-name]',list).focus();return;}
  if(target.matches('[data-team-group-remove]')){target.closest('[data-group-row]').remove();return;}
  if(target.matches('[data-team-member-add]')){
    const pick=$('[data-team-member-pick]',form),user=teamAdminData.users.find(item=>item.id===pick.value);if(!user)return;
    const row=teamMemberRow(teamAdminData.session,user,{userId:user.id,role:$('[data-team-member-pick-role]',form).value,sources:[{kind:'manual',role:$('[data-team-member-pick-role]',form).value}]});
    const list=$('[data-team-members]',form),existing=[...list.children].find(item=>item.dataset.memberRow===user.id);
    if(existing)existing.outerHTML=row;else list.insertAdjacentHTML('beforeend',row);
    setHtml(pick,teamMemberPickOptions(form));return;
  }
  if(target.matches('[data-team-member-remove]')){target.closest('[data-member-row]').remove();setHtml($('[data-team-member-pick]',form),teamMemberPickOptions(form));return;}
  if(target.matches('[data-team-delete]')){
    const team=teamAdminData.teams.find(item=>item.id===target.dataset.teamDelete);
    if(!await confirmModal(t('Ekip silinsin mi?'),f('"{team}" ekibi silinsin mi? Üyelikleri ve grup eşlemeleri de silinir.',{team:team.name}),{confirmLabel:t('Ekibi sil'),danger:true}))return;
    try{await api(`/teams/${encodeURIComponent(team.id)}`,'DELETE');}catch(cause){error(cause.message);return;}
    toast(t('Ekip silindi'));await showTeamAdmin('teams');return;
  }
  if(target.matches('[data-user-remove]')){
    const user=teamAdminData.users.find(item=>item.id===target.dataset.userRemove);
    if(!await confirmModal(t('Kullanıcı kaldırılsın mı?'),f('{name} kaldırılsın mı? Oturumları kapanır ve elle eklendiği ekiplerden çıkar. AIWS_AUTH_ALLOWED izin verdikçe yeniden oturum açabilir.',{name:user.name}),{confirmLabel:t('Kaldır'),danger:true}))return;
    try{await api(`/users/${encodeURIComponent(user.id)}`,'DELETE');}catch(cause){error(cause.message);return;}
    toast(t('Kullanıcı kaldırıldı'));await showTeamAdmin('users');
  }
}
async function teamAdminChange(target){
  const t=globalThis.AIWSI18n.text;
  if(target.matches('[data-user-admin]')){
    target.disabled=true;
    try{await api(`/users/${encodeURIComponent(target.dataset.userAdmin)}`,'PATCH',{admin:target.checked});toast(t('Sistem yöneticileri güncellendi'));await showTeamAdmin('users');}
    catch(cause){target.checked=!target.checked;target.disabled=false;error(cause.message);}
    return;
  }
  if(target.matches('[data-project-team]')){
    const previous=teamAdminData.teams.find(team=>team.projectIds.includes(target.dataset.projectTeam))?.id||'default';
    target.disabled=true;
    try{await api(`/teams/${encodeURIComponent(target.value)}/projects/${encodeURIComponent(target.dataset.projectTeam)}`,'PUT',{});toast(t('Projenin ekibi değişti'));await showTeamAdmin('projects');}
    catch(cause){target.value=previous;target.disabled=false;error(cause.message);}
  }
}
document.addEventListener('click',event=>{const target=event.target.closest?.('#modal [data-team-new],#modal [data-team-edit],#modal [data-team-back],#modal [data-team-group-add],#modal [data-team-group-remove],#modal [data-team-member-add],#modal [data-team-member-remove],#modal [data-team-delete],#modal [data-user-remove]');if(target)void teamAdminAction(target);});
document.addEventListener('change',event=>{if(event.target.matches?.('#modal [data-user-admin],#modal [data-project-team]'))void teamAdminChange(event.target);});
$('#open-team-admin').addEventListener('click',()=>{closeAccountMenu();void showTeamAdmin();});
