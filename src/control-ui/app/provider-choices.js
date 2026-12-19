'use strict';
// Provider choices for task, agent and schedule forms, and the command provider's fields.
/** The one list of built-in providers every picker offers: the added ones, and a saved choice that is no longer added, marked. */
function providerChoices(selected,settings=projectProviderSettings()){return Object.keys(providers).filter(id=>id!=='command'&&(providerAdded(id,settings)||id===selected)).map(id=>({id,name:providers[id],added:providerAdded(id,settings)}));}
/**
 * The picker's provider options: added built-ins, then the generic command and added custom providers where the activeScreen can run
 * them. `settings` are the provider settings the saved choice is checked against: the project's, or the work settings for global agents.
 */
function providerOptions(selected,{command=true,custom=true,settings=projectProviderSettings()}={}){return [...providerChoices(selected,settings).map(({id,name,added})=>`<option value="${esc(id)}" ${selected===id?'selected':''}>${esc(name)}${added?'':globalThis.AIWSI18n.text(' · eklenmedi')}</option>`),...(command&&providers.command?[`<option value="command" ${selected==='command'?'selected':''}>${esc(providers.command)}</option>`]:[])].join('')+(custom?addedCustomProviders(settings).map(item=>`<option value="custom:${esc(item.id)}">${esc(item.name)}${globalThis.AIWSI18n.text(' · özel')}</option>`).join(''):'');}
function providerChoice(value,data,settings=projectProviderSettings()){if(!String(value).startsWith('custom:'))return {provider:value,command:value==='command'?parseCommand(data):null};const custom=(settings.customProviders||[]).find(item=>`custom:${item.id}`===value);if(!custom)throw new Error(globalThis.AIWSI18n.text('Seçilen özel sağlayıcı artık yok. Çalışma ayarlarını kontrol et.'));return {provider:'command',command:{executable:custom.executable,args:[...custom.args]}};}
/** A provider added in these settings (the project's effective ones by default); the command provider always counts as added. */
const providerAdded=(provider,settings=projectProviderSettings())=>!configurableProviders.includes(provider)||(settings?.addedProviders||configurableProviders).includes(provider);
/** The custom providers the settings define and have added. */
const addedCustomProviders=(settings=projectProviderSettings())=>(settings.customProviders||[]).filter(item=>(settings.addedProviders||[]).includes(item.id));
/** Agent profiles a picker offers: those whose provider is added, and the saved choice. */
const offeredAgents=(selected,settings=projectProviderSettings())=>state.agents.filter(agent=>providerAdded(agent.provider,settings)||agent.id===selected);
/** Providers whose speech service dictation can use: the added ones that have one (work settings; dictation is not per project). */
const addedVoiceProviders=(settings=state.settings)=>voiceProviders.filter(provider=>providerAdded(provider,settings));
/** The provider dictation uses: the chosen one while it is added, else the first added one that can, else none. */
const chosenVoiceProvider=(settings=state.settings)=>{const list=addedVoiceProviders(settings);return list.includes(settings?.voiceProvider)?settings.voiceProvider:list[0]||'';};
function commandFields(command) {
  return globalThis.AIWSI18n.template`${field(globalThis.AIWSI18n.text('Çalıştırılacak program'),'executable',command?.executable||'','text','placeholder="node"')}${field(globalThis.AIWSI18n.text('Argümanlar (JSON dizisi)'),'args',JSON.stringify(command?.args||[]),'text',`placeholder='["scripts/agent.mjs"]'`)}<p class="form-hint">Program shell olmadan çalışır. Görev ve skill bilgileri ortam değişkenleriyle sağlanır.</p>`;
}
function parseCommand(data) {
  let args; try {args=JSON.parse(String(data.get('args'))||'[]');} catch {throw new Error(globalThis.AIWSI18n.text('Argümanları JSON dizisi olarak gir. Örnek: ["script.mjs"]'));}
  const executable=String(data.get('executable')||'').trim();
  if(!executable||!Array.isArray(args)||args.some(value=>typeof value!=='string')) throw new Error(globalThis.AIWSI18n.text('Program ve metinlerden oluşan bir argüman dizisi gerekli.'));
  return {executable,args};
}
