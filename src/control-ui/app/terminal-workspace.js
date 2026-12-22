'use strict';
// A terminal workspace: one terminal view per pane, shown in the areas of terminal-layout.js.
// The project and All projects Terminal tabs share it; options supply the parts that differ:
// storageKey, update(), titles(items), paneHead(item,title,status,multiple), exitHtml(item,status),
// terminal(item) for AIWSTerminal.create, close(runId), and optional rename(runId), restart(runId), toTask(runId), status(item),
// content(item,host), which shows something other than a terminal in the pane when it returns true, and dockKey, which gives
// the workspace the window's dock sides (terminal-dock.js) saved under that key.
const terminalDockLabels={left:'Sola yerleştirilmiş terminaller',right:'Sağa yerleştirilmiş terminaller',bottom:'Alta yerleştirilmiş terminaller'};
// The tray of an area holds the chips of its minimized terminals (terminal-pane-view.js).
const terminalTrayHtml='<div class="terminal-tray" role="group" aria-label="Küçültülmüş terminaller" data-terminal-tray hidden></div>';
/** A stage outside the workspace's element: a dock side (attribute data-terminal-dock) or the full view (data-terminal-zoom). */
function terminalStage(attribute,value,label){
  const stage=document.createElement('section');stage.className=`terminal-stage ${attribute==='terminalDock'?'terminal-dock-stage':'terminal-zoom-stage'}`;stage.dataset.terminalStage='';stage.dataset[attribute]=value;stage.setAttribute('role','group');stage.setAttribute('aria-label',globalThis.AIWSI18n.text(label));
  stage.innerHTML=globalThis.AIWSI18n.text(`<div class="terminal-grid" data-terminal-grid></div>${attribute==='terminalDock'?terminalTrayHtml:''}`);return stage;
}
function terminalWorkspace(element,options){
  const layout=loadTerminalLayout(options.storageKey),minimized=loadTerminalMinimized(options.storageKey);
  const entry={element,items:[],selected:null,layout,savedLayout:JSON.stringify(layout),minimized,savedMinimized:JSON.stringify(minimized.length?minimized:null),zoomed:null,shownTrees:{},trayHtml:{},stages:{center:element.querySelector('[data-terminal-stage]'),zoom:terminalStage('terminalZoom','','Tam görünümdeki terminal')},memos:{},views:new Map(),renaming:null,...options};
  if(options.dockKey){
    entry.dock=loadTerminalDock(options.dockKey,layout);
    for(const side of terminalDockSides)entry.stages[side]=terminalStage('terminalDock',side,terminalDockLabels[side]);
  }
  // The stage sits in the workspace's element; dock stages live in the window's dock slots and the full view stage in its own
  // slot, so each listens on its own.
  entry.roots=[element,entry.stages.zoom,...terminalDockSides.map(side=>entry.stages[side]).filter(Boolean)];
  for(const root of entry.roots)listenTerminalRoot(entry,root);
  return entry;
}
/** Every terminal workspace of the page: each project's and the All projects one. */
const terminalWorkspaces=()=>[...projectShells.values(),...(sessionWorkspace?[sessionWorkspace]:[])];
// A click on the focused terminal's title renames it once no second click follows: a double-click on the header shows the
// terminal in full view instead.
const terminalRenameDelay=500;
const terminalStageArea=element=>element.closest('[data-terminal-stage]')?.dataset.terminalDock||'center';
function listenTerminalRoot(entry,root){
  root.addEventListener('click',event=>{
    const shortcutsPop=root.querySelector('[data-shortcuts-pop]'),shortcutsToggle=root.querySelector('[data-shortcuts-toggle]');
    if(shortcutsPop&&!shortcutsPop.hidden&&!event.target.closest('[data-shortcuts-toggle]')&&!event.target.closest('[data-shortcuts-pop]')){shortcutsPop.hidden=true;shortcutsToggle.setAttribute('aria-expanded','false');}
    const target=event.target.closest('button');if(!target||target.disabled||event.target.closest('.terminal-rename'))return;
    if(target.hasAttribute('data-shortcuts-toggle')){shortcutsPop.hidden=!shortcutsPop.hidden;target.setAttribute('aria-expanded',String(!shortcutsPop.hidden));}
    else if(target.dataset.terminalTitle){
      const runId=target.dataset.terminalTitle;clearTimeout(entry.renameTimer);
      // Enter or Space on the title (detail 0) renames at once; a second click of a double-click (detail 2) does not.
      if(entry.rename&&entry.pressedSelected&&entry.renaming!==runId){if(!event.detail)entry.rename(runId);else if(event.detail===1)entry.renameTimer=setTimeout(()=>{if(entry.selected===runId&&target.isConnected)entry.rename(runId);},terminalRenameDelay);}
      else selectTerminal(entry,runId,{focus:true});
    }
    else if(target.dataset.terminalMinimize)minimizeTerminal(entry,target.dataset.terminalMinimize);
    else if(target.dataset.terminalZoom)toggleTerminalZoom(entry,target.dataset.terminalZoom);
    else if(target.dataset.terminalRestore)restoreTerminal(entry,target.dataset.terminalRestore);
    else if(target.dataset.terminalFloat){const pane=entry.views.get(target.dataset.terminalFloat);window.AIWSUI.floatConsole(pane.host,entry.titles(entry.items).get(target.dataset.terminalFloat));}
    else if(target.dataset.terminalDockMenu){const box=target.getBoundingClientRect();openTerminalPaneMenu(entry,target.dataset.terminalDockMenu,box.left,box.bottom,target);}
    else if(target.dataset.terminalClear){entry.views.get(target.dataset.terminalClear)?.view?.clear?.();}
    else if(target.dataset.terminalClose)void entry.close(target.dataset.terminalClose);
    else if(target.dataset.terminalRestart)void entry.restart?.(target.dataset.terminalRestart);
    else if(target.dataset.terminalTask)void entry.toTask?.(target.dataset.terminalTask);
  });
  // A double-click on a pane's header, its title included, shows that terminal alone or brings the layout back.
  root.addEventListener('dblclick',event=>{
    const runId=event.target.closest('.terminal-pane-head')?.closest('[data-terminal-pane]')?.dataset.terminalPane;
    if(!runId||event.target.closest('.terminal-pane-close,.terminal-rename'))return;
    clearTimeout(entry.renameTimer);event.preventDefault();toggleTerminalZoom(entry,runId);
  });
  root.addEventListener('pointerdown',event=>{const pane=event.target.closest('[data-terminal-pane]');entry.pressedSelected=Boolean(pane&&pane.dataset.terminalPane===entry.selected);if(pane&&pane.dataset.terminalPane!==entry.selected)selectTerminal(entry,pane.dataset.terminalPane);},true);
  root.addEventListener('pointerdown',event=>{
    const handle=event.target.closest('.split-resizer');
    if(handle)splitLayout.startResize(event,terminalShownTree(entry,terminalStageArea(handle)),()=>saveTerminalLayout(entry));
    else if(event.target.closest('.terminal-pane-head'))startTerminalDrag(entry,event);
  });
  // The pane menu opens from a header's or a tray chip's context menu, and from the ContextMenu key or Shift+F10 on either.
  const menuTarget=element=>element.closest('[data-terminal-title],[data-terminal-restore]');
  const menuRunId=element=>element.dataset.terminalTitle||element.dataset.terminalRestore;
  for(const type of ['contextmenu','keydown'])root.addEventListener(type,event=>{
    if(type==='keydown'&&event.key!=='ContextMenu'&&!(event.key==='F10'&&event.shiftKey))return;
    const button=event.target.closest('[data-terminal-quick] [data-terminal-open]');if(!button)return;
    event.preventDefault();void terminalQuickHistory(entry,button);
  });
  root.addEventListener('contextmenu',event=>{
    const head=event.target.closest('.terminal-pane-head'),chip=event.target.closest('[data-terminal-restore]'),runId=chip?.dataset.terminalRestore||head?.closest('[data-terminal-pane]')?.dataset.terminalPane;
    if(!runId||event.target.closest('.terminal-rename'))return;event.preventDefault();openTerminalPaneMenu(entry,runId,event.clientX,event.clientY,chip||head.querySelector('[data-terminal-title]'));
  });
  root.addEventListener('keydown',event=>{
    if(splitLayout.keyResize(event,terminalShownTree(entry,terminalStageArea(event.target)),()=>saveTerminalLayout(entry)))return;
    // Escape on the header of the terminal in full view brings the layout back; inside the terminal it stays the program's key.
    const head=event.target.closest('.terminal-pane-head');
    if(event.key==='Escape'&&head&&!event.target.closest('.terminal-rename')&&head.closest('[data-terminal-pane]').dataset.terminalPane===entry.zoomed){event.preventDefault();event.stopPropagation();toggleTerminalZoom(entry,entry.zoomed);return;}
    const target=menuTarget(event.target);if(!target)return;
    if(event.key==='ContextMenu'||event.key==='F10'&&event.shiftKey){event.preventDefault();const box=target.getBoundingClientRect();openTerminalPaneMenu(entry,menuRunId(target),box.left,box.bottom,target);return;}
    const title=target.dataset.terminalTitle;if(!title)return;
    if(event.key==='F2'&&entry.rename){event.preventDefault();entry.rename(title);}
    else if(event.key==='Delete'){event.preventDefault();void entry.close(title);}
  });
}
// Selecting a minimized terminal brings it back; while one terminal is in full view, the selected one takes its place.
function selectTerminal(entry,runId,{focus=false}={}){
  if(!entry.items.some(run=>run.id===runId))return;
  setTerminalMinimized(entry,runId,false);if(entry.zoomed&&entry.zoomed!==runId)entry.zoomed=runId;
  entry.selected=runId;entry.update();
  if(focus)requestAnimationFrame(()=>{const view=entry.views.get(runId)?.view;if(view?.terminal&&runId===entry.selected)view.terminal.focus?.();});
}
function forgetTerminalPane(entry,runId){
  const view=entry.views.get(runId),tile=consoleViews.get(`tile:${runId}`);if(tile){floatingConsoles.get(tile.element)?.close();tile.controller.destroy();consoleViews.delete(`tile:${runId}`);}floatingConsoles.get(view?.host)?.close();view?.view?.destroy();view?.pane.remove();entry.views.delete(runId);
  const next=nearestShownTerminal(entry,runId);
  entry.items=entry.items.filter(run=>run.id!==runId);forgetTerminalPlace(entry,runId);
  if(entry.selected===runId)entry.selected=next||shownTerminals(entry)[0]||null;
}
/** Where the focus goes when a terminal leaves the screen: its nearest shown neighbour in reading order. */
function nearestShownTerminal(entry,runId){
  const order=placedTerminals(entry),index=order.indexOf(runId),shown=candidate=>candidate!==runId&&!entry.minimized.includes(candidate);
  return index<0?null:order.slice(index+1).find(shown)||order.slice(0,index).reverse().find(shown)||null;
}
function terminalPane(entry,run){
  let pane=entry.views.get(run.id);if(pane)return pane;
  const element=document.createElement('div');element.className='terminal-pane';element.dataset.terminalPane=run.id;element.id=`terminal-pane-${run.id}`;element.setAttribute('role','group');
  element.innerHTML=`<div class="terminal-pane-head"></div><div class="project-shell-host terminal-host"></div><div class="terminal-exit-bar" hidden></div>`;
  pane={pane:element,host:element.querySelector('.project-shell-host'),view:null,head:''};entry.views.set(run.id,pane);return pane;
}
// Each area's DOM is rebuilt only when its shape changes: moving a pane drops the focus of its terminal, so the selected
// terminal takes it back. The zoom pseudo-area is the full view stage.
function renderTerminalLayout(entry){
  const areas=[...workspaceAreas(entry),'zoom'],grids=areas.map(area=>entry.stages[area].querySelector('[data-terminal-grid]'));
  const focused=grids.some(grid=>grid.contains(document.activeElement));let rebuilt=false;
  areas.forEach((area,index)=>{
    // A saved layout can name terminals that are still loading; it is drawn once all of them are there.
    const tree=terminalShownTree(entry,area),layout=splitLayout.ids(tree).every(runId=>entry.views.has(runId))?tree:null;
    if(splitLayout.render(grids[index],layout,runId=>entry.views.get(runId).pane,entry.memos[area]??={key:''}))rebuilt=true;
  });
  if(!rebuilt)return;
  for(const pane of entry.views.values())pane.view?.resize();
  if(focused)requestAnimationFrame(()=>entry.views.get(entry.selected)?.view?.terminal?.focus?.());
}
// Brings the panes in line with entry.items: layout, focus, headers, exit bars and one terminal view per item.
function renderTerminalPanes(entry){
  for(const item of entry.items)terminalPane(entry,item);
  syncTerminalLayout(entry);
  if(!entry.selected||!entry.items.some(item=>item.id===entry.selected)||entry.minimized.includes(entry.selected))entry.selected=shownTerminals(entry)[0]||null;
  const titles=entry.titles(entry.items),multiple=entry.items.length>1;
  for(const area of workspaceAreas(entry)){entry.stages[area].classList.toggle('multiple',multiple);entry.stages[area].classList.toggle('movable',multiple||Boolean(entry.dock));}
  renderTerminalLayout(entry);
  renderTerminalTrays(entry,titles);
  if(entry.dock)placeTerminalDock();
  placeTerminalZoom();
  for(const item of entry.items){
    const pane=entry.views.get(item.id),status=(entry.status||terminalStatus)(item),title=titles.get(item.id);
    pane.pane.classList.toggle('focused',item.id===entry.selected&&multiple);pane.pane.setAttribute('aria-label',title);
    const head=entry.paneHead(item,title,status,multiple)+(entry.dock?terminalPaneButton('dock',`data-terminal-dock-menu="${esc(item.id)}" aria-haspopup="menu"`,globalThis.AIWSI18n.text('Yerleşim · Sola, sağa veya alta yerleştir'),`${title} ${globalThis.AIWSI18n.text('terminalinin yerleşimi')}`):'')+terminalPaneButton('float',`data-terminal-float="${esc(item.id)}"`,globalThis.AIWSI18n.text('Konsolu açılır pencereye al'))+terminalViewButtons(entry,item,title)+entry.paneClose(item,title);
    if(pane.head!==head&&entry.renaming!==item.id){const focused=pane.pane.querySelector('.terminal-pane-head').contains(document.activeElement)?document.activeElement.dataset.terminalTitle?'title':'close':null;pane.pane.querySelector('.terminal-pane-head').innerHTML=head;pane.head=head;if(focused)pane.pane.querySelector(focused==='title'?'.terminal-pane-title':'.terminal-pane-close')?.focus();}
    pane.pane.querySelector('.terminal-pane-title')?.setAttribute('aria-current',String(item.id===entry.selected));
    const exit=pane.pane.querySelector('.terminal-exit-bar'),exitHtml=entry.exitHtml(item,status);
    exit.hidden=!exitHtml;if(exit.dataset.html!==exitHtml){exit.innerHTML=exitHtml;exit.dataset.html=exitHtml;}
    if(!pane.view&&entry.content?.(item,pane.host))continue;
    // A view starts only on screen; a pane in a hidden area gets its view when that area is shown.
    if(!pane.view&&pane.host.isConnected){pane.view=window.AIWSTerminal.create(pane.host,{run:item,...entry.terminal(item),onError:error=>toast(error.message)});pane.run=item;pane.view.resize();}
    else if(pane.view&&(pane.run!==item||pane.status!==item.status)){pane.view.update(item);pane.run=item;}
    pane.status=item.status;
  }
}
