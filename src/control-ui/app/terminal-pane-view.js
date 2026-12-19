'use strict';
// How a terminal pane is shown besides its place in the layout: minimized to a chip in the tray of its area, where the
// terminal keeps running and receiving output, or alone in full view over the window's content area (the middle and the dock
// sides). terminal-layout.js keeps that state next to the trees; this file owns the actions, the trays, the full view slot
// (#terminal-zoom), the pane header buttons that offer them, and the pane menu that also lists the dock sides (terminal-dock.js).

/** Minimizes a terminal to its area's tray; the focus moves to its nearest shown neighbour, or to its chip when none is left. */
function minimizeTerminal(entry,runId){
  const next=nearestShownTerminal(entry,runId),focused=Boolean(entry.views.get(runId)?.pane.contains(document.activeElement));
  if(!setTerminalMinimized(entry,runId,true))return;
  if(next&&entry.selected===runId)selectTerminal(entry,next,{focus:focused});else entry.update();
  if(!next&&focused)terminalChip(entry,runId)?.focus();
}
/** Brings a minimized terminal back to its place and focuses it. */
function restoreTerminal(entry,runId){if(entry.minimized.includes(runId))selectTerminal(entry,runId,{focus:true});}
/** Shows a terminal alone in full view, or brings the layout back when it already is. */
function toggleTerminalZoom(entry,runId){
  if(!terminalArea(entry,runId))return;
  if(entry.zoomed===runId)entry.zoomed=null;else{entry.zoomed=runId;entry.zoomContext=terminalZoomContext();}
  selectTerminal(entry,runId,{focus:true});
}
const terminalChip=(entry,runId)=>entry.roots.map(root=>root.querySelector(`[data-terminal-restore="${CSS.escape(runId)}"]`)).find(Boolean)||null;

// ---- The trays ----
function terminalChipHtml(item,title,status){
  const label=globalThis.AIWSI18n.format('{title} terminalini geri aç · {status}',{title,status:status.label});
  return `<button type="button" class="terminal-chip" data-terminal-restore="${esc(item.id)}" title="${esc(label)}" aria-label="${esc(label)}">${terminalItemIcon(item)}<span class="terminal-chip-title">${esc(title)}</span>${terminalDot(status)}</button>`;
}
/** Each area's tray lists its minimized terminals in the order they were minimized; it is hidden while it has none. */
function renderTerminalTrays(entry,titles){
  for(const area of workspaceAreas(entry)){
    const stage=entry.stages[area],tray=stage.querySelector('[data-terminal-tray]');
    const items=entry.minimized.filter(runId=>terminalArea(entry,runId)===area).map(runId=>entry.items.find(item=>item.id===runId)).filter(Boolean);
    const html=items.map(item=>terminalChipHtml(item,titles.get(item.id),(entry.status||terminalStatus)(item))).join('');
    if(entry.trayHtml[area]!==html){
      const focused=tray.contains(document.activeElement)?document.activeElement.dataset.terminalRestore:null;tray.innerHTML=html;entry.trayHtml[area]=html;
      if(focused)tray.querySelector(`[data-terminal-restore="${CSS.escape(focused)}"]`)?.focus();
    }
    tray.hidden=!items.length;stage.classList.toggle('tray-only',Boolean(items.length)&&!terminalShownTree(entry,area));
  }
}

// ---- Full view ----
// Full view belongs to the screen it started on: another project, tab or screen brings the layout back.
const terminalZoomContext=()=>activeScreen==='board'?`board:${projectId}:${projectTab()}`:`${activeScreen}:${overviewTab()}`;
/**
 * Puts the full view stage of the workspace whose terminal is in full view into the window's slot, while that terminal's area
 * is on screen: the stage for the Terminal tab, the dock sides for the open project. The rest of the content area is hidden
 * under it, so only that terminal is seen; the others keep running.
 */
function placeTerminalZoom(){
  const context=terminalZoomContext(),stale=[];let shown=null;
  for(const entry of terminalWorkspaces()){
    if(!entry.zoomed)continue;
    if(entry.zoomContext!==context){entry.zoomed=null;stale.push(entry);continue;}
    const area=terminalArea(entry,entry.zoomed);
    if(!shown&&entry.views.has(entry.zoomed)&&(area==='center'?entry.element.isConnected:Boolean(area)&&terminalDockEntry()===entry))shown=entry;
  }
  const slot=$('#terminal-zoom'),stage=shown?.stages.zoom;
  if(stage&&stage.parentElement!==slot)slot.replaceChildren(stage);else if(!stage&&slot.firstElementChild)slot.replaceChildren();
  const changed=slot.hidden===Boolean(shown);slot.hidden=!shown;$('#dock-frame').classList.toggle('terminal-zoomed',Boolean(shown));
  if(changed&&shown)shown.views.get(shown.zoomed)?.view?.resize();
  for(const entry of stale)entry.update();
}

// ---- The pane header and the pane menu ----
/** The header buttons that minimize a terminal and show it in full view (pressed while it is). */
function terminalViewButtons(entry,item,title){
  const {text,format}=globalThis.AIWSI18n,zoomed=entry.zoomed===item.id;
  return terminalPaneButton('minimize',`data-terminal-minimize="${esc(item.id)}"`,text('Küçült · Terminal çalışmaya devam eder'),format('{title} terminalini küçült',{title}))
    +terminalPaneButton(zoomed?'unzoom':'zoom',`data-terminal-zoom="${esc(item.id)}" aria-pressed="${zoomed}"`,text(zoomed?'Tam görünümden çık · Başlığa çift tıkla veya Ctrl+Shift+Enter':'Tam görünüm · Yalnız bu terminali göster; başlığa çift tıkla veya Ctrl+Shift+Enter'),format('{title} · Tam görünüm',{title}));
}
/** The pane menu of a header or a tray chip: rename, minimize or restore, full view, and the dock sides of a project. */
function openTerminalPaneMenu(entry,runId,x,y,restore){
  const item=entry.items.find(run=>run.id===runId),t=globalThis.AIWSI18n.text;if(!item||!terminalArea(entry,runId))return;
  const minimized=entry.minimized.includes(runId),dock=terminalDockMenuItems(entry,runId);
  window.AIWSFiles.showMenu(x,y,[
    // A task session takes its name from the task.
    ...(entry.rename&&!item.taskId?[{label:t('Yeniden adlandır'),disabled:minimized,run:()=>entry.rename(runId)}]:[]),
    minimized?{label:t('Geri aç'),run:()=>restoreTerminal(entry,runId)}:{label:t('Küçült'),run:()=>minimizeTerminal(entry,runId)},
    {label:t(entry.zoomed===runId?'Tam görünümden çık':'Tam görünüm'),run:()=>toggleTerminalZoom(entry,runId)},
    ...(dock.length?['-',...dock]:[]),
  ],restore);
}
