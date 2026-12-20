'use strict';
// A project's code host sync status, the manual sync action and the work item download (which needs no board).
// Sync journal events carry the code host's id as their prefix, such as <host>.sync and <host>.error.
// Which controller owns the connected repository comes from `state.projectClaims` (service/code-host-claims.ts).
// The newest sync event of each project: read once from the project's journal, then taken from the live entries.
const projectSyncEvents=new Map();
function latestSyncEvent(current){
  const host=current.connection?.host,types=[`${host}.sync`,`${host}.error`],key=`${current.id}|${host}`;
  let entry=projectSyncEvents.get(key);
  if(!entry){
    projectSyncEvents.set(key,entry={event:null});
    void api(`/projects/${encodeURIComponent(current.id)}/events?${new URLSearchParams({type:types.join(','),limit:'1'})}`).then(page=>{const event=page.items?.[0];if(event&&(!entry.event||event.createdAt>entry.event.createdAt)){entry.event=event;scheduleRender();}},()=>{/* Shown as never synced until the page reloads. */});
  }
  const live=derived('sync-events',journalVersion,()=>(state.events||[]).filter(event=>/\.(?:sync|error)$/.test(event.type)&&event.data?.projectId)).findLast(event=>event.data.projectId===current.id&&types.includes(event.type));
  if(live&&(!entry.event||live.createdAt>=entry.event.createdAt))entry.event=live;
  return entry.event;
}
function syncStatus(current){const host=current.connection?.host,latestSync=latestSyncEvent(current);return {text:latestSync?(latestSync.type===`${host}.error`?globalThis.AIWSI18n.text('Eşitleme hatası'):state.tasks.some(task=>task.projectId===current.id&&task.updatedAt>latestSync.createdAt)?globalThis.AIWSI18n.text('Değişiklikler eşitlemeyi bekliyor'):globalThis.AIWSI18n.template`Son eşitleme ${relative(latestSync.createdAt)}`):globalThis.AIWSI18n.text('İlk eşitleme bekleniyor'),title:latestSync?.message||globalThis.AIWSI18n.text('Otomatik eşitleme çalışma ayarlarından yönetilir.'),error:latestSync?.type===`${host}.error`};}
/** The owner row of a connected project whose host records repository claims: this controller, another one, none yet or an error. */
function claimStatus(current){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,claim=state.projectClaims?.[current.id],controller=state.controllerId||'';
  if(!claim)return {text:t('Henüz kaydedilmedi'),title:t('Depo ilk eşitlemede bu kontrol merkezine kaydedilir.'),error:false,foreign:false};
  if(claim.error&&!claim.owner)return {text:t('Sahiplik kaydedilemedi'),title:claim.error,error:true,foreign:false};
  if(claim.own)return {text:f('Bu kontrol merkezi ({id})',{id:controller}),title:claim.error||'',error:Boolean(claim.error),foreign:false};
  return {text:f('Başka bir kontrol merkezi ({id})',{id:claim.owner}),title:f('Bu kontrol merkezi ({id}) bu depo için iş yapmaz: eşitlemez, görev başlatmaz, yorum yazmaz.',{id:controller}),error:true,foreign:true};
}
/** Takes the connected repository over from the controller that claims it, after the system administrator confirms. */
async function takeOverRepository(button){
  const current=project(),claim=state.projectClaims?.[current?.id];if(!current||!claim?.owner)return;
  const f=globalThis.AIWSI18n.format,names={repository:current.connection.repository,owner:claim.owner};
  if(!await confirmModal(globalThis.AIWSI18n.text('Depo devralınsın mı?'),f('{repository} deposu {owner} kontrol merkezinden alınır. O kontrol merkezi bir sonraki eşitlemesinde bu depoyu bırakır; orada çalışmakta olan işler kendiliğinden durmaz.',names),{confirmLabel:globalThis.AIWSI18n.text('Depoyu devral'),danger:true}))return;
  button.disabled=true;await mutate(`/projects/${encodeURIComponent(current.id)}/claim`,'POST',{takeOver:true},f('{repository} devralındı',names));button.disabled=false;
}
async function syncProject(button){const label=button.textContent,host=codeHostName(project());button.disabled=true;button.textContent=globalThis.AIWSI18n.text('Eşitleniyor…');await mutate(`/projects/${projectId}/sync`,'POST',{},globalThis.AIWSI18n.format('{host} eşitlemesi tamamlandı',{host}));button.disabled=false;button.textContent=label;}
async function downloadProjectWorkItems(button){const label=button.textContent,noun=workItemNoun(project());button.disabled=true;button.textContent=globalThis.AIWSI18n.text('İndiriliyor…');const result=await mutate(`/projects/${projectId}/work-items/download`,'POST',{});if(result)toast(result.imported?globalThis.AIWSI18n.format('{count} {noun} kaydı görev olarak indirildi',{count:result.imported,noun}):globalThis.AIWSI18n.format('İndirilecek yeni {noun} yok',{noun}));button.disabled=false;button.textContent=label;}
