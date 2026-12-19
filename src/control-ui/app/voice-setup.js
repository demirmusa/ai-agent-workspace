'use strict';
// Dictation setup.
// Dictation uses the speech service of the provider chosen in the application settings while it is added (else the first added one that has one).
window.AIWSVoice.setup({provider:()=>chosenVoiceProvider(),token:()=>token,toast:message=>toast(message)});
