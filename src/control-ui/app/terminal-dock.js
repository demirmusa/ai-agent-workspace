'use strict';
// The window's terminal dock: terminals of the open project docked on the left, right or bottom of the window, around
// whatever the project shows in the middle. terminal-layout.js decides which terminal is in which area; this file puts the
// project's dock stages into the page's dock slots and sizes them, shows the drop guides while a pane is dragged, and gives the
// pane menu (terminal-pane-view.js) the items that move a terminal between the stage and the dock sides.
/** The project whose dock is on screen: the open project's own screens, not All projects or the library. */
function terminalDockProject(){return activeScreen==='board'&&project()?projectId:null;}
function terminalDockEntry(){const id=terminalDockProject();return id?projectShells.get(id)||null:null;}
/** Whether a project's docked terminals are on screen now. */
function terminalDockShown(id){const entry=projectShells.get(id);return terminalDockProject()===id&&Boolean(entry?.dock&&dockedTerminals(entry).length);}
// A side keeps a usable minimum and leaves at least the rest of the window to the middle.
function terminalDockSize(side,size){
  const frame=$('#dock-frame').getBoundingClientRect(),length=side==='bottom'?frame.height:frame.width,minimum=side==='bottom'?120:220;
  return Math.round(Math.max(minimum,Math.min(size,Math.max(minimum,length*.6))));
}
// Puts the open project's dock stages into the slots; a slot without terminals is hidden, and a side whose terminals are all
// minimized collapses to its tray. Terminals refit when a side appears or changes size.
function placeTerminalDock(){
  const entry=terminalDockEntry();
  for(const side of terminalDockSides){
    const slot=$(`#dock-${side}`),body=slot.querySelector('.dock-body'),stage=entry?.stages[side],tree=entry?.dock[side],ids=splitLayout.ids(tree);
    const shown=Boolean(tree)&&ids.every(runId=>entry.views.has(runId)),collapsed=shown&&ids.every(runId=>entry.minimized.includes(runId)),size=shown&&!collapsed?`${terminalDockSize(side,entry.dock.size[side])}px`:'';
    if(shown&&stage.parentElement!==body)body.replaceChildren(stage);else if(!shown&&body.firstElementChild)body.replaceChildren();
    const changed=slot.hidden===shown||slot.style.getPropertyValue('--dock-size')!==size;slot.hidden=!shown;slot.classList.toggle('collapsed',collapsed);
    if(!changed)continue;
    if(size)slot.style.setProperty('--dock-size',size);else slot.style.removeProperty('--dock-size');
    if(shown)for(const runId of splitLayout.ids(tree))entry.views.get(runId)?.view?.resize();
  }
}
// A smaller window can leave a side wider than its share: the sides are clamped again, once a frame, while the window resizes.
let terminalDockFrame=0;
window.addEventListener('resize',()=>{if(!terminalDockFrame)terminalDockFrame=requestAnimationFrame(()=>{terminalDockFrame=0;placeTerminalDock();});});
// On every render: draws the docked terminals of the open project, or hides the slots.
function syncTerminalDock(){const id=terminalDockProject();if(id&&terminalDockShown(id)&&!terminalVisible(id))updateShell(id);else placeTerminalDock();}

// The pane menu's dock items: the keyboard and mouse alternative to dragging a pane onto a guide.
function terminalDockMenuItems(entry,runId){
  const area=terminalArea(entry,runId),t=globalThis.AIWSI18n.text;if(!area||!entry.dock)return [];
  const move=target=>()=>{
    if(!placeTerminal(entry,runId,target))return;
    if(target==='center'&&!terminalVisible(terminalDockProject()))toast(t('Terminal, Terminal sekmesine geri alındı.'));
    selectTerminal(entry,runId,{focus:target!=='center'});
  };
  return [
    {label:t('Sola yerleştir'),disabled:area==='left',run:move('left')},
    {label:t('Sağa yerleştir'),disabled:area==='right',run:move('right')},
    {label:t('Alta yerleştir'),disabled:area==='bottom',run:move('bottom')},
    '-',
    {label:t('Terminal sekmesine geri al'),disabled:area==='center',run:move('center')},
  ];
}

// Drop guides: while a pane of a docking workspace is dragged, the window shows where it can dock, Visual Studio style.
// The middle guide brings a docked terminal back to the Terminal tab.
const terminalGuideIcons={
  left:'<rect x="5" y="5" width="5" height="14" rx="1" fill="currentColor" stroke="none" opacity=".55"/>',
  right:'<rect x="14" y="5" width="5" height="14" rx="1" fill="currentColor" stroke="none" opacity=".55"/>',
  bottom:'<rect x="5" y="13" width="14" height="6" rx="1" fill="currentColor" stroke="none" opacity=".55"/>',
  center:'<rect x="7.5" y="7.5" width="9" height="9" rx="1" fill="currentColor" stroke="none" opacity=".55"/>'
};
const terminalGuideLabels={left:'Sola yerleştir',right:'Sağa yerleştir',bottom:'Alta yerleştir',center:'Terminal sekmesine geri al'};
let terminalDockGuides=null;
function showTerminalDockGuides(entry,source){
  if(!terminalDockGuides){
    terminalDockGuides=document.createElement('div');terminalDockGuides.className='dock-guides';terminalDockGuides.setAttribute('aria-hidden','true');
    terminalDockGuides.innerHTML=Object.entries(terminalGuideIcons).map(([area,icon])=>`<span class="dock-guide" data-dock-guide="${area}" title="${esc(globalThis.AIWSI18n.text(terminalGuideLabels[area]))}"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2.5"/>${icon}</svg></span>`).join('');
  }
  if(terminalDockGuides.parentElement!==$('#dock-frame'))$('#dock-frame').append(terminalDockGuides);
  terminalDockGuides.querySelector('[data-dock-guide=center]').hidden=terminalArea(entry,source)==='center';
  for(const guide of terminalDockGuides.children)guide.classList.remove('active');
  terminalDockGuides.hidden=false;
}
function hideTerminalDockGuides(){if(terminalDockGuides)terminalDockGuides.hidden=true;}
/** The guide under the pointer as a drop: its area, previewed where the terminal would go. */
function terminalDockGuideAt(entry,source,x,y){
  if(!terminalDockGuides||terminalDockGuides.hidden)return null;
  let hit=null;for(const guide of terminalDockGuides.children){const on=!guide.hidden&&!hit&&splitLayout.inside(guide.getBoundingClientRect(),x,y);guide.classList.toggle('active',on);if(on)hit=guide.dataset.dockGuide;}
  return hit?{area:hit,target:null,side:terminalAreaSide(hit),rect:terminalDockPreview(entry,hit)}:null;
}
function terminalDockPreview(entry,area){
  const box=element=>element.getBoundingClientRect(),workspace=box($('#dock-frame > .workspace')),frame=box($('#dock-frame'));
  if(area==='center')return entry.stages.center.isConnected?box(entry.stages.center):workspace;
  const slot=$(`#dock-${area}`);if(!slot.hidden)return box(slot);
  const size=terminalDockSize(area,entry.dock.size[area]);
  return area==='bottom'?{left:workspace.left,top:workspace.bottom-size,width:workspace.width,height:size}:{left:area==='left'?frame.left:frame.right-size,top:frame.top,width:size,height:frame.height};
}

// A side's inner edge resizes it by pointer or arrow keys; the size is saved with the dock.
function resizeTerminalDock(side,size){const entry=terminalDockEntry();if(!entry?.dock)return;entry.dock.size[side]=terminalDockSize(side,size);placeTerminalDock();}
for(const side of terminalDockSides){
  const slot=$(`#dock-${side}`),handle=slot.querySelector('.dock-resizer');
  handle.addEventListener('pointerdown',event=>{
    if(event.button!==0)return;event.preventDefault();try{handle.setPointerCapture?.(event.pointerId);}catch{/* Synthetic pointers cannot be captured. */}
    document.documentElement.classList.add('resizing-dock');
    const move=next=>{const box=slot.getBoundingClientRect();resizeTerminalDock(side,side==='left'?next.clientX-box.left:side==='right'?box.right-next.clientX:box.bottom-next.clientY);};
    const end=()=>{handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',end);handle.removeEventListener('pointercancel',end);document.documentElement.classList.remove('resizing-dock');const entry=terminalDockEntry();if(entry)saveTerminalLayout(entry);};
    handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',end);handle.addEventListener('pointercancel',end);
  });
  handle.addEventListener('keydown',event=>{
    const grow={left:'ArrowRight',right:'ArrowLeft',bottom:'ArrowUp'}[side],shrink={left:'ArrowLeft',right:'ArrowRight',bottom:'ArrowDown'}[side],entry=terminalDockEntry();
    if(!entry?.dock||![grow,shrink].includes(event.key))return;event.preventDefault();
    resizeTerminalDock(side,entry.dock.size[side]+(event.key===grow?1:-1)*(event.shiftKey?96:24));saveTerminalLayout(entry);
  });
}
