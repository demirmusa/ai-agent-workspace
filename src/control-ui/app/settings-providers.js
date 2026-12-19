'use strict';
// The providers tab of work and project settings: its markup and the provider and custom provider actions.
function providersSettingsMarkup(values,project=false){
  const t=globalThis.AIWSI18n.text,description=t('Kullandığın sağlayıcıları tek tek ekle. Eklenmeyen sağlayıcılar görev, agent ve iş akışı seçicilerinde ve token ve kota kullanımında görünmez. Kurulu CLI araçları, yapılandırma klasörleri ve yerel oturum geçmişi otomatik bulunur.');
  const actions=`${project?`<button type="button" class="button small ghost" id="project-providers-inherit">${esc(t('Genel sağlayıcı ayarlarına dön'))}</button>`:''}<button type="button" class="button small" id="detect-providers"><span class="button-glyph" aria-hidden="true">↻</span> ${esc(t('Yeniden tara'))}</button>`;
  return settingsPanelHeader(esc(t('Sağlayıcılar')),esc(project?`${description} ${projectSectionMeta().descriptions.providers}`:description),actions)+settingsSubtabsMarkup(project?'project-providers':'work-providers',t('Sağlayıcı ayar bölümleri'),[
    {id:'providers',label:t('Sağlayıcılar'),body:`<div class="settings-subpanel-actions"><button type="button" class="button small" id="add-provider" aria-haspopup="menu" ${providersToAdd(values).length?'':`disabled title="${esc(t('Tüm sağlayıcılar eklendi.'))}"`}>+ ${esc(t('Sağlayıcı ekle'))}</button></div><p class="provider-detect-summary" id="provider-detect-summary" role="status" aria-live="polite"></p><div class="provider-grid">${values.addedProviders.map(provider=>builtinProviderCard(provider,values)).join('')}</div>`},
    ...(project?[]:[{id:'accounts',label:t('Hesaplar'),body:providerAccountsSectionMarkup()}]),
    {id:'custom',label:t('Özel sağlayıcılar'),description:t('Kendi CLI aracını ekle. Görev ve agent formlarında sağlayıcı olarak seçilebilir; komut sağlayıcısı gibi çalışır.'),body:`<div class="settings-subpanel-actions"><button type="button" class="button small" id="add-custom-provider">+ ${esc(t('Özel sağlayıcı ekle'))}</button></div><div class="provider-grid">${values.customProviders.map(customProviderCard).join('')||`<p class="settings-empty">${esc(t('Henüz özel sağlayıcı yok.'))}</p>`}</div>`}]);
}
/** Built-in providers the Add provider menu offers: the ones not added yet, in registry order. */
const providersToAdd=values=>configurableProviders.filter(provider=>!values.addedProviders.includes(provider));
/** Adding or removing a provider edits the draft; its card appears or goes, and the change is saved with the other settings. */
function setProviderAdded(provider,added){
  const draft=editSettings();draft.addedProviders=configurableProviders.filter(id=>id===provider?added:draft.addedProviders.includes(id));renderProviderEditor();
  $(added?`#provider-remove-${provider}`:'#add-provider')?.focus();
}
function openAddProviderMenu(button){
  const rect=button.getBoundingClientRect();
  window.AIWSFiles.showMenu(rect.left,rect.bottom+4,providersToAdd(settingsValues()).map(provider=>({label:providers[provider],run:()=>setProviderAdded(provider,true)})),button);
}
document.addEventListener('click',event=>{
  const target=event.target.closest('#settings-page button,#settings-panel-providers button');if(!target)return;
  if(target.id==='detect-providers'){void detectProviders(true);return;}
  if(target.id==='add-provider'){openAddProviderMenu(target);return;}
  if(target.dataset.providerRemove){setProviderAdded(target.dataset.providerRemove,false);return;}
  if(target.id==='project-providers-inherit'){const view=projectProviderEditor();view.providerDraft=settingsSnapshot();view.providerDraft.modelAutoMerge={};view.providerDraft.defaultProviderInherited=true;view.providerReset=true;view.providerGlobalBaseline=providerSettingsFromValues(settingsSnapshot());view.dirty=true;view.status='dirty';updateProjectSettingsState(view);renderProviderEditor();return;}
  if(target.dataset.providerDefault){const draft=editSettings();draft.defaultProvider=target.dataset.providerDefault;if(projectProviderEditor())draft.defaultProviderInherited=false;renderProviderEditor();$(`#provider-default-${target.dataset.providerDefault}`)?.focus();return;}
  if(target.id==='add-custom-provider'){const draft=editSettings();draft.customProviders.push({id:'',name:'',executable:'',args:'',enabled:true});renderProviderEditor();$(`#custom-provider-${draft.customProviders.length-1}-name`)?.focus();return;}
  if(target.dataset.customRemove!==undefined){editSettings().customProviders.splice(Number(target.dataset.customRemove),1);renderProviderEditor();$('#add-custom-provider')?.focus();}
});
