'use strict';
// Workspaces, like virtual desktops: the sidebar and the All projects screen show the projects of the open workspace only
// (control-server/service/workspaces.ts owns them; a project without workspaceId is in the default one). Which workspace is open is
// this window's choice: it is kept for the window across reloads (sessionStorage), and a new window or a restart opens the one
// chosen last on this device (localStorage). A project opened from elsewhere (a notification, a link, a new window) brings its
// workspace along, and each workspace remembers the project it showed last. Ctrl+Alt+←/→ steps through the workspaces like
// Ctrl+Win+←/→ steps through desktops on Windows.
const workspaceKey='aiws.workspace',workspaceProjectsKey='aiws.workspace-projects';
const readWorkspaceStorage=(kind,key,fallback)=>{try{return JSON.parse(globalThis[`${kind}Storage`].getItem(key)??'null')??fallback;}catch{return fallback;}};
const writeWorkspaceStorage=(kind,key,value)=>{try{globalThis[`${kind}Storage`].setItem(key,JSON.stringify(value));}catch{/* Storage may be disabled; the choice then lasts for this page. */}};
const windowWorkspaceId=readWorkspaceStorage('session',workspaceKey,'');
let openWorkspaceId=windowWorkspaceId||readWorkspaceStorage('local',workspaceKey,''),workspaceShownProjectId,workspaceRestored=false;
const workspaceLastProjects=readWorkspaceStorage('local',workspaceProjectsKey,{});
/** The workspaces, the default one first. */
function workspaceList(){return state.workspaces||[];}
function defaultWorkspace(){const list=workspaceList();return list.find(item=>item.default)||list[0]||null;}
/** The name a workspace shows: the default one is named in the interface's language until someone renames it. */
function workspaceName(item){return item===allWorkspaces?globalThis.AIWSI18n.text('Tümü'):item?.default&&item.name==='Default'?globalThis.AIWSI18n.text('Varsayılan'):item?.name||'';}
/** The workspace a project is listed in; a project that names none, or one that is gone, is in the default workspace. */
function workspaceOf(item){return workspaceList().find(entry=>entry.id===item?.workspaceId)||defaultWorkspace();}
// All is a view only. It never appears in the list of destinations for project moves.
const allWorkspaces={id:'*'};
const workspaceChoices=()=>[allWorkspaces,...workspaceList()];
const workspaceIncludes=(workspace,item)=>workspace===allWorkspaces||workspaceOf(item)?.id===workspace?.id;
function currentWorkspace(){return workspaceChoices().find(item=>item.id===openWorkspaceId)||defaultWorkspace();}
/** The projects of a workspace in the sidebar's order; every project while the service has no workspaces. */
function workspaceProjects(workspace=currentWorkspace()){return workspace?state.projects.filter(item=>workspaceIncludes(workspace,item)):state.projects;}
/** Workspace-wide statistics and sessions also include the general workspace. */
function workspaceProjectIds(projects=workspaceProjects()){
  const ids=projects.map(item=>item.id);if(state.generalWorkspace)ids.push(state.generalWorkspace.id);
  return ids;
}
/**
 * A test of project ids for the views that span projects (All projects): true for the open workspace's projects, the general
 * workspace (it is in every workspace) and an id that names no project (a provider session outside every project).
 */
function openWorkspaceFilter(){
  const current=currentWorkspace();if(!current||current===allWorkspaces)return ()=>true;
  const hidden=new Set(state.projects.filter(item=>workspaceOf(item)?.id!==current.id).map(item=>item.id));
  return id=>!hidden.has(id);
}
function rememberWorkspace(id){openWorkspaceId=id;writeWorkspaceStorage('session',workspaceKey,id);writeWorkspaceStorage('local',workspaceKey,id);}
/** The project a workspace opens with: the one it showed last, else its first listed project. */
function workspaceStartProject(workspace){
  const projects=workspaceProjects(workspace),last=projects.find(item=>item.id===workspaceLastProjects[workspace.id]);
  return last||projects.find(item=>!isProjectArchived(item.id))||projects[0]||null;
}
/** Opens `next` in place of the current project without leaving the current screen; null leaves no project open (the welcome screen). */
function showWorkspaceProject(next){
  resetBoardFilters();projectId=next?.id||null;workspaceShownProjectId=projectId;selectedTaskId=null;selectedHistory=null;
  try{if(projectId)localStorage.setItem('aiws.project',projectId);}catch{/* Storage may be disabled. */}
}
/**
 * Called first by every render. On the first state the remembered workspace wins over the project the device opened last (another
 * window may have opened it); only a new window whose address names a project (the desktop app's project windows) opens that
 * project's workspace. Afterwards a newly opened project brings its workspace along, and the open workspace remembers its project.
 */
function syncWorkspaceWithProject(){
  if(!workspaceList().length)return;
  let current=project();
  if(!workspaceRestored){
    workspaceRestored=true;
    if(!(windowWorkspaceId===''&&new URLSearchParams(location.search).get('project'))&&current&&!current.general&&!isProjectPinned(current.id)&&!workspaceIncludes(currentWorkspace(),current)){showWorkspaceProject(workspaceStartProject(currentWorkspace()));current=project();}
    workspaceShownProjectId=projectId;
  }
  if(!current||current.general)return;
  if(projectId!==workspaceShownProjectId){workspaceShownProjectId=projectId;const owner=workspaceOf(current);if(!isProjectPinned(current.id)&&owner&&!workspaceIncludes(currentWorkspace(),current))rememberWorkspace(owner.id);}
  const workspace=currentWorkspace();
  if(workspace&&workspaceIncludes(workspace,current)&&workspaceLastProjects[workspace.id]!==current.id){workspaceLastProjects[workspace.id]=current.id;writeWorkspaceStorage('local',workspaceProjectsKey,workspaceLastProjects);}
}
/** Opens a workspace. The open project stays when it is listed there (the general workspace is in every one); otherwise the workspace's own project opens. */
function switchWorkspace(id,{announce=false}={}){
  const target=workspaceChoices().find(item=>item.id===id);if(!target)return;
  rememberWorkspace(target.id);
  const current=project();if(!current||!current.general&&!workspaceIncludes(target,current))showWorkspaceProject(workspaceStartProject(target));
  render();
  if(announce)toast(globalThis.AIWSI18n.format('Çalışma alanı: {name}',{name:workspaceName(target)}));
}
/** The next or previous workspace, wrapping around. */
function stepWorkspace(delta){const list=workspaceChoices();if(list.length<2)return;const at=list.indexOf(currentWorkspace());switchWorkspace(list[(at+delta+list.length)%list.length].id,{announce:true});}
/** The sidebar header: the open workspace's name, which opens the workspace menu. */
function renderWorkspaceSwitcher(){
  const button=$('#workspace-switcher'),workspace=currentWorkspace();if(!button)return;
  const t=globalThis.AIWSI18n,name=workspaceName(workspace)||t.text('Çalışma alanı'),key=`${name}\n${workspaceList().length}`;
  if(button.dataset.rendered===key)return;button.dataset.rendered=key;
  button.innerHTML=`<span class="workspace-switcher-name">${esc(name)}</span><span class="workspace-switcher-chevron" aria-hidden="true">${window.AIWSUI.icon('chevron')}</span>`;
  button.setAttribute('aria-label',t.format('Çalışma alanı: {name}',{name}));button.title=`${t.text('Çalışma alanı değiştir')} · Ctrl+Alt+←/→`;
}
function workspaceMenu(){
  const button=$('#workspace-switcher'),box=button.getBoundingClientRect(),current=currentWorkspace(),t=globalThis.AIWSI18n.text;
  const items=workspaceChoices().map(item=>({label:workspaceName(item),checked:item.id===current?.id,hint:String(workspaceProjects(item).length),run:()=>switchWorkspace(item.id)}));
  if(canAdministerService())items.push('-',{label:`${t('Yeni çalışma alanı')}…`,run:()=>workspaceDialog()},
    ...(current&&current!==allWorkspaces?[{label:`${t('Yeniden adlandır')}…`,run:()=>workspaceDialog(current)}]:[]),
    ...(current&&current!==allWorkspaces&&!current.default?[{label:`${t('Çalışma alanını sil')}…`,run:()=>confirmDeleteWorkspace(current)}]:[]));
  window.AIWSFiles.showMenu(box.left,box.bottom+4,items,button);
}
/** Creates a workspace, or renames `item`. A new workspace opens at once, or with `moveProjectId` receives that project instead. */
function workspaceDialog(item,{moveProjectId}={}){
  const t=globalThis.AIWSI18n.text;
  showModal(item?t('Çalışma alanını yeniden adlandır'):t('Yeni çalışma alanı'),`<form>${field(esc(t('Çalışma alanı adı')),'name',item?workspaceName(item):'','text',`required maxlength="60" autofocus placeholder="${esc(t('Örn. İş, Kişisel'))}"`,'field-workspace-name')}${item?'':`<p class="form-hint">${esc(t('Her çalışma alanı kendi projelerini listeler; projeleri sağ tıklayıp başka bir çalışma alanına taşıyabilirsin.'))}</p>`}${formFooter(esc(item?t('Kaydet'):t('Çalışma alanı oluştur')))}</form>`,async data=>{
    const name=String(data.get('name')).trim();
    if(item){const saved=await api(`/workspaces/${encodeURIComponent(item.id)}`,'PATCH',{name});state.workspaces=workspaceList().map(entry=>entry.id===saved.id?saved:entry);render();return;}
    const created=await api('/workspaces','POST',{name});state.workspaces=[...workspaceList().filter(entry=>entry.id!==created.id),created];
    if(moveProjectId)await moveProjectToWorkspace(moveProjectId,created.id);else switchWorkspace(created.id);
  });
}
function confirmDeleteWorkspace(item){
  const t=globalThis.AIWSI18n.text,fallback=defaultWorkspace();
  void confirmModal(t('Çalışma alanı silinsin mi?'),globalThis.AIWSI18n.format('{name} silinir ve projeleri {fallback} çalışma alanına taşınır. Projeler ve görevleri silinmez.',{name:workspaceName(item),fallback:workspaceName(fallback)}),{confirmLabel:t('Çalışma alanını sil'),danger:true}).then(async yes=>{
    if(!yes)return;
    try{await api(`/workspaces/${encodeURIComponent(item.id)}`,'DELETE');}catch(cause){toast(cause.message||String(cause));return;}
    // The default workspace takes the projects over at once; the next state confirms it.
    state.projects=state.projects.map(entry=>{if(entry.workspaceId!==item.id)return entry;const{workspaceId:_moved,...rest}=entry;return rest;});
    state.workspaces=workspaceList().filter(entry=>entry.id!==item.id);
    if(openWorkspaceId===item.id&&fallback)switchWorkspace(fallback.id);else render();
  });
}
/** Moves a project to another workspace. Like a window sent to another desktop it leaves this list, and when it was open the
 * workspace's next project opens in its place. */
async function moveProjectToWorkspace(id,workspaceId){
  const target=workspaceList().find(item=>item.id===workspaceId),previous=workspaceOf(state.projects.find(item=>item.id===id));
  const moved=await api(`/workspaces/${encodeURIComponent(workspaceId)}/projects`,'POST',{projectIds:[id]});
  const byId=new Map(moved.map(item=>[item.id,item]));state.projects=state.projects.map(item=>byId.get(item.id)||item);
  if(projectId===id&&!isProjectPinned(id)&&!workspaceIncludes(currentWorkspace(),project()))showWorkspaceProject(workspaceStartProject(currentWorkspace()));
  render();
  toast(globalThis.AIWSI18n.format('{project}, {workspace} çalışma alanına taşındı',{project:byId.get(id)?.name||'',workspace:workspaceName(target)}),previous&&undoAction(()=>api(`/workspaces/${encodeURIComponent(previous.id)}/projects`,'POST',{projectIds:[id]})));
}
/** The project context menu's workspace choice, opened where that menu was. */
function projectWorkspaceMenu(id,x,y,restore){
  const t=globalThis.AIWSI18n.text,current=workspaceOf(state.projects.find(item=>item.id===id));
  const move=workspaceId=>moveProjectToWorkspace(id,workspaceId).catch(cause=>toast(cause.message||String(cause)));
  window.AIWSFiles.showMenu(x,y,[...workspaceList().map(item=>({label:workspaceName(item),checked:item.id===current?.id,disabled:item.id===current?.id,run:()=>move(item.id)})),'-',{label:`${t('Yeni çalışma alanı')}…`,run:()=>workspaceDialog(null,{moveProjectId:id})}],restore);
}
$('#workspace-switcher').addEventListener('click',workspaceMenu);
