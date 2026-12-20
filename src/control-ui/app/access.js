'use strict';
// What the signed-in person may do. A multi-user service sends `state.access` to people who may not do everything: their
// team role in each project they see (or `all` projects), the lowest role each project action needs, without the actions
// an API token's scopes leave out, and `system` when service administration is allowed (auth/permissions.ts owns all).
// Without it (single-user mode, the control token, system administrators) everything is allowed. The server checks every
// request; this only hides and disables the controls whose requests it would refuse.
const accessRoleOrder=['viewer','member','admin'];
/** Whether the person may do a project action (view, run, answer, merge, terminal, manage) in the project. */
function canDo(action,projectId){
  const access=state.access;if(!access)return true;
  const need=access.actions?.[action],role=access.all?'admin':access.roles?.[projectId];
  return Boolean(need&&role)&&accessRoleOrder.indexOf(role)>=accessRoleOrder.indexOf(need);
}
/** Service-wide changes (settings, plugins, providers, adding and removing projects) are for system administrators. */
function canAdministerService(){return !state.access||state.access.system===true;}

function visibleProjectIds(snapshot){
  const ids=new Set(snapshot.projects.map(project=>project.id));
  if(snapshot.generalWorkspace)ids.add(snapshot.generalWorkspace.id);
  return ids;
}
/** A narrower snapshot cannot inherit pages or a journal cursor from a broader audience. */
function narrowedReadScope(snapshot){
  if(!state.schemaVersion||!snapshot.access||!snapshot.projects)return;
  const visible=visibleProjectIds(snapshot);
  if(!snapshot.schemaVersion||canAdministerService()&&!snapshot.access.system||state.projects.some(item=>!visible.has(item.id))||
    state.generalWorkspace&&!visible.has(state.generalWorkspace.id))return visible;
}
/** Forget data outside the new project set before notifying plugins or rendering the next frame. */
function releaseRestrictedViews(visible){
  if(draggedIds.length)endBoardDrag();
  releaseDashboard();releaseTimeline();
  derivedCache.clear();
  for(const views of [projectEditors,projectFileViews])for(const [key,view] of views)if(!visible.has(view.projectId)){
    view.destroy();views.delete(key);
  }
  for(const [key,entry] of projectSessionCache)if(!visible.has(key)){
    entry.controller?.abort();projectSessionCache.delete(key);historyImports.delete(key);
  }
  for(const [id,workspace] of aiWorkspaces)if(!visible.has(id)){
    workspace.requestId=null;workspace.controller?.abort();workspace.resize?.disconnect();
    clearTimeout(workspace.easeTimer);cancelAnimationFrame(workspace.linkFrame);
    workspace.element?.remove();aiWorkspaces.delete(id);
  }
  if(projectSettingsView&&!visible.has(projectSettingsView.projectId))projectSettingsView=null;
  historyTranscriptCache.clear();
  for(const source of agentSourceCache.values())source.controller.abort();
  agentSourceCache.clear();closeAgentScreen(false);closeChildAgent(false);
  if(!canAdministerService()){
    liveSessions.items=[];liveSessions.managedTitles={};liveSessions.warnings=[];liveSessions.loaded=false;
    workersReport=null;workersError='';workersLoadedAt=0;
  }
  for(const id of runWorkers.keys())if(!runById(id))runWorkers.delete(id);
  for(const id of taskRecordLoads.keys())if(!taskById(id))taskRecordLoads.delete(id);
  for(const pending of [optimisticMoves,pendingTaskEdits])for(const id of pending.keys())if(!taskById(id))pending.delete(id);
  if(selectedHistory&&(selectedHistory.external?!canAdministerService():!visible.has(selectedHistory.projectId)))selectedHistory=null;
  if(selectedTaskId&&!taskById(selectedTaskId))selectedTaskId=null;
  if(!selectedTaskId&&!selectedHistory)clearDetailFrame();
  if(projectId&&!visible.has(projectId)){closeGitPanel();closeAISheet(false);}
  const modal=$('#modal'),picker=$('#field-projectId',modal);
  if(modal.open&&!visible.has(picker?.value||projectId))modal.close();
  else if(picker)for(const option of [...picker.options])if(!visible.has(option.value))option.remove();
}

// The controls each action covers. `hide` removes a control that leads nowhere for the person (`data-access-hidden`, see
// base.css); `disable` keeps it in place with the reason as its tooltip. Controls of a task card or of the open task act in that task's project.
const ACCESS_CONTROLS=[
  {action:'system',how:'hide',selector:'#create-project,[data-action="create-project"],[data-action="onboard-repositories"],[data-action="delete-project"]'},
  {action:'system',how:'disable',selector:'#settings-save'},
  {action:'run',how:'disable',selector:['#create-task','#ai-create-task','[data-overview-new-task]','[data-run-action]','[data-archive-task]','#archive-selected-tasks','[data-move-task]','#move-selected-tasks','#bulk-task-status','#bulk-task-milestone',
    '[data-action="delete-task"]','[data-action="fork-task"]','[data-action="handoff-task"]','#sync-button','[data-action="new-schedule"]','[data-run-schedule]','[data-edit-schedule]',
    '[data-cv-action="deliver-now"]','[data-cv-action="interrupt"]','[data-cv-action="continue"]','.cv-composer textarea','.cv-composer button'].join(',')},
  {action:'answer',how:'disable',selector:'.cv-question textarea,.cv-question button,.input-request-toast button'},
  {action:'merge',how:'disable',selector:['[data-task-merge]','[data-git-merge]','[data-git-merge-all]','[data-git-push]','[data-git-command]','[data-git-delete]','[data-git-delete-branch]','[data-git-delete-worktree]',
    '[data-git-folder-delete]','[data-git-folder-delete-all]','[data-git-commit-form] button'].join(',')},
  {action:'terminal',how:'hide',selector:'#project-tab-terminal,#overview-tab-terminal,#run-control,[data-cv-action="session-terminal"],[data-session-to-terminal]'},
  {action:'manage',how:'hide',selector:'#project-tab-settings'},
];
/** The project a control acts in: its task card's or the open task's, else the page's; null on pages of every project. */
function accessProjectOf(element){
  const taskId=element.closest('[data-task-id]')?.dataset.taskId||(element.closest('#task-panel')?task()?.id:null);
  const owner=taskId&&state.tasks.find(item=>item.id===taskId);
  return owner?owner.projectId:projectId;
}
/** Whether the person may use a control of the given rule; on a page of every project, when the action is allowed in any of them. */
function accessAllows(rule,element){
  if(rule.action==='system')return canAdministerService();
  const project=accessProjectOf(element);
  return project&&(state.projects.some(item=>item.id===project)||state.generalWorkspace?.id===project)?canDo(rule.action,project):state.access?.all?canDo(rule.action,''):Object.keys(state.access?.roles||{}).some(id=>canDo(rule.action,id));
}
/** Hides and disables the controls the person may not use; render() calls it after every draw. */
function applyAccessGate(root=document){
  if(!state.access)return;
  const reason={system:globalThis.AIWSI18n.text('Bunu yalnızca sistem yöneticileri yapabilir'),project:globalThis.AIWSI18n.text('Bu projedeki rolünüz buna izin vermiyor')};
  for(const rule of ACCESS_CONTROLS)for(const element of root.querySelectorAll(rule.selector)){
    if(accessAllows(rule,element)){if(element.dataset.accessDenied)releaseAccessGate(element);continue;}
    if(element.dataset.accessDenied)continue;
    element.dataset.accessDenied=rule.action;
    if(rule.how==='hide'){element.dataset.accessHidden='';continue;}
    // Keep what the control was before, so giving access back does not enable a control the app disabled itself.
    element.dataset.accessWas=JSON.stringify({disabled:Boolean(element.disabled),title:element.getAttribute('title')});
    element.disabled=true;element.setAttribute('aria-disabled','true');element.title=rule.action==='system'?reason.system:reason.project;
  }
}
function releaseAccessGate(element){
  if('accessHidden' in element.dataset)delete element.dataset.accessHidden;
  else{
    const was=JSON.parse(element.dataset.accessWas||'{}');delete element.dataset.accessWas;
    element.disabled=Boolean(was.disabled);element.removeAttribute('aria-disabled');
    if(was.title)element.setAttribute('title',was.title);else element.removeAttribute('title');
  }
  delete element.dataset.accessDenied;
}
// Rendering replaces controls at any time, so the gate runs again after DOM changes, once per frame, and only while access is limited.
let accessObserver=null,accessFrame=null;
/** Called when a state arrives: starts or stops gating the controls. */
function syncAccess(){
  if(!state.access){if(accessObserver){accessObserver.disconnect();accessObserver=null;for(const element of document.querySelectorAll('[data-access-denied]'))releaseAccessGate(element);}return;}
  if(!accessObserver){accessObserver=new MutationObserver(()=>{if(accessFrame===null)accessFrame=requestAnimationFrame(()=>{accessFrame=null;applyAccessGate();});});accessObserver.observe(document.body,{childList:true,subtree:true});}
  applyAccessGate();
}
// A control whose markup was not gated yet (or that is not a button) still does nothing the person may not do.
document.addEventListener('click',event=>{
  if(!state.access)return;
  const element=event.target.closest?.('[data-access-denied]');
  if(element){event.preventDefault();event.stopImmediatePropagation();}
},true);
