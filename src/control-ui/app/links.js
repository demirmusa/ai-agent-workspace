'use strict';
// External links: only http(s) URLs without embedded credentials become links, so server or provider data never yields a javascript: href.
function safeLink(url) { return window.AIWSUI.safeHttpUrl(url) || '#'; }
function pullRequestLink(pull,className=''){return pull?.url?`<a${className?` class="${esc(className)}"`:''} href="${esc(safeLink(pull.url))}" target="_blank" rel="noreferrer">PR #${esc(pull.number)} ↗</a>`:'';}
