'use strict';
// The status columns of a project board: which statuses each column gathers, the card order in it, and its header actions.
const columns = [{id:'backlog',name:globalThis.AIWSI18n.text('Bekleyen'),statuses:['backlog']},{id:'ready',name:globalThis.AIWSI18n.text('Hazır'),statuses:['ready']},{id:'running',name:globalThis.AIWSI18n.text('Çalışma'),statuses:['running','paused']},{id:'needs',name:globalThis.AIWSI18n.text('Seni bekliyor'),statuses:['waiting','failed'],drop:false},{id:'review',name:globalThis.AIWSI18n.text('İnceleme'),statuses:['review']},{id:'done',name:globalThis.AIWSI18n.text('Tamamlandı'),statuses:['completing','done','cancelled']}];
// Ready cards run top to bottom; the server dispatches in this same order (readyQueue in service/common.ts):
// a task's priority rises to the highest priority of the unfinished tasks waiting on it, manually placed cards keep their
// positions and an unplaced card goes ahead of the first placed card with a lower priority.
function effectivePriorities(all){
  const dependents=new Map(),result=new Map(),visiting=new Set();
  for(const task of all){
    if(task.archivedAt||['done','cancelled'].includes(task.status))continue;
    for(const id of task.dependsOn||[]){
      let list=dependents.get(id);if(!list)dependents.set(id,list=[]);
      list.push(task);
    }
  }
  const resolve=task=>{if(result.has(task.id))return result.get(task.id);if(visiting.has(task.id))return task.priority;visiting.add(task.id);let value=task.priority;for(const dependent of dependents.get(task.id)||[])value=Math.max(value,resolve(dependent));visiting.delete(task.id);result.set(task.id,value);return value;};
  all.forEach(resolve);return result;
}
function readyQueue(items){
  if(items.length<2)return items;
  const priorities=derived('priorities',stateVersion,()=>effectivePriorities(state.tasks)),priority=task=>priorities.get(task.id)??task.priority,ordered=[];
  const placed=items.filter(task=>task.queueOrder!=null).sort((a,b)=>a.queueOrder-b.queueOrder||a.createdAt.localeCompare(b.createdAt));
  const unplaced=items.filter(task=>task.queueOrder==null).sort((a,b)=>priority(b)-priority(a)||a.createdAt.localeCompare(b.createdAt));
  let cursor=0;
  for(const task of placed){while(cursor<unplaced.length&&priority(unplaced[cursor])>priority(task))ordered.push(unplaced[cursor++]);ordered.push(task);}
  return ordered.concat(unplaced.slice(cursor));
}
// Other columns list cards in the order they entered the status: the newest sits at the bottom.
const enteredOrder=items=>[...items].sort((a,b)=>(Date.parse(a.updatedAt)||0)-(Date.parse(b.updatedAt)||0));
const completedOrder=items=>enteredOrder(items).reverse();
// Backlog cards keep the order they were created in (createdOrder); its pages are read newest first, so older ones join at the top.
const columnCards=(column,items)=>column.id==='ready'?readyQueue(items):column.id==='backlog'?createdOrder(items):column.id==='done'?completedOrder(items):enteredOrder(items);
// Columns whose statuses the live state leaves out show their tasks a page at a time (app/task-pages.js): the count adds
// the tasks not read yet, and the end of the column offers the next page; in the archive the done column offers the archive's.
function boardColumnHtml(column,items,pages,windows){
  const cards=columnCards(column,items.filter(item=>column.statuses.includes(item.status))),canCreate=['backlog','ready'].includes(column.id),name=esc(column.name),page=pages[column.id],more=page?[column.id,page]:column.id==='done'&&pages.archive?['archive',pages.archive]:null;
  // A filtered column says at once that nothing it holds matches, with a loading line while the server's matches are read.
  const empty=!cards.length?(boardFiltered()?`<div class="empty-column">${boardNoMatchesHtml()}</div>${taskPageStatus(more?.[1])}`:taskPageStatus(more?.[1])||globalThis.AIWSI18n.text('<div class="empty-column">Henüz görev yok</div>')):'';
  return globalThis.AIWSI18n.template`<section class="column${organizeRunning(projectId)&&canCreate?' organizing':''}" data-board-column="${column.id}"${column.drop===false?'':` data-drop-status="${column.id}"`} data-drop-states="${column.statuses.join(' ')}" aria-label="${name}"><div class="column-header"><button type="button" class="column-select" data-select-column aria-pressed="false" aria-label="${name} sütunundaki tüm görevleri seç"><span class="column-dot ${column.id}"></span>${name}<span class="column-count">${columnTaskCount(cards.length,page)}</span></button>${column.id==='backlog'?organizeButton():''}${canCreate?globalThis.AIWSI18n.template`<button class="icon-button" data-new-status="${column.id}" aria-label="${name} durumunda görev oluştur">+</button>`:''}</div>${column.id==='backlog'?organizeBanner():''}${taskRows(cards,card,windows)}${empty}${more?loadMoreTasksButton(...more):''}${canCreate?globalThis.AIWSI18n.template`<button class="add-card" data-new-status="${column.id}">+ Görev ekle</button>`:''}</section>`;
}
function renderBoardColumns(items,windows){
  // "Seni bekliyor" is always shown; auto-merge projects skip review, so that column drops unless a task still sits there.
  const autoMerge=project()?.autoMerge,visibleColumns=columns.filter(column=>column.id!=='review'||!autoMerge||items.some(item=>column.statuses.includes(item.status)));
  const pages=boardTaskPages();setHtml($('#board'),visibleColumns.map(column=>boardColumnHtml(column,items,pages,windows)).join(''));
}
document.addEventListener('click',event=>{const target=event.target.closest('button[data-new-status]');if(target&&['backlog','ready'].includes(target.dataset.newStatus))taskModal(false,target.dataset.newStatus);});
