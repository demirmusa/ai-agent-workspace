'use strict';
// Creating a project from the welcome screen, onboarding many repositories and deleting the open project.
/** The note that deleting a connected project keeps its records on the code host. */
const projectDeleteNote=item=>item?.connection?globalThis.AIWSI18n.format('{host} kayıtları korunur.',{host:esc(state.codeHosts?.find(host=>host.id===item.connection.host)?.name||item.connection.host)}):'';
function confirmDeleteProject(){
  const current=project();if(!current)return;
  showModal(globalThis.AIWSI18n.text('Proje silinsin mi?'),globalThis.AIWSI18n.template`<form><p class="form-hint">${esc(current.name)} projesi ve yerel görev kayıtları silinir. Devam eden çalışmaları önce durdur. ${projectDeleteNote(current)}</p>${formFooter(globalThis.AIWSI18n.text('Projeyi sil'))}</form>`,()=>api(`/projects/${encodeURIComponent(current.id)}`,'DELETE'));
}
document.addEventListener('click',event=>{
  const button=event.target.closest('button'),action=button?.dataset.action;
  if(action==='create-project')projectModal();
  else if(action==='onboard-repositories')openRepositoryOnboarding(button.dataset.host);
  else if(action==='delete-project')confirmDeleteProject();
});
