'use strict';
// The project Editor tab: files clicked in the files panel open in the content area, in the Monaco editor of files/editor.js.
// One editor per project folder keeps its open files and their unsaved changes while switching tabs and projects; the files
// and editor groups it leaves open come back with the page.
const projectEditors=new Map();
/** A project's folder; a project moved to another folder gets a fresh explorer and editor. */
const projectFolderKey=current=>`${current.id}|${current.repositoryPath}`;
function createProjectEditor(current){const view=window.AIWSFiles.createEditor({projectId:current.id,api,toast,error,confirm:confirmModal,onChange:scheduleRender,onShow:()=>followShownFile(current),onReveal:path=>revealProjectFile(current,path)});projectEditors.set(projectFolderKey(current),view);return view;}
/** The project's editor; one that left files open on the last visit is brought back the first time it is asked for. */
function projectEditor(current=project()){
  if(!current)return undefined;
  const view=projectEditors.get(projectFolderKey(current));
  return view||(window.AIWSFiles.hasSavedEditor(current.id)?createProjectEditor(current):undefined);
}
function renderProjectEditor(){
  const view=projectEditor(),board=$('#board');if(!view)return;
  board.className='board project-editor-board';
  if(view.element.parentElement!==board){board.replaceChildren(view.element);view.show();}
}
/** Opens a project-relative file in the current project's editor and shows the Editor tab. An open dialog keeps the page behind it as it is. */
function openProjectFile(path){
  const current=project();if(!current||$('#modal').open)return;
  void (projectEditor(current)||createProjectEditor(current)).open(path);
  localStorage.setItem(`aiws.project-tab.${current.id}`,'editor');selectedTaskId=null;selectedHistory=null;render();
}
/** The files panel selects the file its project's editor shows; a closed panel does so when it opens (files-panel.js). */
function followShownFile(current){const key=projectFolderKey(current),path=filesPanelOpen()&&projectEditors.get(key)?.shownFile();if(path)void projectFileViews.get(key)?.reveal(path,{fresh:false});}
/** Opens the files panel on the project's file and selects it there. */
function revealProjectFile(current,path){if(!filesPanelOpen())setFilesPanel(true);void projectFileViews.get(projectFolderKey(current))?.reveal(path);}
// Leaving the page would drop unsaved editor changes, so the browser asks first.
window.addEventListener('beforeunload',event=>{if([...projectEditors.values()].some(view=>view.hasUnsaved()))event.preventDefault();});
