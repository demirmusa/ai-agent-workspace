'use strict';
// Provider choices for task, agent and schedule forms, and the command provider's fields.
/** The one list of built-in providers every picker offers: the added ones, and a saved choice that is no longer added, marked. */
function providerChoices(selected){return Object.keys(providers).filter(id=>id!=='command'&&(providerAdded(id)||id===selected)).map(id=>({id,name:providers[id],added:providerAdded(id)}));}
/** The picker's provider options: added built-ins, then the generic command and enabled custom presets where the activeScreen can run them. */
function providerOptions(selected,{command=true,custom=true}={}){return [...providerChoices(selected).map(({id,name,added})=>`<option value="${esc(id)}" ${selected===id?'selected':''}>${esc(name)}${added?'':globalThis.AIWSI18n.text(' · eklenmedi')}</option>`),...(command&&providers.command?[`<option value="command" ${selected==='command'?'selected':''}>${esc(providers.command)}</option>`]:[])].join('')+(custom?enabledCustomProviders().map(item=>`<option value="custom:${esc(item.id)}">${esc(item.name)}${globalThis.AIWSI18n.text(' · özel')}</option>`).join(''):'');}
function providerChoice(value,data){if(!String(value).startsWith('custom:'))return {provider:value,command:value==='command'?parseCommand(data):null};const custom=(projectProviderSettings().customProviders||[]).find(item=>`custom:${item.id}`===value);if(!custom)throw new Error(globalThis.AIWSI18n.text('Seçilen özel sağlayıcı artık yok. Çalışma ayarlarını kontrol et.'));return {provider:'command',command:{executable:custom.executable,args:[...custom.args]}};}
/** A built-in provider added in the project's (else the work) settings; the command provider and custom presets always count as added. */
const providerAdded=provider=>!configurableProviders.includes(provider)||(projectProviderSettings().addedProviders||configurableProviders).includes(provider);
/** Agent profiles a picker offers: those whose provider is added, and the saved choice. */
const offeredAgents=selected=>state.agents.filter(agent=>providerAdded(agent.provider)||agent.id===selected);
const enabledCustomProviders=()=>(projectProviderSettings().customProviders||[]).filter(item=>item.enabled!==false);
function commandFields(command) {
  return globalThis.AIWSI18n.template`${field(globalThis.AIWSI18n.text('Çalıştırılacak program'),'executable',command?.executable||'','text','placeholder="node"')}${field(globalThis.AIWSI18n.text('Argümanlar (JSON dizisi)'),'args',JSON.stringify(command?.args||[]),'text',`placeholder='["scripts/agent.mjs"]'`)}<p class="form-hint">Program shell olmadan çalışır. Görev ve skill bilgileri ortam değişkenleriyle sağlanır.</p>`;
}
function parseCommand(data) {
  let args; try {args=JSON.parse(String(data.get('args'))||'[]');} catch {throw new Error(globalThis.AIWSI18n.text('Argümanları JSON dizisi olarak gir. Örnek: ["script.mjs"]'));}
  const executable=String(data.get('executable')||'').trim();
  if(!executable||!Array.isArray(args)||args.some(value=>typeof value!=='string')) throw new Error(globalThis.AIWSI18n.text('Program ve metinlerden oluşan bir argüman dizisi gerekli.'));
  return {executable,args};
}
