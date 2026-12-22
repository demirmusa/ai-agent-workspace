'use strict';
// The sidebar's pinned projects: an ordered list shown at the top across every workspace, remembered only by this browser.
// Pinning changes where a project appears in the sidebar and keeps it reachable from every workspace without changing the project.
const projectPinsKey='aiws.project-pins';
function readPinnedProjects(){
  try{
    const saved=JSON.parse(localStorage.getItem(projectPinsKey)||'[]');
    return Array.isArray(saved)?[...new Set(saved.filter(id=>typeof id==='string'&&id))]:[];
  }catch{return [];}
}
let pinnedProjectOrder=readPinnedProjects();
function savePinnedProjects(){
  const known=new Set(state.projects.map(item=>item.id));
  if(known.size)pinnedProjectOrder=pinnedProjectOrder.filter(id=>known.has(id));
  try{localStorage.setItem(projectPinsKey,JSON.stringify(pinnedProjectOrder));}catch{/* Storage may be disabled; the pins then last for this page. */}
}
function isProjectPinned(id){return pinnedProjectOrder.includes(id);}
/** Pinned projects from every workspace, in the user's pinned order. */
function pinnedProjects(){
  const byId=new Map(state.projects.map(item=>[item.id,item]));
  return pinnedProjectOrder.map(id=>byId.get(id)).filter(Boolean);
}
/** Pins or unpins a project; pinning removes it from the archive and optionally inserts it at `index`. */
function setProjectPinned(id,pinned,index=null){
  const list=pinnedProjectOrder.filter(entry=>entry!==id);
  if(pinned){
    if(isProjectArchived(id))setProjectArchived(id,false);
    if(index===null||index<0||index>=list.length)list.push(id);else list.splice(index,0,id);
  }
  pinnedProjectOrder=list;
  savePinnedProjects();
}
/** Moves a pinned project up (`delta < 0`) or down (`delta > 0`) among the visible pinned projects. */
function movePinnedProject(id,delta){
  const visible=pinnedProjects().map(item=>item.id),at=visible.indexOf(id),next=at+delta;
  if(at<0||next<0||next>=visible.length)return false;
  visible.splice(at,1);visible.splice(next,0,id);
  pinnedProjectOrder=visible;
  savePinnedProjects();
  return true;
}
/** Places `id` before or after `targetId` in the pinned list, pinning `id` if it was not pinned yet. */
function reorderPinnedProject(id,targetId,place){
  if(id===targetId)return false;
  const visible=pinnedProjects().map(item=>item.id).filter(entry=>entry!==id),at=visible.indexOf(targetId);
  if(at<0)return false;
  if(isProjectArchived(id))setProjectArchived(id,false);
  visible.splice(at+(place==='after'?1:0),0,id);
  pinnedProjectOrder=visible;
  savePinnedProjects();
  return true;
}
function projectPinnedHtml(items){
  if(!items.length)return '';
  return `<div class="project-pinned" id="project-pinned-list" role="group" aria-label="${esc(globalThis.AIWSI18n.text('Sabitlenmiş projeler'))}">${items.join('')}</div>`;
}
document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-pin-move]');if(!button||button.disabled)return;
  const id=button.dataset.pinMove,dir=button.dataset.pinDir;
  if(!movePinnedProject(id,dir==='up'?-1:1))return;
  renderSidebar();
  const next=$(`[data-pin-move="${CSS.escape(id)}"][data-pin-dir="${dir}"]`),fallback=$(`[data-pin-move="${CSS.escape(id)}"]`)||$(`#project-pinned-list [data-project="${CSS.escape(id)}"]`);
  (next&&!next.disabled?next:fallback)?.focus();
});
window.addEventListener('storage',event=>{
  if(event.key!==projectPinsKey)return;
  pinnedProjectOrder=readPinnedProjects();
  renderSidebar();
});
