'use strict';
// HTTP requests to the control server and the state refresh.
// The access token lives only in this tab's session storage and travels in the Authorization header, never in a URL.
// On a multi-user service the browser's HttpOnly session cookie signs requests in instead, and every state-changing
// request carries the session's CSRF token.
let token = sessionStorage.getItem('aiws.token') || '';
let authSessionLoad = null;
// Reads started under broader permissions must not populate a view after access changed.
let accessEpoch=0;
/** The service's sign-in mode and, when someone is signed in, the user and the session's CSRF token; read once per page. */
function authSession() { return authSessionLoad ??= request('/auth/session', 'GET', undefined, {}).catch(() => ({ mode: 'local', methods: [], user: null })); }
/** Reads the session again, after a change to the signed-in person's roles. */
function reloadAuthSession() { authSessionLoad = null; return authSession(); }
// Terminal keystrokes and resizes pass `quiet`: they stream continuously and are not user actions to wait for.
async function api(path, method = 'GET', body, options = {}) {
  const tracked=method!=='GET'&&!options.quiet,epoch=accessEpoch;
  if(tracked)trackChange(1);
  try{
    const data=await request(path,method,body,options);
    if(method==='GET'&&epoch!==accessEpoch)throw new DOMException('Access changed','AbortError');
    // Tasks this page creates are its own; AI notices only announce tasks created elsewhere.
    if(method==='POST'&&path==='/tasks'&&data?.id)aiOwnTasks.add(data.id);
    return data;
  }finally{if(tracked)trackChange(-1);}
}
/** Sends an API request with the access token or the session's CSRF token; the app names itself, so the audit log records it as the source. */
async function apiFetch(path, method, body, options) {
  const generation=streamGeneration;
  const csrf = method !== 'GET' && !token ? (await authSession()).csrfToken : undefined;
  const response = await fetch(`/api${path}`, {method, ...(options.signal?{signal:options.signal}:{}), headers:{'X-AIWS-Client':'ui',...(body !== undefined ? {'Content-Type':'application/json'} : {}),...(token ? {Authorization:`Bearer ${token}`} : {}),...(csrf ? {'X-AIWS-CSRF':csrf} : {})}, ...(body !== undefined ? {body:JSON.stringify(body)} : {})});
  if (!response.ok) { const data = await response.json().catch(() => ({})); if(response.status === 401&&generation===streamGeneration) void showSignInDialog(); throw Object.assign(new Error(data.error || globalThis.AIWSI18n.template`İstek tamamlanamadı (${response.status})`), { status: response.status }); }
  return response;
}
async function request(path, method, body, options) { return await (await apiFetch(path, method, body, options)).json().catch(() => ({})); }
/** Saves the file a GET request answers with (such as an export) under the name the server gives it. */
async function apiDownload(path, fallbackName) {
  const response = await apiFetch(path, 'GET', undefined, {}), name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || fallbackName;
  const url = URL.createObjectURL(await response.blob()), link = Object.assign(document.createElement('a'), {href:url, download:name});
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// With a live stream the journal (events/messages) arrives as deltas; a refresh
// then only needs the compact state instead of megabytes of history.
// A read travels on its own connection, so it can arrive after a newer stream message. Applying it would drop what that message
// brought (a new task's card) until the record next changes, so an outdated read is repeated instead.
let appliedStateRevision=0,streamGeneration=0,needJournal=false;
const noteStateRevision=revision=>{if(typeof revision==='number'&&revision>appliedStateRevision)appliedStateRevision=revision;};
// Calls in the same turn share one snapshot. A request made while the snapshot is
// in flight may follow another write, so it shares a single subsequent read.
let pendingRefresh,queuedRefresh;
function refresh(){
  return queuedRefresh??=Promise.resolve(pendingRefresh).then(()=>{
    queuedRefresh=null;
    return pendingRefresh=readState();
  });
}
async function readState(){
  try{
    for(let attempt=0;attempt<3;attempt++){
      const live=streamLive,generation=streamGeneration;
      const {revision,...data}=await api(live&&!needJournal?'/state?journal=0':'/state');
      if(generation!==streamGeneration||revision<appliedStateRevision||live!==streamLive)continue;
      noteStateRevision(revision);
      applyState(data,null,{deferRender:document.hidden});
      if(isTaskBoardPage()){
        const pages=reloadBoardPages();
        if(!streamLive)await pages;
      }
      break;
    }
    connection(true);
  }catch(e){if(e.name==='AbortError')return;connection(false);reportClientError(e,'refresh');error(e.message);}
}
/** Sends an error with its stack trace to the server's error log (`<data dir>/logs/errors.log`); a failing report is dropped. */
function reportClientError(failure, context = '') {
  if(failure?.name==='AbortError')return;
  const known = failure instanceof Error;
  void api('/client-errors', 'POST', { message: known ? failure.message : String(failure?.message ?? failure), stack: known ? failure.stack || '' : '', context }, { quiet: true }).catch(() => {});
}
window.addEventListener('error', event => reportClientError(event.error || event.message, `window error ${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}`));
window.addEventListener('unhandledrejection', event => reportClientError(event.reason, 'unhandled rejection'));
/** A change that reports its failure in the error banner, confirms with a toast and refreshes the state. */
async function mutate(path,method,body,message) {try {const result=await api(path,method,body); if(message) toast(message); await refresh(); return result;} catch(e) {reportClientError(e,`${method} ${path}`);error(e.message);} }
