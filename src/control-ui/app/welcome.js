'use strict';
// The welcome screen shown while no project exists or none is open; in an empty workspace (app/workspaces.js) it offers that workspace's first project.
/** The welcome frame: an AI sparkle tile glowing on a dotted canvas above the given heading, text and action. */
const welcomeFrame=body=>`<div class="welcome"><div class="welcome-canvas ui-canvas" aria-hidden="true"></div><div class="welcome-mark" aria-hidden="true">${window.AIWSUI.sparkle('accent')}</div>${body}</div>`;
/** The empty service: a short pitch and the first-project action; an empty workspace of a service with projects says how to fill it. */
function welcomeHtml(){
  const t=globalThis.AIWSI18n,host=codeHostName(null);
  if(state.projects.length)return welcomeFrame(`<h2>${esc(t.format('{name} çalışma alanında henüz proje yok.',{name:workspaceName(currentWorkspace())}))}</h2><p>${esc(t.text('Yeni bir proje oluştur ya da başka bir çalışma alanındaki projeyi sağ tıklayıp buraya taşı.'))}</p><button type="button" data-action="create-project" class="button primary">${esc(t.text('Proje oluştur'))}</button>`);
  return welcomeFrame(t.template`<h2>Bir sonraki fikrine yer aç.</h2><p>${host?esc(t.format('Her proje kendi panosunu, agentlarını ve çalışma geçmişini tutar. Yerelde başla, istediğinde {host} ile bağla.',{host})):t.text('Her proje kendi panosunu, agentlarını ve çalışma geçmişini tutar.')}</p><button type="button" data-action="create-project" class="button primary">İlk projeyi oluştur</button><p class="welcome-note">Yerel öncelikli · Canlı agent oturumları${host?` · ${esc(host)}`:''}</p>`);
}
