'use strict';
// Where a new project comes from: an existing folder of the server, or a repository URL the service clones into its
// projects root with the code host's credentials. Hosts that list their repositories offer them in a picker.
/** The source choice and the clone fields of the new project dialog; the folder field stays the project form's own. */
function projectSourceFields(id){const t=value=>esc(globalThis.AIWSI18n.text(value));return `<fieldset class="choice-cards project-source"><legend>${t('Proje kaynağı')}</legend>
<label class="choice-card"><input type="radio" name="projectSource" value="folder" checked><span><strong>${t('Mevcut klasör')}</strong><small>${t('Sunucudaki bir klasörü proje yap.')}</small></span></label>
<label class="choice-card"><input type="radio" name="projectSource" value="clone"><span><strong>${t('URL’den klonla')}</strong><small>${t('Servis depoyu proje klasörüne klonlar.')}</small></span></label></fieldset>
<div class="form-field" data-project-source-panel="clone" hidden><label for="${id('field-cloneUrl')}">${t('Depo URL’si')}</label><input id="${id('field-cloneUrl')}" name="cloneUrl" type="url" required maxlength="2048" autocomplete="off" spellcheck="false" placeholder="https://host/owner/repository.git"><small>${t('Yalnız HTTPS. Servis kod barındırıcının kimlik bilgileriyle klonlar; URL’ye kullanıcı adı, parola veya token yazma.')}</small><div class="project-source-hosts" id="${id('clone-repository-hosts')}"></div><div id="${id('clone-repository-browser')}" class="server-folder-browser" hidden></div></div>
<div class="form-field" data-project-source-panel="clone" hidden><label for="${id('field-cloneFolder')}">${t('Klasör adı')} <span class="form-optional">${t('(isteğe bağlı)')}</span></label><input id="${id('field-cloneFolder')}" name="cloneFolder" maxlength="100" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" autocomplete="off" spellcheck="false" placeholder="${t('Depo adı')}"><small>${t('Servisin proje klasörü kökünde oluşturulur; aynı adda klasör varsa sonuna sayı eklenir.')}</small></div>`;}
/** Whether the new project dialog clones a repository instead of using a folder. */
const projectCloning=form=>form.querySelector('input[name="projectSource"]:checked')?.value==='clone';
/** The `clone` part of the create request. */
function projectCloneRequest(data){const url=String(data.get('cloneUrl')||'').trim(),folder=String(data.get('cloneFolder')||'').trim();return {url,...(folder?{folder}:{})};}
/** The repository name at the end of a clone URL, for the project name. */
const cloneRepositoryName=url=>{try{return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1)||'').replace(/\.git$/i,'');}catch{return '';}};

/** Switches the dialog between folder and clone (only the chosen source's fields are sent and validated) and wires the repository pickers. */
function configureProjectSource(form,q,alive,changed){
  const t=globalThis.AIWSI18n.text,url=q('field-cloneUrl'),name=q('field-name'),hosts=q('clone-repository-hosts'),browser=q('clone-repository-browser'),listings=new Map();let shown=null,controller;
  const apply=()=>{const source=projectCloning(form)?'clone':'folder';for(const panel of $$('[data-project-source-panel]',form)){const active=panel.dataset.projectSourcePanel===source;panel.hidden=!active;for(const control of $$('input,select,textarea,button',panel))control.disabled=!active;}changed();};
  for(const radio of $$('input[name="projectSource"]',form))radio.addEventListener('change',apply);
  url.addEventListener('change',()=>{if(!name.value.trim())name.value=cloneRepositoryName(url.value.trim());});
  // Many repositories at once go through bulk onboarding instead (repository-onboarding.js).
  setHtml(hosts,repositoryListHosts().map(host=>`<button type="button" class="button small" data-clone-host="${esc(host.id)}">${esc(globalThis.AIWSI18n.format('{host} depolarından seç',{host:host.name}))}</button><button type="button" class="button small ghost" data-action="onboard-repositories" data-host="${esc(host.id)}">${esc(globalThis.AIWSI18n.format('{host} depolarını toplu ekle…',{host:host.name}))}</button>`).join(''));
  const draw=message=>{const listing=listings.get(shown?.id),filter=String($('[data-clone-filter]',browser)?.value||'').trim().toLowerCase(),matches=(listing||[]).filter(item=>item.repository.toLowerCase().includes(filter)),visible=matches.slice(0,200);
    browser.innerHTML=`<header><strong>${esc(globalThis.AIWSI18n.format('{host} depoları',{host:shown.name}))}</strong><button type="button" class="icon-button" data-clone-close aria-label="${esc(t('Depo listesini kapat'))}">×</button></header><input type="search" class="project-source-filter" data-clone-filter aria-label="${esc(t('Depo ara'))}" placeholder="${esc(t('Depo ara…'))}" value="${esc(filter)}"><p class="folder-browser-status" role="status">${esc(message||(!listing?t('Depolar yükleniyor…'):matches.length>visible.length?globalThis.AIWSI18n.format('{shown} / {total} depo gösteriliyor; aramayı daralt.',{shown:visible.length,total:matches.length}):''))}</p><div class="folder-browser-list">${visible.map(item=>`<button type="button" data-clone-repository="${esc(item.url)}"><span aria-hidden="true">▱</span><span>${esc(item.repository)}</span>${item.private?`<span>${esc(t('Gizli'))}</span>`:''}</button>`).join('')}${listing&&!matches.length?`<p class="form-hint">${esc(t('Eşleşen depo yok.'))}</p>`:''}</div>`;};
  const open=async host=>{shown=host;browser.hidden=false;draw();if(listings.has(host.id))return;controller?.abort();controller=new AbortController();
    try{const repositories=await api(`/code-hosts/${encodeURIComponent(host.id)}/repositories`,'GET',undefined,{signal:controller.signal});if(!alive())return;listings.set(host.id,repositories);if(shown===host)draw();}
    catch(error){if(error.name!=='AbortError'&&alive()&&shown===host)draw(error.message);}};
  hosts.onclick=event=>{const button=event.target.closest('[data-clone-host]');const host=button&&repositoryListHosts().find(item=>item.id===button.dataset.cloneHost);if(host)void open(host);};
  browser.addEventListener('input',event=>{if(!event.target.matches('[data-clone-filter]'))return;const position=event.target.selectionStart;draw();const filter=$('[data-clone-filter]',browser);filter.focus();filter.setSelectionRange(position,position);});
  browser.onclick=event=>{if(event.target.closest('[data-clone-close]')){browser.hidden=true;url.focus();return;}const choice=event.target.closest('[data-clone-repository]');if(!choice)return;url.value=choice.dataset.cloneRepository;url.dispatchEvent(new Event('change',{bubbles:true}));url.dispatchEvent(new Event('input',{bubbles:true}));browser.hidden=true;url.focus();};
  form.addEventListener('modalreset',()=>controller?.abort(),{once:true});
  apply();
}
