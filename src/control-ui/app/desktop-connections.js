'use strict';
// The desktop app's connections in Settings → General: which AIWS service the windows show. The main process owns them
// (desktop-app/connections.ts) and confirms every change in a native dialog; the page reaches them only through the preload
// bridge and never sees a token. A browser, or an older interface of a remote service, has no bridge and shows no card.
let desktopConnections=null,desktopConnectionsError='',desktopConnectionsLoading=false;
const desktopConnectionsBridge=()=>window.aiwsDesktop?.connections;

/** The main process refuses a connection with a code (connections.ts ConnectionErrorCode); this is its text. */
function desktopConnectionErrorText(code){
  const t=globalThis.AIWSI18n.text;
  return {'invalid-name':t('Bağlantı adı 1-80 karakter olmalı.'),'invalid-url':t('Adres, kullanıcı adı, sorgu veya parça içermeyen bir http(s) adresi olmalı.'),
    'insecure-http':t('Başka bir bilgisayara bağlantı https kullanmalı. Şifresiz HTTP için izni ayrıca aç.'),'invalid-token':t('Erişim anahtarı geçersiz.'),
    'invalid-fingerprint':t('Güvenilen sertifika https adresi ve sha256/ ile başlayan bir parmak izi ister.'),'encryption-unavailable':t('Bu bilgisayarda güvenli depo yok; anahtar kaydedilemez.'),
    'not-found':t('Bağlantı bulunamadı.'),'environment-override':t('AIWS_CONTROL_URL ayarlıyken bağlantı değiştirilemez.')}[code]||code;
}
/** One bridge call: a refused connection becomes an error with its text; Electron's IPC prefix is removed from other errors. */
async function desktopConnectionsCall(method,input){
  let result;
  try{result=await desktopConnectionsBridge()[method](input);}
  catch(cause){throw new Error(String(cause?.message||cause).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''));}
  if(result?.error)throw new Error(desktopConnectionErrorText(result.error));
  return result;
}
async function loadDesktopConnections(){
  desktopConnectionsLoading=true;
  try{desktopConnections=await desktopConnectionsCall('list');desktopConnectionsError='';}
  catch(cause){desktopConnectionsError=cause.message;}
  finally{desktopConnectionsLoading=false;}
  const card=document.getElementById('desktop-connections');if(card)card.innerHTML=desktopConnectionsBody();
}

function desktopConnectionsMarkup(){
  if(!desktopConnectionsBridge())return '';
  if(!desktopConnections&&!desktopConnectionsLoading)void loadDesktopConnections();
  return `<div class="settings-card desktop-connections" id="desktop-connections" data-motion-key="settings:general:connection">${desktopConnectionsBody()}</div>`;
}
function desktopConnectionRow(item,{active,locked}){
  const t=globalThis.AIWSI18n.text;
  const chips=[active&&[t('Kullanımda')],item.hasToken&&[t('Anahtar kayıtlı')],item.allowInsecureHttp&&[t('Şifresiz HTTP'),'needs'],item.certificateFingerprint&&[t('Güvenilen sertifika')]].filter(Boolean).map(([text,tone])=>teamAdminChip(text,tone)).join('');
  const button=(action,label,extra='')=>`<button type="button" class="button small ${extra}" data-connection-action="${action}" data-connection-id="${esc(item.id)}">${esc(label)}</button>`;
  const actions=(active||locked?'':button('use',t('Kullan')))+(item.saved?button('edit',t('Düzenle'),'ghost')+button('remove',t('Sil'),'ghost danger'):'');
  return `<li class="team-admin-row" data-connection-row="${esc(item.id)}"${active?' aria-current="true"':''}><div class="team-admin-main"><span class="team-admin-name">${esc(item.name)}</span><small>${esc(item.url)}</small></div><div class="team-admin-chips">${chips}</div>${actions}</li>`;
}
function desktopConnectionsBody(){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format,view=desktopConnections;
  const intro=`<div class="form-field"><label>${esc(t('Bağlantılar'))}</label><small>${esc(t('Pencerelerin hangi AIWS servisini göstereceği. Aynı anda bir bağlantı etkindir; bu bilgisayardaki servis arka planda çalışmaya devam eder.'))}</small></div>`;
  if(!view)return `${intro}<p class="form-hint">${esc(desktopConnectionsError||t('Bağlantılar yükleniyor…'))}</p>`;
  const env=view.environment,locked=!!env;
  const rows=[...env?[desktopConnectionRow({id:'environment',name:'AIWS_CONTROL_URL',url:env.url,hasToken:env.hasToken},{active:true,locked})]:[],
    desktopConnectionRow({id:'local',name:t('Bu bilgisayar'),url:t('Uygulamanın kendi servisi')},{active:!locked&&view.active==='local',locked}),
    ...view.connections.map(item=>desktopConnectionRow({...item,saved:true},{active:!locked&&view.active===item.id,locked}))];
  const note=env?`<p class="desktop-connections-note" role="note">${esc(t('AIWS_CONTROL_URL ortam değişkeni ayarlı: uygulama bu adrese bağlanır ve kayıtlı bağlantılardan önce gelir. Kayıtlı bir bağlantıyı kullanmak için uygulamayı bu değişken olmadan başlat.'))}</p>`:'';
  const add=`<button type="button" class="button small primary" data-connection-action="add"><span aria-hidden="true">+</span> ${esc(t('Bağlantı ekle'))}</button>`;
  return `${intro}${note}${teamAdminToolbar(f('Kayıtlı bağlantı: {count}',{count:view.connections.length}),add)}<ul class="team-admin-list">${rows.join('')}</ul>`;
}

/** The fields of the connection form as the bridge takes them; an empty token keeps the saved one. */
function desktopConnectionInput(form,id){
  const data=new FormData(form),value=name=>String(data.get(name)||'').trim();
  return {...id?{id}:{},name:value('name'),url:value('url'),...value('token')?{token:value('token')}:{},clearToken:data.get('clearToken')==='on',allowInsecureHttp:data.get('allowInsecureHttp')==='on',certificateFingerprint:value('certificateFingerprint'),language:globalThis.AIWSI18n.language};
}
function desktopConnectionTestMarkup(result){
  const t=globalThis.AIWSI18n.text,f=globalThis.AIWSI18n.format;
  if(result.ok)return esc(result.user?f('Bağlandı: {user} olarak oturum açılır.',{user:result.user}):result.mode==='local'?t('Bağlandı: servis oturum açma istemiyor.'):t('Bağlandı: anahtar kabul edildi.'));
  if(result.reason==='certificate'){
    const certificate=result.certificate;
    return `${esc(t('Sertifika bu bilgisayarca güvenilir değil (örneğin kendinden imzalı). Yalnız kendi kurduğun bir servise aitse güven.'))}<dl class="desktop-connection-certificate"><dt>${esc(t('Konu'))}</dt><dd>${esc(certificate.subject)}</dd><dt>${esc(t('Veren'))}</dt><dd>${esc(certificate.issuer)}</dd><dt>${esc(t('Parmak izi'))}</dt><dd><code>${esc(certificate.fingerprint)}</code></dd></dl><button type="button" class="button small" data-connection-trust="${esc(certificate.fingerprint)}">${esc(t('Bu sertifikaya güven'))}</button>`;
  }
  return esc({unreachable:f('Servise ulaşılamadı: {message}',{message:result.message||''}),'not-aiws':t('Bu adres bir AIWS kontrol servisi değil.'),'no-ui':t('Bu servis arayüzü olmadan çalışıyor (yalnız API, CLI ve otomasyon için). Masaüstü uygulaması arayüzü olan bir servise ya da servisin arayüz sunucusunun adresine bağlanır.'),'token-required':t('Servis bir erişim anahtarı istiyor: kontrol anahtarını gir.'),
    'sign-in-required':t('Servis oturum açma istiyor. Uygulama penceresinde oturum açılamaz: tarayıcıda oturum açıp hesap menüsünden kişisel bir API anahtarı oluştur ve buraya gir.'),
    unauthorized:t('Servis bu anahtarı kabul etmedi.'),'http-error':f('Servis beklenmeyen bir yanıt verdi (HTTP {status}).',{status:result.status??''})}[result.reason]||result.reason);
}
async function testDesktopConnection(form,id){
  const output=document.getElementById('desktop-connection-test-result'),button=form.querySelector('[data-connection-test]');
  output.dataset.state='busy';output.textContent=globalThis.AIWSI18n.text('Test ediliyor…');button.disabled=true;
  try{const result=await desktopConnectionsCall('test',desktopConnectionInput(form,id));if(!output.isConnected)return;
    // Shown from a remote service's page, a test of an address not saved here is confirmed first (ipc-handlers.ts).
    if(result.canceled){delete output.dataset.state;output.textContent=globalThis.AIWSI18n.text('Test edilmedi.');return;}
    output.dataset.state=result.ok?'ok':'failed';output.innerHTML=desktopConnectionTestMarkup(result);}
  catch(cause){if(output.isConnected){output.dataset.state='failed';output.textContent=cause.message;}}
  finally{button.disabled=false;}
}

/** Adds a connection, or changes a saved one (`item`). The main process asks before it saves. */
function showDesktopConnectionForm(item){
  const t=globalThis.AIWSI18n.text,id=item?.id,encryption=desktopConnections?.encryption!==false;
  const token=`<div class="form-field"><label for="field-connection-token">${esc(t('Bağlantı anahtarı'))}</label><input id="field-connection-token" name="token" type="password" autocomplete="off" spellcheck="false" maxlength="4096" ${encryption?'':'disabled'} placeholder="${esc(item?.hasToken?t('Kayıtlı anahtar korunur'):t('İsteğe bağlı'))}"><small>${esc(encryption?t('Çok kullanıcılı serviste kişisel API anahtarın, tek kullanıcılı serviste kontrol anahtarı. Bu bilgisayarın güvenli deposunda şifreli saklanır, yalnız bu adrese gönderilir ve sayfaya hiç verilmez. Adres başka bir sunucuya değişirse anahtar silinir.'):t('Bu bilgisayarda güvenli depo yok; anahtar kaydedilemez.'))}</small></div>${item?.hasToken?`<label class="checkbox-field"><input type="checkbox" name="clearToken"> ${esc(t('Kayıtlı anahtarı sil'))}</label>`:''}`;
  const insecure=`<label class="checkbox-field"><input type="checkbox" name="allowInsecureHttp" data-connection-insecure ${item?.allowInsecureHttp?'checked':''}> ${esc(t('Başka bir bilgisayara şifresiz HTTP ile bağlanmaya izin ver'))}</label><p class="desktop-connections-note" data-connection-insecure-note ${item?.allowInsecureHttp?'':'hidden'}>${esc(t('Anahtar, oturum ve sayfalar ağda açık metin olarak gider. Yalnız güvendiğin bir ağda kullan; mümkünse https veya kubectl port-forward kullan.'))}</p>`;
  const certificate=`${field(esc(t('Güvenilen sertifika')),'certificateFingerprint',item?.certificateFingerprint||'','text','spellcheck="false" autocomplete="off" placeholder="sha256/…"','field-connection-fingerprint')}<p class="form-hint">${esc(t('Kendinden imzalı sertifikalı bir servis (örneğin minikube) için: test et ve sertifikaya güven. Bu sertifika yalnız bu sunucu adında kabul edilir (Electron portu bildirmediği için aynı sunucunun başka portlarında da); diğer bağlantılar normal sertifika denetiminden geçer.'))}</p>`;
  const test=`<div class="desktop-connection-test"><button type="button" class="button small" data-connection-test>${esc(t('Bağlantıyı test et'))}</button><output id="desktop-connection-test-result" aria-live="polite"></output></div>`;
  showModal(id?t('Bağlantıyı düzenle'):t('Yeni bağlantı'),`<form class="desktop-connection-form" novalidate>${field(esc(t('Ad')),'name',item?.name||'','text','required maxlength="80" autocomplete="off" autofocus','field-connection-name')}${field(esc(t('Adres')),'url',item?.url||'','url','required maxlength="2048" spellcheck="false" autocomplete="off" placeholder="https://aiws.example.com"','field-connection-url')}<p class="form-hint">${esc(t('Uzak adresler https kullanır. kubectl port-forward için bu bilgisayarın adresini yaz, örneğin http://127.0.0.1:14317.'))}</p>${token}${insecure}${certificate}${test}${formFooter(esc(t('Kaydet')))}</form>`,async(_data,form)=>{
    const result=await desktopConnectionsCall('save',desktopConnectionInput(form,id));
    if(result?.canceled)throw new Error(t('Kaydetmeden vazgeçildi.'));
    await loadDesktopConnections();
  },{description:t('Bu bilgisayardan bağlanılacak bir AIWS kontrol servisi.')});
  const form=$('#modal form');
  form.addEventListener('click',event=>{
    if(event.target.closest('[data-connection-test]')){void testDesktopConnection(form,id);return;}
    const trust=event.target.closest('[data-connection-trust]');
    if(trust){const input=form.querySelector('[name=certificateFingerprint]');input.value=trust.dataset.connectionTrust;input.dispatchEvent(new Event('input',{bubbles:true}));void testDesktopConnection(form,id);}
  });
  form.querySelector('[data-connection-insecure]').addEventListener('change',event=>{form.querySelector('[data-connection-insecure-note]').hidden=!event.target.checked;});
}

document.addEventListener('click',event=>{
  const button=event.target.closest?.('[data-connection-action]');
  if(!button||!desktopConnectionsBridge()||!button.closest('#desktop-connections'))return;
  const action=button.dataset.connectionAction,id=button.dataset.connectionId,language=globalThis.AIWSI18n.language;
  if(action==='add'){showDesktopConnectionForm();return;}
  if(action==='edit'){showDesktopConnectionForm(desktopConnections?.connections.find(item=>item.id===id));return;}
  button.disabled=true;
  // The main process confirms, then reloads every window when the active connection changes.
  void desktopConnectionsCall(action,{id,language}).then(()=>loadDesktopConnections()).catch(cause=>error(cause.message)).finally(()=>{button.disabled=false;});
});
