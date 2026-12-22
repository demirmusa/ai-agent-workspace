'use strict';
// The task editor dialog: new and existing tasks with their advanced options.
// `prefill` opens a new-task editor filled from an AI draft: {fields} uses task field names, onCreated receives the saved task.
function taskModal(edit=false,initialStatus='backlog',createAnother=false,prefill=null) {
  if(!edit&&!prefill&&restoreTaskDraft())return;
  const item=edit?task():null;if(!project())return;const base=item||prefill?.fields||null;
  const taskProjectId=projectId;
  const provider=base?.providerOverride||((item?.command||item?.currentRunId||item?.externalHistory||item?.historyResume)?item.provider:'');
  const t=globalThis.AIWSI18n.text,priority=base?.priority??2,skillsShown=libraryEnabled&&state.skills.length>0;
  const running=item?.currentRunId&&state.runs.some(run=>run.id===item.currentRunId&&['running','waiting','paused'].includes(run.status));
  // Advanced options are tabs with one topic each: Git is left out for the general workspace.
  const optionTabs=[['planning',t('Planlama')],['triggers',t('Tetikleyiciler')],['labels',skillsShown?t('Etiketler ve skiller'):t('Etiketler')],...(isGeneralProject(taskProjectId)?[]:[['git','Git']]),...(window.AIWSPlugins?.taskFormTabs({task:item,projectId:taskProjectId})||[]).map(tab=>[tab.id,tab.label])];
  const tabs=`<div class="view-tabs task-option-tabs" role="tablist" aria-label="${esc(t('Gelişmiş seçenekler'))}">${optionTabs.map(([id,label],index)=>`<button type="button" class="view-tab${index?'':' active'}" role="tab" id="task-tab-${id}" aria-controls="task-options-${id}" aria-selected="${!index}" tabindex="${index?-1:0}" data-task-option-tab="${id}">${esc(label)}<span class="task-option-count"></span></button>`).join('')}</div>`;
  const panel=(id,content)=>`<div class="task-option-panel" id="task-options-${id}" role="tabpanel" aria-labelledby="task-tab-${id}" ${id==='planning'?'':'hidden'}>${content}</div>`;
  // New tasks start in the milestone the board shows, else the project's current one.
  const milestoneSelected=item?item.milestoneId||'':base?.milestoneId??newTaskMilestoneId(taskProjectId),milestonesShown=projectMilestones(taskProjectId).length>0;
  const milestone=`<div class="form-field" id="task-milestone-field" ${milestonesShown?'':'hidden'}><label for="field-milestoneId">Milestone</label><select id="field-milestoneId" name="milestoneId" ${milestonesShown?'':'disabled'}>${milestoneOptionsHtml(taskProjectId,milestoneSelected)}</select></div>`;
  const planning=globalThis.AIWSI18n.template`${['overview','dashboard'].includes(activeScreen)?`<div class="form-field"><label for="field-projectId">${esc(t('Proje'))}</label><select id="field-projectId" name="projectId">${workspaceProjects().map(value=>`<option value="${esc(value.id)}" ${value.id===taskProjectId?'selected':''}>${esc(value.name)}</option>`).join('')}</select></div>`:''}<div class="form-grid"><div class="form-field"><label for="field-status">Durum</label><select name="status" id="field-status">${Object.entries(statuses).filter(([value])=>!['running','waiting','paused','completing'].includes(value)||value===item?.status).map(([value,label])=>`<option value="${value}" ${(item?.status||initialStatus)===value?'selected':''}>${label}</option>`).join('')}</select></div><div class="form-field"><label for="field-priority">Öncelik</label><select name="priority" id="field-priority">${[[3,'High'],[2,'Medium'],[1,'Low'],...(![1,2,3].includes(priority)?[[priority,`Custom (${priority})`]]:[])].map(([number,label])=>`<option value="${esc(number)}" ${number===priority?'selected':''}>${esc(label)}</option>`).join('')}</select></div></div>${milestone}<section class="form-field dependency-field"><label for="blocked-by-search">Blocked by</label><div id="blocked-by-selected" class="dependency-chips"></div><div class="dependency-search-box"><input id="blocked-by-search" type="search" autocomplete="off" placeholder="Issue ID (#123) veya görev ID ile ara…" aria-autocomplete="list" aria-controls="blocked-by-results" aria-expanded="false"><span id="blocked-by-search-state" aria-live="polite"></span></div><div id="blocked-by-results" class="dependency-search-results" role="listbox" hidden></div><small>Arama sunucuda yapılır. Seçtiğin işler tamamlanmadan bu görev başlamaz.</small></section>`;
  const triggers=globalThis.AIWSI18n.template`<div class="form-field"><label for="field-scheduledAt">Zamanlanmış başlangıç</label><input type="datetime-local" id="field-scheduledAt" name="scheduledAt" value="${localDateTimeValue(base?.scheduledAt)}"><small>Hazır durumundaki görev bu zamandan önce başlamaz. Uygulama kapalıyken geçen zamanlar ilk açılışta başlar. Boş bırakırsan sıraya hemen girer.</small></div><div class="form-field"><label for="field-usageProvider">Kota tetikleyicisi</label>${usageTriggerInputs(base?.usageTrigger)}<small>Hazır durumundaki görev, seçili kota yenilenince veya sıfırlanmadan önce otomatik başlar.</small></div>`;
  const labels=`${field(t('Etiketler'),'tags',(base?.tags||[]).join(', '),'text','placeholder="frontend, deploy"')}${skillsShown?globalThis.AIWSI18n.template`<div class="form-field"><span class="field-label">Göreve ek skiller</span>${skillChoices(base?.skillIds||[])}</div>`:''}`;
  const git=globalThis.AIWSI18n.template`<div class="form-field"><label for="field-baseBranch">Kaynak branch</label><input id="field-baseBranch" name="baseBranch" list="task-source-branches" value="${esc(item?.baseBranch||project()?.defaultBranch||'main')}" ${item?.taskBranch?'readonly':''} required><datalist id="task-source-branches"></datalist><small>Görev başlarken bu branch’ten ayrı bir görev branch’i oluşturulur.</small><small id="branch-load-status" role="status"></small></div><label class="checkbox-field"><input name="autoMergeInherit" type="checkbox" ${base?.autoMerge==null?'checked':''}> Otomatik merge ayarını projeden al</label><p class="form-hint">Görevler proje veya genel ayarlarda seçilen birleştirme yöntemini kullanır. Otomatik merge kapalıysa incelemede bekler.</p>`;
  // The Git panel stays in the form without its tab (general workspace), so the merge setting is still submitted.
  const advanced=globalThis.AIWSI18n.template`<details id="task-advanced" class="task-advanced"><summary><span>Gelişmiş seçenekler</span><small>Planlama, tetikleyiciler, etiketler ve Git</small><span class="advanced-chevron" aria-hidden="true">${window.AIWSUI.icon('chevron')}</span></summary><div class="task-advanced-content">${tabs}${panel('planning',planning)}${panel('triggers',triggers)}${panel('labels',labels)}${panel('git',git)}${optionTabs.filter(([id])=>id.startsWith('plugin-')).map(([id])=>panel(id,'')).join('')}</div></details>`;
  showModal(edit?t('Görevi düzenle'):`${t('Yeni görev')} · ${projectName(project())}`,globalThis.AIWSI18n.template`<form>${field('Title','title',base?.title||'','text',t('maxlength="240" autofocus placeholder="Boş bırakırsan açıklamanın ilk 50 harfi kullanılır"'))}<div id="task-execution" class="task-execution">${agentPickerField(t('Sağlayıcı ve model'),{provider,model:base?.model||'',reasoningEffort:base?.reasoningEffort||''},{inherit:`${t('Varsayılan')} · ${providers[defaultProvider()]}`})}${accountFieldMarkup(provider||defaultProvider(),base?.account||'')}<div id="command-fields" ${provider==='command'?'':'hidden'}>${commandFields(item?.command)}</div></div><div class="form-field"><label for="field-description">Description</label><textarea name="description" id="field-description" rows="5" placeholder="Hedef, kabul kriterleri ve agentın bilmesi gerekenler…">${esc(base?.description||'')}</textarea></div>${running?t('<p class="field-info">Bu görev çalışıyor. Başlık ve açıklama kaydedilir; devam eden çalışma başlangıçtaki talimatlarını korur. Sağlayıcıyı veya terminal modunu değiştirmek için önce çalışmayı durdur.</p>'):''}<div class="plugin-slot" data-plugin-slot="task-form-main"></div>${advanced}<label class="checkbox-field"><input name="autoMerge" type="checkbox" ${base?.autoMerge===true?'checked':''}> İş bitince merge et ve tamamlandıya taşı</label>${formFooter(edit?t('Değişiklikleri kaydet'):t('Görev oluştur'),edit?t('<button type="button" class="button ghost danger" data-action="delete-task">Görevi sil</button>'):'')}</form>`,async (data,form)=>{
    const selectedProvider=String(data.get('provider')||''),choice=providerChoice(selectedProvider,data);

    const body={baseBranch:String(data.get('baseBranch')||'').trim()||undefined,projectId:String(data.get('projectId')||taskProjectId),title:String(data.get('title')).trim(),description:data.get('description'),provider:choice.provider||null,model:String(data.get('model')).trim()||null,reasoningEffort:String(data.get('reasoningEffort')||'')||null,account:String(data.get('account')||'')||null,...(skillsShown?{skillIds:data.getAll('skillIds')}:{}),status:data.get('status'),priority:Number(data.get('priority')),dependencyRefs:data.getAll('dependencyRefs'),autoStart:true,autoMerge:data.has('autoMergeInherit')?null:data.has('autoMerge'),scheduledAt:isoFromLocal(String(data.get('scheduledAt')||'')),usageTrigger:usageTriggerFromInputs(form),...(data.has('milestoneId')?{milestoneId:String(data.get('milestoneId')||'')||null}:{}),tags:String(data.get('tags')||'').split(',').map(value=>value.trim()).filter(Boolean),command:choice.command};
    const pluginData=window.AIWSPlugins?.collectTaskForm(form);if(pluginData)body.pluginData=pluginData;
    const saved=await api(edit?`/tasks/${item.id}`:'/tasks',edit?'PATCH':'POST',body);if(!edit&&!prefill)discardSavedTaskDraft();if(!edit)prefill?.onCreated?.(saved);window.AIWSPlugins?.taskSaved(form,saved);toast(edit?globalThis.AIWSI18n.text('Görev güncellendi'):globalThis.AIWSI18n.text('Görev oluşturuldu'));
    if(!edit&&data.has('createAnother')&&form.isConnected&&editor.closest('dialog').open){
      await refresh();
      if(form.isConnected&&editor.closest('dialog').open)taskModal(false,initialStatus,true);
    }
  },prefill?{description:globalThis.AIWSI18n.text('AI taslağından dolduruldu. Oluşturduğunda taslak kartı göreve bağlanır.'),size:'wide',className:'task-editor-modal'}:{size:'wide',className:'task-editor-modal'});
  const editor=document.querySelector('#modal form');
  const $=(selector,root=editor)=>root.querySelector(selector);
  // An AI draft editor closes back to its card on Escape instead of parking as a resumable draft.
  if(!edit&&!prefill)modalSession.taskDraft=true;
  const saveDraft=!edit&&!prefill?trackTaskDraft(editor,taskProjectId):null;
  mountAgentPicker(editor);
  bindAccountField(editor,()=>$('#field-provider').value||defaultProvider());
  configureTaskEditor(item,base);
  // Another project offers its own milestones, starting from its current one.
  $('#field-projectId')?.addEventListener('change',event=>{const target=event.target.value,select=$('#field-milestoneId'),shown=projectMilestones(target).length>0;select.innerHTML=milestoneOptionsHtml(target,currentMilestoneId(target));select.disabled=!shown;$('#task-milestone-field').hidden=!shown;});
  window.AIWSPlugins?.mountTaskForm(editor,{task:item,projectId:taskProjectId});
  if(!edit){
    editor.addEventListener('keydown',event=>{
      if(event.isComposing||event.repeat||event.key!=='Enter'||!(event.ctrlKey||event.metaKey))return;
      event.preventDefault();
      event.stopPropagation();
      editor.requestSubmit();
    },true);
    const label=document.createElement('label');label.className='checkbox-field task-create-another';
    label.innerHTML=globalThis.AIWSI18n.text('<input type="checkbox" name="createAnother" id="task-create-another"> Başka bir görev oluştur');
    if(!prefill){$('.modal-footer-right').before(label);$('#task-create-another').checked=createAnother;}
  }
  window.AIWSImages?.editor($('#field-description'),{api,projectId:()=>$('#field-projectId')?.value||taskProjectId,onError:error=>toast(error.message),onChange:saveDraft});
  if(edit)$('#field-title').focus();else{const descriptionEditor=$('#field-description').closest('.form-field')?.querySelector('.CodeMirror')?.CodeMirror;if(descriptionEditor)descriptionEditor.focus();else $('#field-description').focus();}
}
function configureTaskEditor(item,base=item) {
  const modal=document.querySelector('#modal'),form=modal.querySelector('form'),header=modal.querySelector('.modal-header'),scroll=modal.querySelector('.modal-body');
  const $=(selector,root)=>root?root.querySelector(selector):form.querySelector(selector)||header.querySelector(selector);
  const draftProjectId=item?.projectId||projectId;
  modal.classList.add('task-editor-modal');modal.dataset.size='wide';form.id='task-editor-form';scroll.classList.add('task-editor-scroll');scroll.id='task-editor-scroll';
  let branchSequence=0;const loadBranches=async()=>{const sequence=++branchSequence;const selected=$('#field-projectId')?.value||draftProjectId;const current=state.projects.find(value=>value.id===selected);if(!item?.taskBranch)$('#field-baseBranch').value=item?.baseBranch||current?.defaultBranch||'main';try{const result=await api(`/projects/${selected}/branches`);if(!form.isConnected||sequence!==branchSequence)return;$('#task-source-branches').innerHTML=(result.branches||[]).map(branch=>`<option value="${esc(branch)}"></option>`).join('');$('#branch-load-status').textContent='';}catch(error){if(form.isConnected&&sequence===branchSequence)$('#branch-load-status').textContent=error.message;}};$('#field-projectId')?.addEventListener('change',loadBranches);void loadBranches();
  // inert keeps the values in the submitted form while blocking edits once the task has left backlog and ready.
  const executionGroup=$('#task-execution');
  if(item&&!['backlog','ready'].includes(item.status)){for(const sel of ['#field-provider','#field-account','#command-fields'])$(sel)?.closest('label,div')?.setAttribute('inert','');executionGroup.title=globalThis.AIWSI18n.text('Sağlayıcı ve model yalnız Bekleyen ve Hazır durumlarında değiştirilebilir.');}
  const tabs=[...form.querySelectorAll('[data-task-option-tab]')],tabIds=tabs.map(tab=>tab.dataset.taskOptionTab);
  let optionTab=tabIds[0];
  const selectTab=(id,focus=false)=>{optionTab=id;for(const tab of tabs){const active=tab.dataset.taskOptionTab===id;tab.classList.toggle('active',active);tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;$(`#task-options-${tab.dataset.taskOptionTab}`).hidden=!active;if(active&&focus)tab.focus();}};
  $('.task-option-tabs').onclick=event=>{const tab=event.target.closest('[data-task-option-tab]');if(tab)selectTab(tab.dataset.taskOptionTab);};
  $('.task-option-tabs').onkeydown=event=>{const next=window.AIWSUI.tabStep(event,tabIds,optionTab);if(next)selectTab(next,true);};
  // A tab counts what it holds, so a closed tab still shows that something is set there.
  const updateOptionCounts=()=>{
    const counts={planning:form.querySelectorAll('input[name="dependencyRefs"]').length,triggers:[$('#field-scheduledAt').value,$('#field-usageProvider').value].filter(Boolean).length,labels:$('#field-tags').value.split(',').filter(value=>value.trim()).length+form.querySelectorAll('input[name="skillIds"]:checked').length};
    for(const tab of tabs){const count=counts[tab.dataset.taskOptionTab];$('.task-option-count',tab).textContent=count?String(count):'';}
  };
  form.addEventListener('input',updateOptionCounts);form.addEventListener('change',updateOptionCounts);updateOptionCounts();
  if(!tokenUsageData&&base?.usageTrigger)void loadTokenUsage();
  mountDependencyPicker(form,{item,base,draftProjectId,onChange:updateOptionCounts});
  // AI preparation lives in the bottom sheet; the plain editor only links to it for new tasks.
  const aiLink=document.createElement('button');aiLink.type='button';aiLink.id='task-open-ai';aiLink.className='button small ai-button task-ai-link';aiLink.hidden=Boolean(base);aiLink.innerHTML=window.AIWSUI.sparkle('accent')+esc(globalThis.AIWSI18n.text('AI ile hazırla'));header.insertBefore(aiLink,$('#close-modal'));
  aiLink.onclick=()=>{const prefill=[$('#field-title').value.trim(),$('#field-description').value.trim()].filter(Boolean).join('\n\n'),target=$('#field-projectId')?.value||draftProjectId;discardSavedTaskDraft();modal.close();if(target!==projectId){projectId=target;localStorage.setItem('aiws.project',projectId);}openAIWorkspace(prefill);};
  const autoMerge=$('input[name="autoMerge"]',form),inherit=$('input[name="autoMergeInherit"]',form),autoLabel=autoMerge.closest('label');
  autoLabel.classList.add('task-auto-merge');autoLabel.lastChild.textContent=' Auto merge';form.id=form.id||'task-edit-form';autoMerge.setAttribute('form',form.id);header.insertBefore(autoLabel,aiLink);
  autoMerge.checked=base?.autoMerge??state.projects.find(project=>project.id===draftProjectId)?.autoMerge??false;
  autoMerge.onchange=()=>{inherit.checked=false;};inherit.onchange=()=>{if(inherit.checked)autoMerge.checked=state.projects.find(project=>project.id===($('#field-projectId')?.value||draftProjectId))?.autoMerge??false;};
}
