'use strict';
// Moving terminal panes by their headers: within an area, between the stage and the dock sides, or onto the dock guides.
// Where a dragged pane lands: a dock guide, the edge band of a shown area (along that whole area), or a side or the middle
// (swap) of another pane.
function terminalDropTarget(entry,source,x,y){
  const guide=entry.dock&&terminalDockGuideAt(entry,source,x,y);if(guide)return guide;
  for(const area of workspaceAreas(entry)){
    const stage=entry.stages[area];if(!stage.isConnected||stage.closest('[hidden]'))continue;
    const bounds=stage.getBoundingClientRect();if(!splitLayout.inside(bounds,x,y))continue;
    const edge=splitLayout.edgeDrop(bounds,x,y);if(edge)return {...edge,area,target:null};
    const pane=document.elementFromPoint(x,y)?.closest?.('[data-terminal-pane]'),target=pane?.dataset.terminalPane;
    if(!pane||!stage.contains(pane)||target===source)return null;
    return {...splitLayout.paneDrop(pane.getBoundingClientRect(),x,y),area,target};
  }
  return null;
}
function startTerminalDrag(entry,event){
  const head=event.target.closest('.terminal-pane-head'),source=head?.closest('[data-terminal-pane]')?.dataset.terminalPane;
  // A lone terminal can still move to a dock side; without one there is nowhere to go. A terminal in full view stays put.
  if(!source||entry.zoomed||entry.items.length<2&&!entry.dock||event.target.closest('.terminal-pane-close,.terminal-rename'))return;
  splitLayout.startDrag(event,{
    target:(x,y)=>terminalDropTarget(entry,source,x,y),
    onStart:()=>{entry.views.get(source)?.pane.classList.add('drag-source');if(entry.dock)showTerminalDockGuides(entry,source);},
    onFinish:()=>{entry.views.get(source)?.pane.classList.remove('drag-source');hideTerminalDockGuides();},
    onDrop:drop=>{
      if(!entry.items.some(run=>run.id===source))return;
      if(drop.side==='center'&&drop.target)swapTerminals(entry,source,drop.target);
      else if(!placeTerminal(entry,source,drop.area,drop.target,drop.side))return;
      selectTerminal(entry,source,{focus:true});
    }
  });
}
