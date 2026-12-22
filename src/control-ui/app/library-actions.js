'use strict';
// Library navigation, opening library cards and the library's create, edit and delete actions.
for(const node of document.querySelectorAll('[data-library]'))node.hidden=!libraryEnabled;
$('#skills-nav').onclick=()=>switchScreen('skills');
// A library card opens its editor from anywhere on the card; its Edit button stays the keyboard path. A text selection is left alone.
document.addEventListener('click',event=>{const card=event.target.closest?.('[data-library-open]');if(!card||event.target.closest('button,a,input,select,textarea,summary,label')||window.getSelection()?.isCollapsed===false)return;const [kind,id]=card.dataset.libraryOpen.split(/:(.*)/);if(kind==='skill')skillModal(id);});
document.addEventListener('click',event=>{const target=event.target.closest('button');if(!target)return;const action=target.dataset.action;if(action==='new-skill')skillModal();if(action==='import-skill-folder')importSkillFolder();if(target.dataset.editSkill)skillModal(target.dataset.editSkill);const skillId=target.dataset.deleteSkill;if(skillId){const t=globalThis.AIWSI18n.text;showModal(t('Skill silinsin mi?'),globalThis.AIWSI18n.template`<form><p class="form-hint">Kütüphanedeki bu kayıt silinir. Silmeden önce bu skilli kullanan görevlerden kaldır.</p>${formFooter(t('Skilli sil'))}</form>`,async()=>{await api(`/skills/${skillId}`,'DELETE');toast(t('Skill silindi'));});}});
