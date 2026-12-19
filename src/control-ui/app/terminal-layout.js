'use strict';
// The terminal area model: where each terminal of a workspace is shown.
// Every open terminal is in exactly one area. 'center' is the workspace's own stage (the Terminal tab), with its split tree
// in entry.layout. A workspace made with a dockKey (the project Terminal tab) also has the window's dock sides 'left', 'right'
// and 'bottom': entry.dock[side] is that side's split tree and entry.dock.size[side] its width or height in pixels. The trees
// are AIWSUI.splitLayout trees; this file is the only one that moves terminals between areas and saves them, and
// terminal-workspace.js draws each area from terminalAreaTree. State about how an area or a terminal is shown (a minimized
// terminal, a terminal zoomed to fill its area) belongs next to these trees, read and saved here.
const splitLayout=window.AIWSUI.splitLayout;
const terminalDockSides=['left','right','bottom'];
const terminalAreas=['center',...terminalDockSides];
// A dock side holds at most this many terminals; the stage keeps the project limit of 8.
const terminalDockLimit=4;
const terminalDockSizes={left:420,right:420,bottom:280};
const terminalLayoutKey=id=>`aiws.terminal-layout.${id}`;
const terminalDockKey=id=>`aiws.terminal-dock.${id}`;
const terminalAreaTree=(entry,area)=>area==='center'?entry.layout:entry.dock?.[area]||null;
function setTerminalAreaTree(entry,area,tree){if(area==='center')entry.layout=tree;else entry.dock[area]=tree;}
const workspaceAreas=entry=>entry.dock?terminalAreas:['center'];
/** The area that shows a terminal, or null while it is in none. */
function terminalArea(entry,runId){return workspaceAreas(entry).find(area=>splitLayout.ids(terminalAreaTree(entry,area)).includes(runId))||null;}
/** Every placed terminal in reading order: the stage first, then the left, right and bottom sides. */
const placedTerminals=entry=>workspaceAreas(entry).flatMap(area=>splitLayout.ids(terminalAreaTree(entry,area)));
const dockedTerminals=entry=>terminalDockSides.flatMap(side=>splitLayout.ids(entry.dock?.[side]));
const terminalDockFull=(entry,area,runId)=>area!=='center'&&terminalArea(entry,runId)!==area&&splitLayout.ids(entry.dock?.[area]).length>=terminalDockLimit;
function forgetTerminalPlace(entry,runId){for(const area of workspaceAreas(entry))setTerminalAreaTree(entry,area,splitLayout.remove(terminalAreaTree(entry,area),runId));}
// A dock side stacks its terminals along its length; the stage puts a moved terminal on its right.
const terminalAreaSide=area=>area==='left'||area==='right'?'bottom':'right';
/**
 * Moves a terminal into an area: beside target (a terminal of that area) on side, or along that side of the whole area when
 * target is null. A workspace without a dock has only the stage, and a full dock side refuses it; returns whether it moved.
 * The caller redraws.
 */
function placeTerminal(entry,runId,area,target=null,side=terminalAreaSide(area)){
  if(!workspaceAreas(entry).includes(area))return false;
  if(terminalDockFull(entry,area,runId)){toast(globalThis.AIWSI18n.format('Bir kenara en fazla {count} terminal yerleştirilebilir.',{count:terminalDockLimit}));return false;}
  forgetTerminalPlace(entry,runId);
  setTerminalAreaTree(entry,area,splitLayout.insert(terminalAreaTree(entry,area),runId,target,side));
  saveTerminalLayout(entry);return true;
}
/** Exchanges two terminals, also across areas. */
function swapTerminals(entry,a,b){for(const area of workspaceAreas(entry))setTerminalAreaTree(entry,area,splitLayout.swap(terminalAreaTree(entry,area),a,b));saveTerminalLayout(entry);}
/**
 * A terminal that joins the workspace: beside placement.target (in that terminal's area) on placement.side, otherwise in the
 * stage beside its focused terminal, along that pane's longer side. A full dock side sends it to the stage.
 */
function insertTerminalPane(entry,runId,placement=null){
  if(terminalArea(entry,runId))return;
  const stage=splitLayout.ids(entry.layout);let anchor=placement?.target??(stage.includes(entry.selected)?entry.selected:stage.at(-1)||null),area=anchor&&terminalArea(entry,anchor)||'center';
  if(terminalDockFull(entry,area,runId)){area='center';anchor=stage.at(-1)||null;}
  setTerminalAreaTree(entry,area,splitLayout.insert(terminalAreaTree(entry,area),runId,anchor,placement?.side||terminalSplitSide(entry,anchor)));
}
function saveTerminalLayout(entry){
  const write=(key,value)=>{try{if(value==='null')localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{/* Storage may be disabled; the layout then lasts for this page. */}};
  const layout=JSON.stringify(entry.layout);if(entry.savedLayout!==layout){entry.savedLayout=layout;write(entry.storageKey,layout);}
  if(!entry.dock)return;
  const dock=JSON.stringify(dockedTerminals(entry).length||Object.entries(entry.dock.size).some(([side,size])=>size!==terminalDockSizes[side])?entry.dock:null);
  if(entry.savedDock!==dock){entry.savedDock=dock;write(entry.dockKey,dock);}
}
function loadTerminalLayout(key){try{return splitLayout.parse(JSON.parse(localStorage.getItem(key)||'null'));}catch{return null;}}
/** The saved dock of a workspace; a terminal named twice keeps its first place, the stage's before the dock's. */
function loadTerminalDock(key,layout){
  let saved=null;try{saved=JSON.parse(localStorage.getItem(key)||'null');}catch{saved=null;}
  const seen=new Set(splitLayout.ids(layout)),dock={size:{...terminalDockSizes}};
  for(const side of terminalDockSides){dock[side]=splitLayout.parse(saved?.[side],seen);const size=Number(saved?.size?.[side]);if(size>0)dock.size[side]=Math.round(size);}
  return dock;
}
// Keeps the areas in step with the open terminals; a new one opens beside the focused pane, along its longer side.
function syncTerminalLayout(entry){
  if(!entry.loaded&&!entry.items.length)return;
  const ids=entry.items.map(run=>run.id);
  for(const runId of placedTerminals(entry))if(!ids.includes(runId))forgetTerminalPlace(entry,runId);
  const missing=ids.filter(runId=>!terminalArea(entry,runId));
  if(!placedTerminals(entry).length&&missing.length>1)entry.layout=splitLayout.grid(missing);
  else for(const runId of missing)insertTerminalPane(entry,runId);
  saveTerminalLayout(entry);
}
function terminalSplitSide(entry,target){
  const pane=target&&entry.views.get(target)?.pane,box=(pane?.isConnected?pane:entry.element.querySelector('[data-terminal-stage]')).getBoundingClientRect();
  return box.height>box.width*.8?'bottom':'right';
}
