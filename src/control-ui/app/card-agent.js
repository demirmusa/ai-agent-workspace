'use strict';
// The agent chip on a card opens a small popup to pick the provider and model; locked tasks keep the plain label and open the task.
function cardAgentLock(item){const active=activeRun(runById(item.currentRunId));return infoLocks(item,active).execution||(taskProvider(item)==='command'?globalThis.AIWSI18n.text('Komut görevleri görev ayrıntılarından düzenlenir.'):'');}
function cardAgentChip(item,run){const t=globalThis.AIWSI18n.text,level=item.reasoningEffort,content=`${providerIcon(taskProvider(item))}<span class="provider-label">${esc(taskCardLabel(item,run))}</span>${level?`<span class="card-agent-level" role="img" aria-label="${esc(`${t('Düşünme seviyesi')}: ${reasoningLabel(level)}`)}" title="${esc(`${t('Düşünme seviyesi')}: ${reasoningLabel(level)}`)}">${reasoningIcon}</span>`:''}`;if(organizeLocked(item)||cardAgentLock(item))return `<span class="provider">${content}</span>`;return `<button type="button" class="provider card-agent-button" data-card-agent="${esc(item.id)}" title="${esc(t('Agent, sağlayıcı, model ve düşünme seviyesini seç'))}" aria-haspopup="menu" aria-expanded="false">${content}<span class="card-agent-chevron" aria-hidden="true">${window.AIWSUI.icon('chevron')}</span></button>`;}
// The card chip opens the shared picker; the choice is saved once when the panel closes.
function cardAgentPopup(id,anchor){
  const item=state.tasks.find(value=>value.id===id);if(!item||organizeLocked(item))return;
  const lock=cardAgentLock(item);if(lock){toast(lock);return;}
  const t=globalThis.AIWSI18n.text,existing=document.querySelector('.card-agent-picker');
  if(existing){const same=existing.dataset.task===id;agentPickers.get(existing)?.close();existing.remove();if(same)return;}
  const initial={provider:item.providerOverride||((item.currentRunId||item.externalHistory||item.historyResume)?item.provider:''),model:item.model||'',reasoningEffort:item.reasoningEffort||''};
  const host=document.createElement('div');host.className='card-agent-picker';host.dataset.task=id;
  host.innerHTML=agentPickerMarkup(initial,{id:'card-agent',trigger:false,command:false,custom:false,inherit:`${t('Varsayılan')} · ${providers[defaultProvider()]}`});
  document.body.append(host);
  const picker=mountAgentPicker(host,{id:'card-agent',anchor,onClose:async values=>{
    // The shared popup rule fades the hidden menu out; the host leaves once that transition ends. Dropping its task lets the chip reopen meanwhile.
    delete host.dataset.task;anchor.setAttribute('aria-expanded','false');
    window.AIWSUI.motion.dismiss(host.querySelector('.popup-menu'),()=>host.remove());
    if(Object.keys(initial).every(key=>initial[key]===values[key]))return;
    try{await api(`/tasks/${item.id}`,'PATCH',{provider:values.provider||null,model:values.model||null,reasoningEffort:values.reasoningEffort||null,command:null});toast(t('Sağlayıcı seçimi kaydedildi'));}
    catch(error){toast(error.message||String(error));}
  }});
  picker.open();
}
document.addEventListener('click',event=>{const target=event.target.closest('button[data-card-agent]');if(!target)return;event.preventDefault();cardAgentPopup(target.dataset.cardAgent,target);});
