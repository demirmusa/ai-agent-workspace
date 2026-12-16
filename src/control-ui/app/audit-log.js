'use strict';
// The audit log of the control service (audit-log.ts on the server): who signed in, changed tokens, roles, projects and
// settings, started and stopped tasks, answered agents, merged, and changed plugins, with when and from where. For
// system administrators: opened from the account menu and from the general settings, where its retention is set.
// Filters, pages of 100 and JSON or CSV export; the list itself is the account administration list (team-admin.css).
const auditCategories=['auth','token','role','project','settings','credential','task','answer','merge','plugin','catalog','system'];
const auditSources=['ui','cli','api','agent','code-host','schedule','service'];
function auditCategoryLabel(category){const t=globalThis.AIWSI18n.text;return {auth:t('Oturum açma'),token:t('API anahtarları'),role:t('Roller ve ekipler'),project:t('Projeler'),settings:t('Ayarlar'),credential:t('Kimlik bilgileri'),task:t('Görevler'),answer:t('Yanıtlar'),merge:t('Birleştirme ve Git'),plugin:t('Eklentiler'),catalog:t('Agentlar, skill’ler ve zamanlamalar'),system:t('Sistem')}[category]||category;}
function auditSourceLabel(source){const t=globalThis.AIWSI18n.text;return {ui:t('Uygulama'),cli:'CLI',api:'API',agent:t('Agent'),'code-host':t('Kod barındırma servisi'),schedule:t('Zamanlama'),service:t('Servis')}[source]||source;}
let auditView={filter:{},items:[],nextCursor:null,sequence:0},auditSearchTimer=0;
const auditQuery=(extra={})=>{const params=new URLSearchParams(Object.entries({...auditView.filter,...extra}).filter(([,value])=>value));return params.size?`?${params}`:'';};

/** One record: its message, then when, who and in which project; its category and source as chips. */
function auditRow(record){
  const project=record.projectId?state.projects.find(item=>item.id===record.projectId)?.name||record.projectId:'';
  const detail=[dateTime(record.at,{dateStyle:'medium',timeStyle:'medium'}),record.actor?.name,project].filter(Boolean).join(' · ');
  return `<li class="team-admin-row"><div class="team-admin-main"><span class="audit-log-message">${esc(record.message)}</span><small title="${esc(record.type)}">${esc(detail)}</small></div><div class="team-admin-chips">${teamAdminChip(auditCategoryLabel(record.category))}${teamAdminChip(auditSourceLabel(record.source))}</div></li>`;
}
function renderAuditList(){
  const box=$('#modal [data-audit-list]');if(!box)return;
  const t=globalThis.AIWSI18n.text;
  box.innerHTML=`${teamAdminList(auditView.items.map(auditRow),t('Bu filtrelere uyan kayıt yok'))}${auditView.nextCursor?`<div class="audit-log-more"><button type="button" class="button small" data-audit-more>${esc(t('Daha fazla'))}</button></div>`:''}`;
}
/** Loads the first page for the current filters, or with `more` the next page; an answer to an older filter is dropped. */
async function loadAudit(more=false){
  const sequence=++auditView.sequence;let page;
  try{page=await api(`/audit${auditQuery({limit:'100',...(more?{cursor:auditView.nextCursor}:{})})}`);}catch(cause){if(sequence===auditView.sequence)error(cause.message);return;}
  if(sequence!==auditView.sequence)return;
  auditView.items=more?[...auditView.items,...page.items]:page.items;auditView.nextCursor=page.nextCursor||null;renderAuditList();
}

async function showAuditLog(){
  auditView={filter:{},items:[],nextCursor:null,sequence:auditView.sequence};
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,days=state.settings?.auditRetentionDays;
  const option=(value,label)=>`<option value="${esc(value)}">${esc(label)}</option>`;
  const select=(name,label,values,text)=>`<div class="form-field"><label for="audit-${name}">${esc(label)}</label><select id="audit-${name}" name="${name}" data-audit-filter>${option('',t('Tümü'))}${values.map(value=>option(value,text(value))).join('')}</select></div>`;
  const date=(name,label)=>`<div class="form-field"><label for="audit-${name}">${esc(label)}</label><input type="date" id="audit-${name}" name="${name}" data-audit-filter></div>`;
  const filters=`<div class="audit-log-filters">${select('category',t('Kategori'),auditCategories,auditCategoryLabel)}${select('source',t('Kaynak'),auditSources,auditSourceLabel)}${date('since',t('Başlangıç'))}${date('until',t('Bitiş'))}<div class="form-field audit-log-search"><label for="audit-q">${esc(t('Ara'))}</label><input type="search" id="audit-q" name="q" maxlength="200" autocomplete="off" spellcheck="false" data-audit-filter></div></div>`;
  const actions=`<span class="audit-log-actions"><button type="button" class="button small" data-audit-export="csv">${esc(t('CSV indir'))}</button><button type="button" class="button small" data-audit-export="json">${esc(t('JSON indir'))}</button></span>`;
  const retention=days?f('Kayıtlar {days} gün saklanır.',{days}):t('Kayıtlar süresiz saklanır.');
  showModal(t('Denetim kaydı'),`<div class="audit-log">${filters}${teamAdminToolbar(retention,actions)}<div data-audit-list aria-live="polite"></div></div>`,undefined,{size:'wide',description:t('Kim neyi ne zaman ve nereden değiştirdi. Kayıtlar değiştirilemez; saklama süresi Ayarlar › Genel › Denetim kaydı bölümündedir.')});
  await loadAudit();
}

/** The audit subtab of the general settings: the retention, and the log itself. */
function auditSettingsMarkup(values){
  const t=globalThis.AIWSI18n.text;
  return `<div class="settings-card" data-motion-key="settings:general:audit"><div class="form-field"><label for="field-auditRetentionDays">${esc(t('Saklama süresi (gün)'))}</label><input id="field-auditRetentionDays" name="auditRetentionDays" type="number" value="${esc(values.auditRetentionDays)}" min="0" max="3650" required><small>${esc(t('Bundan eski kayıtlar silinir; 0 her kaydı saklar.'))}</small></div><button type="button" class="button small" data-open-audit-log>${esc(t('Denetim kaydını aç'))}</button></div>`;
}

function auditFilterChanged(target){
  auditView.filter[target.name==='q'?'q':target.name]=target.value.trim();
  clearTimeout(auditSearchTimer);
  if(target.name==='q')auditSearchTimer=setTimeout(()=>void loadAudit(),300);else void loadAudit();
}
document.addEventListener('change',event=>{if(event.target.matches?.('#modal [data-audit-filter]:not([type=search])'))auditFilterChanged(event.target);});
document.addEventListener('input',event=>{if(event.target.matches?.('#modal input[type=search][data-audit-filter]'))auditFilterChanged(event.target);});
document.addEventListener('click',event=>{
  const target=event.target.closest?.('#modal [data-audit-more],#modal [data-audit-export],[data-open-audit-log]');if(!target)return;
  if(target.matches('[data-open-audit-log]'))void showAuditLog();
  else if(target.matches('[data-audit-more]'))void loadAudit(true);
  else{const format=target.dataset.auditExport;void apiDownload(`/audit/export${auditQuery({format})}`,`aiws-audit.${format}`).catch(cause=>error(cause.message));}
});
$('#open-audit-log').addEventListener('click',()=>{closeAccountMenu();void showAuditLog();});
