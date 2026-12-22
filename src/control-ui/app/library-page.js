'use strict';
function skillLibraryCard(item){
  const t=globalThis.AIWSI18n;
  return t.template`<article class="library-card ui-card is-interactive" data-motion-key="skill:${esc(item.id)}" data-library-open="skill:${esc(item.id)}"><header class="library-card-head"><span class="ui-icon-box library-glyph">${window.AIWSUI.icon('tool')}</span><div class="library-card-title"><h2>${esc(item.name)}</h2><small>SKILL.md · Revizyon ${item.revision}</small></div></header><p>${esc(item.description||t.text('SKILL.md talimatları'))}</p><div class="library-tags"><span class="ui-chip">${item.files.length} destek dosyası</span></div><footer class="library-card-foot"><span>${relative(item.updatedAt)} önce güncellendi</span><button class="button small" data-edit-skill="${esc(item.id)}" aria-label="${esc(item.name)} skillini düzenle">Düzenle</button></footer></article>`;
}
function renderLibrary() {
  const items=state.skills, t=globalThis.AIWSI18n.text, board=$('#board');
  setPageHeader(t('Skiller'),t('SKILL.md ve destek dosyalarını sakla ve görevlere ekle.'));
  $('#task-panel').hidden=true;
  $('#create-task').hidden=false; $('#create-task').innerHTML=`<span aria-hidden="true">+</span> ${t('Yeni skill')}`;
  $('#task-count').textContent=globalThis.AIWSI18n.template`${items.length} skill · Kontrol merkezinde kalıcı saklanır`;

  board.className='board library-surface';
  const html=`<div class="library-intro"><span class="library-intro-mark" aria-hidden="true">${window.AIWSUI.sparkle('accent')}</span><div><strong>${t('Skill kütüphanesi')}</strong><p>${t('Skill dosyaları her çalışma için ayrı hazırlanır. Kaynaklar kendiliğinden çalıştırılmaz.')}</p></div>${t('<button class="button" data-action="import-skill-folder">Sunucudan içe aktar</button>')}</div>${items.length?`<div class="library-list">${items.map(skillLibraryCard).join('')}</div>`:emptyState({className:'library-empty',title:t('İlk skillini ekle.'),text:t('Mevcut bir SKILL.md dosyası yükle veya editörde kendi talimatlarını yaz.'),action:`<button class="button primary" data-action="new-skill">${t('Skill oluştur')}</button>`})}`;
  setHtml(board,skillDiscoveryHtml()+`<section class="skill-catalog" aria-label="${esc(t('AIWS kataloğu'))}">${html}</section>`);window.AIWSUI.motion.enter(board,'[data-motion-key]','data-motion-key');
  if(!skillDiscovery.loading&&(!skillDiscovery.data&&!skillDiscovery.error||skillDiscovery.data&&skillDiscovery.projectsKey!==skillProjectsKey()))void loadSkillDiscovery();
}
