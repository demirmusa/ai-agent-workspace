'use strict';
// Width and resizing of the left sidebar: pointer drag, keyboard arrows, double-click reset, and localStorage persistence.
const sidebarWidthKey='aiws.sidebar-width';
const sidebarWidthLimits={min:180,max:480,default:232,compactDefault:200,compactViewport:1100,mobileViewport:760,viewportShare:.4};
function readSavedSidebarWidth(){
  try{const value=Number(localStorage.getItem(sidebarWidthKey));return Number.isFinite(value)&&value>0?value:null;}catch{return null;}
}
let sidebarWidth=readSavedSidebarWidth(),sidebarDrag=null,sidebarAppliedWidth='';
function sidebarWidthBounds(){
  const viewport=window.innerWidth||0;
  const max=viewport>0?Math.max(sidebarWidthLimits.min,Math.min(sidebarWidthLimits.max,Math.round(viewport*sidebarWidthLimits.viewportShare))):sidebarWidthLimits.max;
  return {min:sidebarWidthLimits.min,max,mobile:viewport>0&&viewport<=sidebarWidthLimits.mobileViewport};
}
function defaultSidebarWidth(){
  return window.innerWidth>0&&window.innerWidth<=sidebarWidthLimits.compactViewport?sidebarWidthLimits.compactDefault:sidebarWidthLimits.default;
}
function saveSidebarWidth(width){
  try{if(width===null)localStorage.removeItem(sidebarWidthKey);else localStorage.setItem(sidebarWidthKey,String(Math.round(width)));}catch{/* Storage may be disabled. */}
}
function applySidebarWidth(nextWidth,save=false){
  const bounds=sidebarWidthBounds(),shell=$('.app-shell'),handle=$('#sidebar-resizer'),collapsed=Boolean(shell?.classList.contains('sidebar-collapsed'));
  if(nextWidth===null){
    sidebarWidth=null;
    document.documentElement.style.removeProperty('--sidebar-width');
    if(save)saveSidebarWidth(null);
  }else if(nextWidth!==undefined){
    const clamped=Math.round(Math.min(bounds.max,Math.max(bounds.min,nextWidth)));
    sidebarWidth=clamped;
    document.documentElement.style.setProperty('--sidebar-width',`${clamped}px`);
    if(save)saveSidebarWidth(clamped);
  }else if(sidebarWidth!==null){
    const clamped=Math.round(Math.min(bounds.max,Math.max(bounds.min,sidebarWidth)));
    document.documentElement.style.setProperty('--sidebar-width',`${clamped}px`);
  }
  const applied=document.documentElement.style.getPropertyValue('--sidebar-width');
  const current=sidebarWidth!==null?Math.round(Math.min(bounds.max,Math.max(bounds.min,sidebarWidth))):defaultSidebarWidth();
  if(handle){
    handle.hidden=collapsed||bounds.mobile;
    handle.setAttribute('aria-valuemin',String(bounds.min));
    handle.setAttribute('aria-valuemax',String(bounds.max));
    handle.setAttribute('aria-valuenow',String(current));
    handle.setAttribute('aria-valuetext',globalThis.AIWSI18n.template`${current} piksel`);
  }
  const changed=applied!==sidebarAppliedWidth;sidebarAppliedWidth=applied;
  if(changed){
    applyDetailWidth();
    if(typeof placeTerminalDock==='function')placeTerminalDock();
  }
  return current;
}
function finishSidebarResize(){
  if(!sidebarDrag)return;
  const {pointerId,moved}=sidebarDrag;sidebarDrag=null;
  document.documentElement.classList.remove('resizing-sidebar');
  try{$('#sidebar-resizer')?.releasePointerCapture?.(pointerId);}catch{/* Capture may already have ended. */}
  if(moved&&sidebarWidth!==null)saveSidebarWidth(sidebarWidth);
}
const sidebarResizeHandle=$('#sidebar-resizer');
if(sidebarResizeHandle){
  sidebarResizeHandle.addEventListener('pointerdown',event=>{
    if(event.button!==0||sidebarResizeHandle.hidden||$('.app-shell').classList.contains('sidebar-collapsed'))return;
    event.preventDefault();finishSidebarResize();
    const measured=$('#main-sidebar')?.getBoundingClientRect().width||0;
    const startWidth=measured>0?measured:applySidebarWidth();
    sidebarDrag={pointerId:event.pointerId,startX:event.clientX,startWidth,moved:false};
    sidebarResizeHandle.focus({preventScroll:true});
    document.documentElement.classList.add('resizing-sidebar');
    try{sidebarResizeHandle.setPointerCapture?.(event.pointerId);}catch{/* Document listeners also support hosts without pointer capture. */}
  });
  sidebarResizeHandle.addEventListener('lostpointercapture',finishSidebarResize);
  sidebarResizeHandle.addEventListener('dblclick',event=>{
    if(sidebarResizeHandle.hidden)return;
    event.preventDefault();finishSidebarResize();applySidebarWidth(null,true);
  });
  sidebarResizeHandle.addEventListener('keydown',event=>{
    if(sidebarResizeHandle.hidden||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    event.preventDefault();
    const bounds=sidebarWidthBounds(),width=applySidebarWidth(),step=event.shiftKey?48:16;
    const next=event.key==='Home'?bounds.min:event.key==='End'?bounds.max:width+(event.key==='ArrowRight'?step:-step);
    applySidebarWidth(next,true);
  });
}
document.addEventListener('pointermove',event=>{
  if(!sidebarDrag||event.pointerId!==sidebarDrag.pointerId)return;
  event.preventDefault();sidebarDrag.moved=true;
  applySidebarWidth(sidebarDrag.startWidth+event.clientX-sidebarDrag.startX,false);
});
document.addEventListener('pointerup',event=>{if(event.pointerId===sidebarDrag?.pointerId)finishSidebarResize();});
document.addEventListener('pointercancel',event=>{if(event.pointerId===sidebarDrag?.pointerId)finishSidebarResize();});
window.addEventListener('blur',finishSidebarResize);
window.addEventListener('pagehide',finishSidebarResize);
window.addEventListener('resize',()=>{finishSidebarResize();applySidebarWidth();});
applySidebarWidth();
