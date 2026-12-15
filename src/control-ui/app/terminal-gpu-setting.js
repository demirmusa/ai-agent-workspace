'use strict';
// GPU terminal rendering in the general settings' appearance tab. The choice lives in the control server's settings
// (terminalGpu, default on), so every window follows it; the switch applies at once, without the settings save bar.
const terminalGpuEnabled=()=>state.settings?.terminalGpu!==false;
function terminalGpuSettingMarkup(){
  const {text:t,template}=globalThis.AIWSI18n;
  return `<div class="settings-card" data-motion-key="settings:general:terminal-gpu"><div class="settings-switch-row"><div class="settings-row-text"><label for="settings-terminal-gpu">${esc(t('Terminalleri GPU ile çiz'))}</label><small id="settings-terminal-gpu-hint">${esc(template`Terminaller WebGL ile çizilir; birkaç agent aynı anda çalışırken arayüz daha akıcı kalır. Görünen en fazla ${window.AIWSTerminal?.gpuLimit} terminal GPU kullanır, diğerleri normal çizilir. Terminal yazıları bozuk görünürse kapat. Tüm pencerelerde hemen uygulanır.`)}</small></div><input type="checkbox" class="ui-switch" role="switch" id="settings-terminal-gpu" aria-describedby="settings-terminal-gpu-hint"${terminalGpuEnabled()?' checked':''}></div></div>`;
}
/** Hands the setting to the terminals of this window, and to the switch when the settings page is open. */
function applyTerminalGpu(){
  window.AIWSTerminal?.setGpu(terminalGpuEnabled());
  const toggle=$('#settings-terminal-gpu');if(toggle)toggle.checked=terminalGpuEnabled();
}
function setTerminalGpu(enabled){
  state.settings={...state.settings,terminalGpu:enabled};applyTerminalGpu();
  return api('/settings','PATCH',{terminalGpu:enabled}).catch(cause=>{error(cause.message);void refresh();});
}
