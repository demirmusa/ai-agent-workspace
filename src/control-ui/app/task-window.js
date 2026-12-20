'use strict';
// Each large column (or list) owns its visible rows. The marker and its WeakMap entry
// disappear with the page. Small groups still render as one block of markup.
const taskWindows=new WeakMap();
function taskRows(items,render,windows){
  if(items.length<80)return items.map(render).join('');
  const slot=windows.push({items,render})-1;
  const tag=render===taskListRow?'tr':'div';
  return '<'+tag+' hidden data-task-window="'+slot+'"></'+tag+'>';
}
// The sums of measured deviations from a typical row form a Fenwick tree.
// Both adjusting a height and locating a scroll offset take logarithmic work.
function taskRowSizes(count,estimate){
  const deltas=new Float64Array(count+1);
  const top=index=>{
    let sum=index*estimate;
    for(let i=index;i>0;i-=i&-i)sum+=deltas[i];
    return sum;
  };
  function indexAt(offset){
    let index=0;
    for(let step=2**Math.floor(Math.log2(count));step;step>>=1){
      const next=index+step;
      if(next<count&&offset>=step*estimate+deltas[next]){
        offset-=step*estimate+deltas[next];index=next;
      }
    }
    return index;
  }
  function measure(index,size){
    const delta=size-(top(index+1)-top(index));
    if(Math.abs(delta)<0.5)return false;
    for(let i=index+1;i<=count;i+=i&-i)deltas[i]+=delta;
    return true;
  }
  return {top,indexAt,measure};
}
function mountTaskWindows(board,windows){
  if(!windows.length)return;
  for(const slot of board.querySelectorAll('[data-task-window]')){
    const {items,render}=windows[Number(slot.dataset.taskWindow)],table=slot.closest('table');
    const root=table?board:slot.parentElement,old=taskWindows.get(slot);
    const same=old&&old.items.length===items.length&&old.items.every((item,i)=>item.id===items[i].id);
    const gap=table?0:parseFloat(getComputedStyle(root).rowGap)||0;
    const sizes=same?old.sizes:taskRowSizes(items.length,(table?38:125)+gap);
    const entry={items,render,table,root,slot,gap,sizes,context:boardScrollContext,rows:old?.rows||new Map(),spacers:old?.spacers||[]};
    if(old&&entry.context!==old.context)root.scrollTop=0;
    taskWindows.set(slot,entry);
    table?.setAttribute('aria-rowcount',String(items.length+1));
    drawTaskWindow(entry,true);
  }
}
function taskSpacer(entry){
  const spacer=document.createElement(entry.table?'tr':'div');
  if(entry.table){
    const cell=document.createElement('td');
    cell.colSpan=entry.table.querySelectorAll('th').length;spacer.append(cell);
  }
  spacer.className='task-window-space';spacer.setAttribute('aria-hidden','true');
  return spacer;
}
function drawTaskWindow(entry,refresh=false){
  const {items,slot,root,sizes,table,gap}=entry;
  if(!slot.isConnected||taskWindows.get(slot)!==entry)return;
  const origin=table?table.tHead?.offsetHeight||0:root.querySelector('.column-header')?.offsetHeight||0;
  const y=Math.max(0,root.scrollTop-origin),height=root.clientHeight||640,over=5;
  entry.anchor=sizes.indexAt(y);
  const first=Math.max(0,entry.anchor-over),end=Math.min(items.length,sizes.indexAt(y+height)+over+1);
  if(!refresh&&first===entry.first&&end===entry.end)return;
  entry.first=first;entry.end=end;
  // Keep the ends in the natural tab order and never detach the focus or native drag source while scrolling.
  const wanted=new Set([0,items.length-1]),focused=document.activeElement?.closest?.('[data-window-index]');
  for(let i=first;i<end;i++)wanted.add(i);
  for(const node of [focused,boardDragSource])if(node&&slot.parentElement===node.parentElement){
    const index=refresh?items.findIndex(item=>item.id===node.dataset.openTask):Number(node.dataset.windowIndex);
    if(index>=0)wanted.add(index);
  }
  const next=new Map(),parts=[];
  let from=0,spaces=0;
  for(const i of [...wanted].sort((a,b)=>a-b)){
    if(i>from){
      const space=entry.spacers[spaces++]||taskSpacer(entry);
      space.style.height=Math.max(0,sizes.top(i)-sizes.top(from)-gap)+'px';
      parts.push(space);
    }
    const item=items[i],prior=entry.rows.get(item.id);
    const html=refresh||!prior?entry.render(item):prior.html;
    let node=prior?.node;
    if(!node||html!==prior.html){
      const template=document.createElement('template');template.innerHTML=html;
      node=template.content.firstElementChild;
      syncBoardCard(node);
      if(draggedIds.includes(item.id))node.classList.add('dragging');
      taskWindowSizer?.observe(node);
    }
    node.dataset.windowIndex=String(i);
    if(table)node.setAttribute('aria-rowindex',String(i+2));
    next.set(item.id,{node,html});parts.push(node);from=i+1;
  }
  for(const [id,{node}] of entry.rows)if(next.get(id)?.node!==node){taskWindowSizer?.unobserve(node);node.remove();}
  for(const space of entry.spacers.slice(spaces))space.remove();
  let previous=slot;
  for(const part of parts){
    if(previous.nextElementSibling===dropPlaceholder)previous=dropPlaceholder;
    if(previous.nextElementSibling!==part)previous.after(part);
    previous=part;
  }
  entry.rows=next;entry.spacers=parts.filter(part=>part.classList.contains('task-window-space'));
  if(focused&&!focused.isConnected)next.get(focused.dataset.openTask)?.node.focus({preventScroll:true});
  if(!table)refreshRunTimers(root);
}
// Reported sizes include long titles, plugin badges and expanded card contents.
const taskWindowSizer=typeof ResizeObserver==='function'?new ResizeObserver(changes=>{
  const dirty=new Map();
  for(const {target} of changes){
    if(!target.isConnected){taskWindowSizer.unobserve(target);continue;}
    const slot=target.parentElement.querySelector(':scope > [data-task-window]'),entry=taskWindows.get(slot);
    if(!entry)continue;
    const height=target.getBoundingClientRect().height;
    if(!height)continue;
    const index=Number(target.dataset.windowIndex),top=entry.sizes.top(entry.anchor);
    if(entry.sizes.measure(index,height+entry.gap)&&!dirty.has(entry))dirty.set(entry,top);
  }
  for(const [entry,before] of dirty){
    entry.root.scrollTop+=entry.sizes.top(entry.anchor)-before;
    scheduleTaskWindow(entry,true);
  }
}):null;
function scheduleTaskWindow(entry,measure=false){
  if(!entry)return;
  entry.measure||=measure;
  if(entry.frame)return;
  entry.frame=requestAnimationFrame(()=>{
    entry.frame=0;
    if(entry.measure){entry.measure=false;entry.first=-1;}
    drawTaskWindow(entry);
  });
}
const visibleTaskWindows=()=>document.querySelectorAll('#board [data-task-window]');
$('#board').addEventListener('scroll',event=>{
  const slot=event.target.querySelector(event.target.id==='board'?':scope > .task-list [data-task-window]':':scope > [data-task-window]');
  if(slot)scheduleTaskWindow(taskWindows.get(slot));
},true);
window.addEventListener('resize',()=>{for(const slot of visibleTaskWindows())scheduleTaskWindow(taskWindows.get(slot));});
function showTaskRow(id){
  const mounted=document.querySelector(`#board [data-open-task="${CSS.escape(id)}"]`);
  if(mounted)return mounted;
  for(const slot of visibleTaskWindows()){
    const entry=taskWindows.get(slot),index=entry.items.findIndex(item=>item.id===id);
    if(index<0)continue;
    entry.root.scrollTop=entry.sizes.top(index);
    drawTaskWindow(entry);
    return entry.rows.get(id)?.node;
  }
}
$('#board').addEventListener('keydown',event=>{
  if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||!['Tab','ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
  const row=event.target.closest('[data-window-index]');
  if(!row||row!==event.target)return;
  const entry=taskWindows.get(row.parentElement.querySelector(':scope > [data-task-window]'));
  const direction=event.key==='ArrowUp'||event.key==='End'||event.key==='Tab'&&event.shiftKey?-1:1;
  let index=event.key==='Home'?0:event.key==='End'?entry.items.length-1:Number(row.dataset.windowIndex)+direction;
  while(entry.items[index]&&organizeLocked(entry.items[index]))index+=direction;
  const next=entry.items[index];
  if(!next)return;
  event.preventDefault();showTaskRow(next.id)?.focus();
});
