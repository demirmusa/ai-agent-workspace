'use strict';
// The providers tab of work and project settings: the added built-in and custom providers, adding and removing them.
function providersSettingsMarkup(values,project=false){
  const t=globalThis.AIWSI18n.text,description=t('Kullandığın sağlayıcıları tek tek ekle. Eklenmeyen sağlayıcılar görev, agent ve iş akışı seçicilerinde ve token ve kota kullanımında görünmez. Kurulu CLI araçları, yapılandırma klasörleri ve yerel oturum geçmişi otomatik bulunur.');
  const actions=`${project?`<button type="button" class="button small ghost" id="project-providers-inherit">${esc(t('Genel sağlayıcı ayarlarına dön'))}</button>`:''}<button type="button" class="button small" id="detect-providers"><span class="button-glyph" aria-hidden="true">↻</span> ${esc(t('Yeniden tara'))}</button>`;
  return settingsPanelHeader(esc(t('Sağlayıcılar')),esc(project?`${description} ${projectSectionMeta().descriptions.providers}`:description),actions)+settingsSubtabsMarkup(project?'project-providers':'work-providers',t('Sağlayıcı ayar bölümleri'),[
    {id:'providers',label:t('Sağlayıcılar'),body:`<div class="settings-subpanel-actions"><button type="button" class="button small" id="add-provider" aria-haspopup="menu">+ ${esc(t('Sağlayıcı ekle'))}</button></div><p class="provider-detect-summary" id="provider-detect-summary" role="status" aria-live="polite"></p><div class="provider-grid">${configurableProviders.filter(provider=>values.addedProviders.includes(provider)).map(provider=>builtinProviderCard(provider,values)).join('')}${values.customProviders.map((item,index)=>!item.id||values.addedProviders.includes(item.id)?customProviderCard(item,index):'').join('')}</div>`},
    ...(project?[]:[{id:'accounts',label:t('Hesaplar'),body:providerAccountsSectionMarkup()}])]);
}
/** What the Add provider menu offers: built-in providers not added yet, in registry order, then custom providers not added yet. */
const providersToAdd=values=>[...configurableProviders.filter(provider=>!values.addedProviders.includes(provider)).map(id=>({id,label:providers[id]})),...values.customProviders.filter(item=>item.id&&!values.addedProviders.includes(item.id)).map(item=>({id:item.id,label:`${item.name}${globalThis.AIWSI18n.text(' · özel')}`}))];
/** Adding or removing a provider edits the draft; its card appears or goes, and the change is saved with the other settings. */
function setProviderAdded(provider,added){
  const draft=editSettings();draft.addedProviders=[...configurableProviders,...draft.customProviders.map(item=>item.id).filter(Boolean)].filter(id=>id===provider?added:draft.addedProviders.includes(id));renderProviderEditor();
  $(added?`[data-provider-remove="${CSS.escape(provider)}"]`:'#add-provider')?.focus();
}
/** A new custom provider is defined and added at once; saving gives it its ID. */
function addCustomProvider(){const draft=editSettings();draft.customProviders.push({id:'',name:'',executable:'',args:''});renderProviderEditor();$(`#custom-provider-${draft.customProviders.length-1}-name`)?.focus();}
/** Deleting a custom provider drops its definition and takes it off the added list. */
function deleteCustomProvider(index){const draft=editSettings(),[item]=draft.customProviders.splice(index,1);draft.addedProviders=draft.addedProviders.filter(id=>id!==item?.id);renderProviderEditor();$('#add-provider')?.focus();}
function openAddProviderMenu(button){
  const rect=button.getBoundingClientRect(),items=providersToAdd(settingsValues()).map(item=>({label:item.label,run:()=>setProviderAdded(item.id,true)}));
  window.AIWSFiles.showMenu(rect.left,rect.bottom+4,[...items,...(items.length?['-']:[]),{label:globalThis.AIWSI18n.text('Yeni özel sağlayıcı…'),run:addCustomProvider}],button);
}
document.addEventListener('click',event=>{
  const target=event.target.closest('#settings-page button,#settings-panel-providers button');if(!target)return;
  if(target.id==='detect-providers'){void detectProviders(true);return;}
  if(target.id==='add-provider'){openAddProviderMenu(target);return;}
  if(target.dataset.providerRemove){setProviderAdded(target.dataset.providerRemove,false);return;}
  if(target.id==='project-providers-inherit'){const view=projectProviderEditor();view.providerDraft=settingsSnapshot();view.providerDraft.modelAutoMerge={};view.providerDraft.defaultProviderInherited=true;view.providerReset=true;view.providerGlobalBaseline=providerSettingsFromValues(settingsSnapshot());view.dirty=true;view.status='dirty';updateProjectSettingsState(view);renderProviderEditor();return;}
  if(target.dataset.providerDefault){const draft=editSettings();draft.defaultProvider=target.dataset.providerDefault;if(projectProviderEditor())draft.defaultProviderInherited=false;renderProviderEditor();$(`#provider-default-${target.dataset.providerDefault}`)?.focus();return;}
  if(target.dataset.customDelete!==undefined)deleteCustomProvider(Number(target.dataset.customDelete));
});
