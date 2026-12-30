'use strict';
// The terminal area model: where each terminal of a workspace is shown.
// Every open terminal is in exactly one area. 'center' is the workspace's own stage (the Terminal tab), with its split tree
// in entry.layout. A workspace made with a dockKey (the project Terminal tab) also has the window's dock sides 'left', 'right'
// and 'bottom': entry.dock[side] is that side's split tree and entry.dock.size[side] its width or height in pixels. The trees
// are AIWSUI.splitLayout trees; this file is the only one that moves terminals between areas and saves them, and
// terminal-workspace.js draws each area from terminalShownTree. How a placed terminal is shown is kept next to the trees
// without changing them: entry.minimized lists the terminals minimized to their area's tray (saved), and entry.zoomed is the
// one terminal shown alone in full view (not saved). terminal-pane-view.js owns the actions and their UI.
const splitLayout=window.AIWSUI.splitLayout;
const terminalDockSides=['left','right','bottom'];
const terminalAreas=['center',...terminalDockSides];
// A dock side holds at most this many terminals; the stage keeps the project limit of 8.
const terminalDockLimit=4;
const terminalDockSizes={left:420,right:420,bottom:280};
const terminalLayoutKey=id=>`aiws.terminal-layout.${id}`;
const terminalDockKey=id=>`aiws.terminal-dock.${id}`;
const terminalMinimizedKey=key=>`${key}.minimized`;
const terminalAreaTree=(entry,area)=>area==='center'?entry.layout:entry.dock?.[area]||null;
function setTerminalAreaTree(entry,area,tree){if(area==='center')entry.layout=tree;else entry.dock[area]=tree;}
const workspaceAreas=entry=>entry.dock?terminalAreas:['center'];
/** The area that shows a terminal, or null while it is in none. */
function terminalArea(entry,runId){return workspaceAreas(entry).find(area=>splitLayout.ids(terminalAreaTree(entry,area)).includes(runId))||null;}
/** Every placed terminal in reading order: the stage first, then the left, right and bottom sides. */
const placedTerminals=entry=>workspaceAreas(entry).flatMap(area=>splitLayout.ids(terminalAreaTree(entry,area)));
const dockedTerminals=entry=>terminalDockSides.flatMap(side=>splitLayout.ids(entry.dock?.[side]));
/** The placed terminals that are not minimized, in reading order. */
const shownTerminals=entry=>placedTerminals(entry).filter(runId=>!entry.minimized.includes(runId));
/**
 * What an area draws: its tree without the minimized terminals and the one in full view, which the zoom pseudo-area draws alone.
 * Without such terminals it is the tree itself, so dividers moved on screen are saved. Otherwise it is a copy kept until the
 * terminals hidden from the area change: dividers moved meanwhile last until then, and the saved tree comes back unchanged.
 */
function terminalShownTree(entry,area){
  if(area==='zoom')return entry.zoomed?{id:entry.zoomed}:null;
  const tree=terminalAreaTree(entry,area),ids=splitLayout.ids(tree),hidden=[...entry.minimized,entry.zoomed].filter(runId=>runId&&ids.includes(runId));
  if(!hidden.length){delete entry.shownTrees[area];return tree;}
  const key=JSON.stringify([splitLayout.shape(tree),hidden]);
  if(entry.shownTrees[area]?.key!==key)entry.shownTrees[area]={key,tree:hidden.reduce((shown,runId)=>splitLayout.remove(shown,runId),tree)};
  return entry.shownTrees[area].tree;
}
/** Whether the stage shows none of its terminals because they are minimized (and none is in full view). */
const terminalStageMinimized=entry=>!entry.zoomed&&!terminalShownTree(entry,'center')&&splitLayout.ids(entry.layout).some(runId=>entry.minimized.includes(runId));
/** Minimizes a placed terminal or brings it back; a minimized terminal leaves full view. Returns whether anything changed. */
function setTerminalMinimized(entry,runId,minimized){
  if(minimized===entry.minimized.includes(runId)||minimized&&!terminalArea(entry,runId))return false;
  entry.minimized=minimized?[...entry.minimized,runId]:entry.minimized.filter(id=>id!==runId);
  if(minimized&&entry.zoomed===runId)entry.zoomed=null;
  saveTerminalLayout(entry);return true;
}
const terminalDockFull=(entry,area,runId)=>area!=='center'&&terminalArea(entry,runId)!==area&&splitLayout.ids(entry.dock?.[area]).length>=terminalDockLimit;
// A terminal that leaves its place is no longer minimized or in full view: moved elsewhere, it shows there.
function forgetTerminalPlace(entry,runId){
  for(const area of workspaceAreas(entry))setTerminalAreaTree(entry,area,splitLayout.remove(terminalAreaTree(entry,area),runId));
  entry.minimized=entry.minimized.filter(id=>id!==runId);if(entry.zoomed===runId)entry.zoomed=null;
}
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
// Copy only new panes. Parsing clones the splits and their sizes so neither workspace can resize the other.
function appendProjectLayout(entry,source,ids){
  const seen=new Set(placedTerminals(source).filter(id=>!ids.includes(id)));
  const copy=area=>splitLayout.parse(terminalAreaTree(source,area),seen);
  const row=splitLayout.normalize({dir:'row',children:[copy('left'),copy('center'),copy('right')]});
  const group=splitLayout.normalize({dir:'column',children:[row,copy('bottom'),splitLayout.grid(ids.filter(id=>!seen.has(id)))]});
  entry.layout=splitLayout.normalize({dir:'row',children:[entry.layout,group]});
  entry.zoomed=null;
}
/** Exchanges two terminals, also across areas. */
function swapTerminals(entry,a,b){for(const area of workspaceAreas(entry))setTerminalAreaTree(entry,area,splitLayout.swap(terminalAreaTree(entry,area),a,b));saveTerminalLayout(entry);}
/**
 * A terminal that joins the workspace: beside placement.target (in that terminal's area) on placement.side, otherwise in the
 * stage beside its focused terminal, along that pane's longer side. A full dock side sends it to the stage. Full view ends, so
 * the new terminal is on screen.
 */
function insertTerminalPane(entry,runId,placement=null){
  if(terminalArea(entry,runId))return;
  entry.zoomed=null;
  const stage=splitLayout.ids(entry.layout);let anchor=placement?.target??(stage.includes(entry.selected)?entry.selected:stage.at(-1)||null),area=anchor&&terminalArea(entry,anchor)||'center';
  if(terminalDockFull(entry,area,runId)){area='center';anchor=stage.at(-1)||null;}
  setTerminalAreaTree(entry,area,splitLayout.insert(terminalAreaTree(entry,area),runId,anchor,placement?.side||terminalSplitSide(entry,anchor)));
}
function saveTerminalLayout(entry){
  const write=(key,value)=>{try{if(value==='null')localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{/* Storage may be disabled; the layout then lasts for this page. */}};
  const layout=JSON.stringify(entry.layout);if(entry.savedLayout!==layout){entry.savedLayout=layout;write(entry.storageKey,layout);}
  const minimized=JSON.stringify(entry.minimized.length?entry.minimized:null);
  if(entry.savedMinimized!==minimized){entry.savedMinimized=minimized;write(terminalMinimizedKey(entry.storageKey),minimized);}
  if(!entry.dock)return;
  const dock=JSON.stringify(dockedTerminals(entry).length||Object.entries(entry.dock.size).some(([side,size])=>size!==terminalDockSizes[side])?entry.dock:null);
  if(entry.savedDock!==dock){entry.savedDock=dock;write(entry.dockKey,dock);}
}
function loadTerminalLayout(key){try{return splitLayout.parse(JSON.parse(localStorage.getItem(key)||'null'));}catch{return null;}}
/** The minimized terminals saved under a workspace's layout key, in the order they were minimized. */
function loadTerminalMinimized(key){
  let saved=null;try{saved=JSON.parse(localStorage.getItem(terminalMinimizedKey(key))||'null');}catch{saved=null;}
  return Array.isArray(saved)?[...new Set(saved.filter(runId=>typeof runId==='string'))]:[];
}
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
  entry.minimized=entry.minimized.filter(runId=>terminalArea(entry,runId));
  const missing=ids.filter(runId=>!terminalArea(entry,runId));
  if(!placedTerminals(entry).length&&missing.length>1)entry.layout=splitLayout.grid(missing);
  else for(const runId of missing)insertTerminalPane(entry,runId);
  saveTerminalLayout(entry);
}
function terminalSplitSide(entry,target){
  const pane=target&&entry.views.get(target)?.pane,box=(pane?.isConnected?pane:entry.element.querySelector('[data-terminal-stage]')).getBoundingClientRect();
  return box.height>box.width*.8?'bottom':'right';
}
