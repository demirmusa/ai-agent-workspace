'use strict';
// The project settings page.
// Project settings are a page in the project's own tab. The form is built once and survives
// server pushes; it is rebuilt only when nobody is editing it and the saved values changed.
const projectSettingsSections=['general','providers','git','execution','tracking','danger'];
let projectSettingsSection=(()=>{try{const saved=localStorage.getItem('aiws.project-settings-section');return projectSettingsSections.includes(saved)?saved:'general';}catch{return 'general';}})(),projectSettingsView=null;
const projectSettingsSignature=item=>JSON.stringify([item.name,item.description,item.systemPrompt||'',item.repositoryPath,item.connection||null,connectionHosts().map(host=>host.id),window.AIWSPlugins.codeHostUiIds(),item.defaultBranch,item.autoMerge,item.taskMergeMode,item.useWorktree,item.mainBranch,item.maxConcurrent??null,item.agentHandoffMode||'fresh',item.providerSettings||null,state.resolvedProviderSettings?.[item.id]||state.settings]);
function renderProjectSettings(){
  const current=project();if(!current)return;const board=$('#board'),view=projectSettingsView,signature=projectSettingsSignature(current);board.className='board project-settings-board';
  const reusable=view?.projectId===current.id&&!view.rebuild&&(view.dirty||view.saving||view.signature===signature||view.form.contains(document.activeElement)&&document.activeElement.matches('input,textarea,select'));
  if(!reusable)buildProjectSettings(current);else if(view.page.parentElement!==board)board.replaceChildren(view.page);
  renderProjectLabels(current);renderProjectMilestones(current);renderRunScriptList(current);
  for(const host of connectionHosts())renderCodeHostStatus(current,host);
  window.AIWSUI.motion.enter(board,'.settings-panel[data-motion-key]:not([hidden])','data-motion-key');
}
/** A code host subtab's connection status card: the repository, the host plugin's own rows and the sync state. */
function renderCodeHostStatus(current,host){
  const card=$(`[data-code-host-status="${host.id}"]`,projectSettingsView?.page||document);if(!card)return;
  const t=globalThis.AIWSI18n.text,connection=projectConnection(current)?.host===host.id?current.connection:null,sync=connection?syncStatus(current):null,row=(label,value,extra='')=>`<div><dt>${esc(label)}</dt><dd${extra}>${esc(value)}</dd></div>`;
  setHtml($('[data-code-host-status-grid]',card),`<dl class="settings-status-grid">${row(t('Depo'),connection?`${host.name} · ${connection.repository}`:t('Yerel proje'))}${window.AIWSPlugins.connectionStatusRows(host.id,current).map(item=>row(item.label,item.value)).join('')}${row(t('Eşitleme durumu'),sync?sync.text:t('Görevler bu cihazda saklanıyor'),` class="${sync?.error?'is-error':''}" title="${esc(sync?.title||'')}"`)}</dl>`);
  $('[data-code-host-sync]',card).hidden=!connection;$('[data-code-host-download]',card).hidden=Boolean(current.general)||!host.capabilities.includes('workItems');
}
/** The status card above a code host's connection form, with its download and sync actions. */
function codeHostStatusCard(current,host){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,names={host:host.name,noun:host.workItemNoun||t('iş kaydı')},title=`project-settings-status-${host.id}`;
  return `<section class="settings-status-card" data-code-host-status="${esc(host.id)}" aria-labelledby="${title}"><header><strong id="${title}">${esc(t('Bağlantı durumu'))}</strong><div class="settings-status-actions"><button type="button" class="button small" data-code-host-download="${esc(host.id)}" title="${esc(f('{host} deposundaki, bu projede görevi olmayan tüm {noun} kayıtlarını görev olarak indirir. {host} tarafında hiçbir şey değişmez.',names))}">${esc(f('↓ Tüm {noun} kayıtlarını indir',names))}</button><button type="button" class="button small" data-code-host-sync="${esc(host.id)}" hidden>${esc(f('↻ {host} eşitle',names))}</button></div></header><div data-code-host-status-grid></div></section>`;
}
function buildProjectSettings(current){
  const previous=projectSettingsView?.projectId===current.id?projectSettingsView:null,focusId=previous?.form.contains(document.activeElement)?document.activeElement.id:'',sections=projectFormSections(current,'settings-');
  const {labels,icons,descriptions}=projectSectionMeta(current);
  const head=section=>settingsPanelHeader(esc(labels[section]),esc(descriptions[section])),sub=(id,body)=>({id,label:labels[id],description:descriptions[id],body}),card=html=>`<div class="settings-card">${html}</div>`;
  const body={general:head('general')+card(sections.general),providers:projectProvidersMarkup(current),
    execution:head('execution')+settingsSubtabsMarkup('project-execution',labels.execution,[sub('agents',card(sections.agents)),sub('scripts',runScriptsSection())]),
    git:head('git')+settingsSubtabsMarkup('project-git',labels.git,[sub('branch',card(sections.branch)),sub('worktree',card(sections.worktree)),...codeHostSubtabs(host=>codeHostSubtabDescription(host),{head:host=>codeHostStatusCard(current,host)})]),
    tracking:head('tracking')+settingsSubtabsMarkup('project-tracking',labels.tracking,[sub('labels',globalThis.AIWSI18n.template`<section class="project-labels" data-labels-editor><div class="project-labels-toolbar"><span id="project-labels-count" class="form-hint"></span><div id="project-labels-remote" class="project-labels-remote"></div></div><div id="project-labels-list" class="project-labels-list"></div><div class="project-label-form" data-label-new><input type="color" id="project-label-new-color" value="#0075ca" aria-label="Etiket rengi"><input id="project-label-new-name" maxlength="50" placeholder="Etiket adı" aria-label="Etiket adı" autocomplete="off"><input id="project-label-new-description" maxlength="100" placeholder="Açıklama (isteğe bağlı)" aria-label="Etiket açıklaması" autocomplete="off"><button type="button" class="button small primary" data-label-create>Etiket ekle</button></div></section>`),sub('milestones',globalThis.AIWSI18n.template`<section class="project-milestones" data-milestones-editor><div class="project-milestones-toolbar"><div class="view-tabs milestone-tabs" role="group" aria-label="Milestone durumu"><button type="button" class="view-tab active" data-milestone-tab="open" aria-pressed="true">Açık milestone’lar <span id="project-milestones-open-count"></span></button><button type="button" class="view-tab" data-milestone-tab="closed" aria-pressed="false">Kapalı milestone’lar <span id="project-milestones-closed-count"></span></button></div><div id="project-milestones-remote"></div></div><div id="project-milestones-list" class="project-milestones-list"></div><div class="milestone-form" data-milestone-new><input id="project-milestone-new-title" maxlength="255" placeholder="Milestone başlığı" aria-label="Milestone başlığı" autocomplete="off"><input type="date" id="project-milestone-new-due" aria-label="Son tarih"><textarea id="project-milestone-new-description" rows="2" maxlength="10000" placeholder="Açıklama (isteğe bağlı)" aria-label="Milestone açıklaması"></textarea><div class="milestone-form-actions"><button type="button" class="button small primary" data-milestone-create>Milestone ekle</button></div></div></section>`)]),
    danger:head('danger')+globalThis.AIWSI18n.template`<div class="danger-zone" data-tone="failed"><span class="danger-zone-mark" aria-hidden="true">${window.AIWSUI.icon('triangle')}</span><div><strong>Projeyi sil</strong><p>${esc(current.name)} projesi ve yerel görev kayıtları silinir. Devam eden çalışmaları önce durdur. ${projectDeleteNote(current)}</p></div><button type="button" class="button danger" data-action="delete-project">Projeyi sil</button></div>`};
  const page=document.createElement('section');page.className='project-settings';page.setAttribute('aria-label',globalThis.AIWSI18n.text('Proje ayarları'));
  page.innerHTML=globalThis.AIWSI18n.template`<form id="project-settings-form" class="project-settings-form" novalidate><div class="project-settings-layout"><nav class="settings-tabs" id="project-settings-tabs" role="tablist" aria-label="Proje ayarı bölümleri" aria-orientation="vertical"><span class="settings-tab-pill" aria-hidden="true"></span>${projectSettingsSections.map(section=>`<button type="button" class="settings-tab ${section==='danger'?'danger':''}" id="settings-tab-${section}" role="tab" data-settings-section="${section}" aria-controls="settings-panel-${section}" aria-selected="false" tabindex="-1"><span class="settings-tab-icon">${icons[section]}</span><span>${esc(labels[section])}</span></button>`).join('')}</nav><div class="settings-panels">${projectSettingsSections.map(section=>`<section class="settings-panel" id="settings-panel-${section}" role="tabpanel" data-settings-panel="${section}" data-motion-key="project-settings:${esc(current.id)}:${section}" aria-labelledby="settings-tab-${section}" hidden>${body[section]}</section>`).join('')}</div></div><footer class="settings-savebar" data-state=""><p class="form-error" role="alert"></p><span id="project-settings-save-state" class="save-state" role="status" aria-live="polite"></span><div class="settings-savebar-actions"><button type="button" class="button ghost" id="project-settings-reset">Değişiklikleri geri al</button><button type="submit" class="button primary" id="project-settings-save">Değişiklikleri kaydet</button></div></footer></form>`;
  const form=$('form',page),view={projectId:current.id,signature:projectSettingsSignature(current),page,form,providerDraft:null,providerGlobalBaseline:providerSettingsFromValues(settingsSnapshot()),dirty:false,saving:false,rebuild:false,status:previous?.status||'',error:''};projectSettingsView=view;
  $('#board').replaceChildren(page);
  // The labels and milestones pages save each change at once; their fields are not part of the settings form.
  const markDirty=event=>{if(view.saving||event?.target?.closest?.('[data-labels-editor],[data-milestones-editor]'))return;view.dirty=true;view.status='dirty';view.error='';updateProjectSettingsState(view);};form.addEventListener('input',markDirty);form.addEventListener('change',markDirty);
  $('#project-settings-tabs',page).onclick=event=>{const tab=event.target.closest('[data-settings-section]');if(tab)selectProjectSettingsSection(tab.dataset.settingsSection);};
  $('#project-settings-tabs',page).onkeydown=event=>{const next=window.AIWSUI.tabStep(event,projectSettingsSections,projectSettingsSection);if(next)selectProjectSettingsSection(next,true);};
  page.addEventListener('click',event=>{const sync=event.target.closest('[data-code-host-sync]'),download=event.target.closest('[data-code-host-download]');if(sync)void syncProject(sync);if(download)void downloadProjectWorkItems(download);});
  $('#project-settings-reset',page).onclick=()=>{view.providerDraft=null;view.rebuild=true;view.status='';renderProjectSettings();};
  form.onsubmit=async event=>{event.preventDefault();if(view.saving)return;
    const invalid=[...form.elements].find(element=>element.willValidate&&!element.checkValidity());if(invalid){selectProjectSettingsSection(invalid.closest('[data-settings-panel]').dataset.settingsPanel);invalid.focus();invalid.reportValidity?.();return;}
    const button=$('#project-settings-save',form);view.saving=true;view.status='saving';view.error='';updateProjectSettingsState(view);button.disabled=true;button.classList.add('is-busy');form.setAttribute('aria-busy','true');
    try{syncSettingsForm(form);await saveProjectForm(new FormData(form),form,current,view.providerDraft?{providerSettings:projectProviderOverrides(view.providerDraft)}:{});view.providerDraft=null;view.dirty=false;view.status='saved';view.rebuild=true;toast(globalThis.AIWSI18n.text('Proje güncellendi'));}
    catch(cause){view.status='error';view.error=cause.message;}
    finally{view.saving=false;button.disabled=false;button.classList.remove('is-busy');form.removeAttribute('aria-busy');updateProjectSettingsState(view);}
    if(view.rebuild)await refresh();};
  wireProjectForm(form,current,'settings-',()=>projectSettingsView===view);
  wireRunScripts(page,current);
  selectProjectSettingsSection(projectSettingsSection);updateProjectSettingsState(view);
  if(focusId)(document.getElementById(focusId)||$('#project-settings-save',form)).focus({preventScroll:true});
}
function selectProjectSettingsSection(section,focus=false){
  if(!projectSettingsSections.includes(section))section='general';projectSettingsSection=section;try{localStorage.setItem('aiws.project-settings-section',section);}catch{/* The section is only a convenience. */}
  const page=projectSettingsView?.page;if(!page)return;
  for(const tab of $$('[data-settings-section]',page)){const active=tab.dataset.settingsSection===section;tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;tab.classList.toggle('active',active);if(active&&focus)tab.focus();}
  for(const panel of $$('[data-settings-panel]',page))panel.hidden=panel.dataset.settingsPanel!==section;
  placeSettingsPill($('#project-settings-tabs',page));window.AIWSUI.motion.enter($('#board'),'.settings-panel[data-motion-key]:not([hidden])','data-motion-key');
}
function updateProjectSettingsState(view){
  const target=$('#project-settings-save-state',view.form);if(!target)return;
  target.dataset.state=target.closest('.settings-savebar').dataset.state=view.status;target.textContent=view.status==='dirty'?globalThis.AIWSI18n.text('Kaydedilmemiş değişiklikler'):view.status==='saving'?globalThis.AIWSI18n.text('Kaydediliyor…'):view.status==='saved'?globalThis.AIWSI18n.text('Tüm değişiklikler kaydedildi'):view.status==='error'?globalThis.AIWSI18n.text('Kaydedilemedi'):'';
  $('.form-error',view.form).textContent=view.error;$('#project-settings-reset',view.form).disabled=view.saving||!view.dirty;
}
