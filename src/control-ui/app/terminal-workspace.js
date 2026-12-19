'use strict';
// A terminal workspace: one terminal view per pane, shown in the areas of terminal-layout.js.
// The project and All projects Terminal tabs share it; options supply the parts that differ:
// storageKey, update(), titles(items), paneHead(item,title,status,multiple), exitHtml(item,status),
// terminal(item) for AIWSTerminal.create, close(runId), and optional rename(runId), restart(runId), toTask(runId), status(item),
// content(item,host), which shows something other than a terminal in the pane when it returns true, and dockKey, which gives
// the workspace the window's dock sides (terminal-dock.js) saved under that key.
const terminalDockLabels={left:'Sola yerleştirilmiş terminaller',right:'Sağa yerleştirilmiş terminaller',bottom:'Alta yerleştirilmiş terminaller'};
function terminalWorkspace(element,options){
  const layout=loadTerminalLayout(options.storageKey);
  const entry={element,items:[],selected:null,layout,savedLayout:JSON.stringify(layout),stages:{center:element.querySelector('[data-terminal-stage]')},memos:{},views:new Map(),renaming:null,...options};
  if(options.dockKey){
    entry.dock=loadTerminalDock(options.dockKey,layout);
    for(const side of terminalDockSides){
      const stage=document.createElement('section');stage.className='terminal-stage terminal-dock-stage';stage.dataset.terminalStage='';stage.dataset.terminalDock=side;stage.setAttribute('role','group');stage.setAttribute('aria-label',globalThis.AIWSI18n.text(terminalDockLabels[side]));
      stage.innerHTML='<div class="terminal-grid" data-terminal-grid></div>';entry.stages[side]=stage;
    }
  }
  // The stage sits in the workspace's element; dock stages live in the window's dock slots, so each listens on its own.
  entry.roots=[element,...terminalDockSides.map(side=>entry.stages[side]).filter(Boolean)];
  for(const root of entry.roots)listenTerminalRoot(entry,root);
  return entry;
}
const terminalStageArea=element=>element.closest('[data-terminal-stage]')?.dataset.terminalDock||'center';
function listenTerminalRoot(entry,root){
  root.addEventListener('click',event=>{
    const shortcutsPop=root.querySelector('[data-shortcuts-pop]'),shortcutsToggle=root.querySelector('[data-shortcuts-toggle]');
    if(shortcutsPop&&!shortcutsPop.hidden&&!event.target.closest('[data-shortcuts-toggle]')&&!event.target.closest('[data-shortcuts-pop]')){shortcutsPop.hidden=true;shortcutsToggle.setAttribute('aria-expanded','false');}
    const target=event.target.closest('button');if(!target||target.disabled)return;
    if(target.hasAttribute('data-shortcuts-toggle')){shortcutsPop.hidden=!shortcutsPop.hidden;target.setAttribute('aria-expanded',String(!shortcutsPop.hidden));}
    else if(target.dataset.terminalTitle){if(entry.rename&&entry.pressedSelected&&entry.renaming!==target.dataset.terminalTitle)entry.rename(target.dataset.terminalTitle);else selectTerminal(entry,target.dataset.terminalTitle,{focus:true});}
    else if(target.dataset.terminalFloat){const pane=entry.views.get(target.dataset.terminalFloat);window.AIWSUI.floatConsole(pane.host,entry.titles(entry.items).get(target.dataset.terminalFloat));}
    else if(target.dataset.terminalDockMenu){const box=target.getBoundingClientRect();openTerminalPaneMenu(entry,target.dataset.terminalDockMenu,box.left,box.bottom,target);}
    else if(target.dataset.terminalClear){entry.views.get(target.dataset.terminalClear)?.view?.clear?.();}
    else if(target.dataset.terminalClose)void entry.close(target.dataset.terminalClose);
    else if(target.dataset.terminalRestart)void entry.restart?.(target.dataset.terminalRestart);
    else if(target.dataset.terminalTask)void entry.toTask?.(target.dataset.terminalTask);
  });
  root.addEventListener('dblclick',event=>{const title=event.target.closest('[data-terminal-title]');if(title)entry.rename?.(title.dataset.terminalTitle);});
  root.addEventListener('pointerdown',event=>{const pane=event.target.closest('[data-terminal-pane]');entry.pressedSelected=Boolean(pane&&pane.dataset.terminalPane===entry.selected);if(pane&&pane.dataset.terminalPane!==entry.selected)selectTerminal(entry,pane.dataset.terminalPane);},true);
  root.addEventListener('pointerdown',event=>{
    const handle=event.target.closest('.split-resizer');
    if(handle)splitLayout.startResize(event,terminalAreaTree(entry,terminalStageArea(handle)),()=>saveTerminalLayout(entry));
    else if(event.target.closest('.terminal-pane-head'))startTerminalDrag(entry,event);
  });
  // The pane menu (dock sides) opens from the header's context menu, the ContextMenu key or Shift+F10 on its title.
  root.addEventListener('contextmenu',event=>{const head=event.target.closest('.terminal-pane-head'),runId=head?.closest('[data-terminal-pane]')?.dataset.terminalPane;if(!runId||!entry.dock)return;event.preventDefault();openTerminalPaneMenu(entry,runId,event.clientX,event.clientY,head.querySelector('[data-terminal-title]'));});
  root.addEventListener('keydown',event=>{
    if(splitLayout.keyResize(event,terminalAreaTree(entry,terminalStageArea(event.target)),()=>saveTerminalLayout(entry)))return;
    const title=event.target.closest('[data-terminal-title]');if(!title)return;
    if(event.key==='F2'&&entry.rename){event.preventDefault();entry.rename(title.dataset.terminalTitle);}
    else if(event.key==='Delete'){event.preventDefault();void entry.close(title.dataset.terminalTitle);}
    else if(entry.dock&&(event.key==='ContextMenu'||event.key==='F10'&&event.shiftKey)){event.preventDefault();const box=title.getBoundingClientRect();openTerminalPaneMenu(entry,title.dataset.terminalTitle,box.left,box.bottom,title);}
  });
}
function selectTerminal(entry,runId,{focus=false}={}){
  if(!entry.items.some(run=>run.id===runId))return;
  entry.selected=runId;entry.update();
  if(focus)requestAnimationFrame(()=>{const view=entry.views.get(runId)?.view;if(view?.terminal&&runId===entry.selected)view.terminal.focus?.();});
}
function forgetTerminalPane(entry,runId){
  const view=entry.views.get(runId),tile=consoleViews.get(`tile:${runId}`);if(tile){floatingConsoles.get(tile.element)?.close();tile.controller.destroy();consoleViews.delete(`tile:${runId}`);}floatingConsoles.get(view?.host)?.close();view?.view?.destroy();view?.pane.remove();entry.views.delete(runId);
  // Focus moves to the closed pane's nearest neighbour in reading order.
  const order=placedTerminals(entry),index=order.indexOf(runId);
  entry.items=entry.items.filter(run=>run.id!==runId);forgetTerminalPlace(entry,runId);
  if(entry.selected===runId)entry.selected=(index>=0?order[index+1]||order[index-1]:null)||entry.items[0]?.id||null;
}
function terminalPane(entry,run){
  let pane=entry.views.get(run.id);if(pane)return pane;
  const element=document.createElement('div');element.className='terminal-pane';element.dataset.terminalPane=run.id;element.id=`terminal-pane-${run.id}`;element.setAttribute('role','group');
  element.innerHTML=`<div class="terminal-pane-head"></div><div class="project-shell-host terminal-host"></div><div class="terminal-exit-bar" hidden></div>`;
  pane={pane:element,host:element.querySelector('.project-shell-host'),view:null,head:''};entry.views.set(run.id,pane);return pane;
}
// Each area's DOM is rebuilt only when its shape changes: moving a pane drops the focus of its terminal.
function renderTerminalLayout(entry){
  for(const area of workspaceAreas(entry)){
    // A saved layout can name terminals that are still loading; it is drawn once all of them are there.
    const tree=terminalAreaTree(entry,area),layout=splitLayout.ids(tree).every(runId=>entry.views.has(runId))?tree:null;
    const grid=entry.stages[area].querySelector('[data-terminal-grid]'),focused=grid.contains(document.activeElement);
    if(!splitLayout.render(grid,layout,runId=>entry.views.get(runId).pane,entry.memos[area]??={key:''}))continue;
    for(const pane of entry.views.values())pane.view?.resize();
    if(focused)requestAnimationFrame(()=>entry.views.get(entry.selected)?.view?.terminal?.focus?.());
  }
}
// Brings the panes in line with entry.items: layout, focus, headers, exit bars and one terminal view per item.
function renderTerminalPanes(entry){
  for(const item of entry.items)terminalPane(entry,item);
  syncTerminalLayout(entry);
  if(!entry.selected||!entry.items.some(item=>item.id===entry.selected))entry.selected=placedTerminals(entry)[0]||entry.items[0]?.id||null;
  const titles=entry.titles(entry.items),multiple=entry.items.length>1;
  for(const area of workspaceAreas(entry)){entry.stages[area].classList.toggle('multiple',multiple);entry.stages[area].classList.toggle('movable',multiple||Boolean(entry.dock));}
  renderTerminalLayout(entry);
  if(entry.dock)placeTerminalDock();
  for(const item of entry.items){
    const pane=entry.views.get(item.id),status=(entry.status||terminalStatus)(item),title=titles.get(item.id);
    pane.pane.classList.toggle('focused',item.id===entry.selected&&multiple);pane.pane.setAttribute('aria-label',title);
    const head=entry.paneHead(item,title,status,multiple)+(entry.dock?terminalPaneButton('dock',`data-terminal-dock-menu="${esc(item.id)}" aria-haspopup="menu"`,globalThis.AIWSI18n.text('Yerleşim · Sola, sağa veya alta yerleştir'),`${title} ${globalThis.AIWSI18n.text('terminalinin yerleşimi')}`):'')+terminalPaneButton('float',`data-terminal-float="${esc(item.id)}"`,globalThis.AIWSI18n.text('Konsolu açılır pencereye al'))+entry.paneClose(item,title);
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
