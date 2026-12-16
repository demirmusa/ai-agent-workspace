// AIWS Azure DevOps plugin, browser part: the Azure DevOps connection form of the project form and project settings, the
// board row of a connection's status card and the Azure DevOps texts of the code host settings, registered with
// aiws.codeHosts.register. The server part (src/plugins/azure-devops) registers the "azure-devops" code host. This module
// uses only the `aiws` API and the elements it is given, never page globals. Core form classes only, so it needs no styles.
const HOST = 'azure-devops';

// English for the form's Turkish source texts; the interface language picks one (aiws.i18n).
const EN = {
  'Azure DevOps bağlantısı': 'Azure DevOps connection',
  'Git deposunu algıla': 'Detect Git repository',
  'Azure DevOps erişimini kontrol et': 'Check Azure DevOps access',
  'Proje klasörünün .git origin adresinden Azure Repos deposu, alan yolları ve iş öğesi türleri bulunur.': "Finds the Azure Repos repository, area paths and work item types from the project's Git origin.",
  "Bu projeyi Azure DevOps'a bağla": 'Connect this project to Azure DevOps',
  'Azure Repos deposu': 'Azure Repos repository',
  'Alan yolu (Area Path)': 'Area path',
  'İş öğesi türü': 'Work item type',
  'Özel durum eşlemesi (JSON, isteğe bağlı)': 'Custom state mapping (JSON, optional)',
  'Örnek: {"review":"Resolved","done":"Closed"}. Boş bırakılırsa durumlar iş öğesi türünün durum kategorilerinden eşlenir.': "Example: {\"review\":\"Resolved\",\"done\":\"Closed\"}. Left empty, statuses map through the work item type's state categories.",
  'Tetikleyebilecek gruplar (virgülle, isteğe bağlı)': 'Groups that may trigger (comma separated, optional)',
  'Boş bırakılırsa Contributors ve Project Administrators.': 'Left empty: Contributors and Project Administrators.',
  "Bağlanırken takım projesinin etiketlerini (tag) projeye aktar": "Import the team project's tags into the project when connecting",
  'Bağlı projede görevler seçilen alan yolunda iş öğesi olarak açılır ve durumları eşitlenir. Erişim sunucudaki kişisel erişim belirteci (PAT), Microsoft Entra ID hizmet sorumlusu veya az login ile sağlanır.': "Connected projects create work items under the chosen area path and sync their states. Access uses the server's personal access token, a Microsoft Entra ID service principal or az login.",
  'Git deposu, alan yolları ve iş öğesi türleri bulunuyor…': 'Finding Git repository, area paths and work item types…',
  'Bu klasörde Azure DevOps origin bağlantısı bulunamadı. Yerel proje olarak kullanabilirsin.': 'No Azure DevOps origin found. You can use this as a local project.',
  'Azure DevOps erişimi kontrol ediliyor…': 'Checking Azure DevOps access…',
  'Azure DevOps hesabı: {login} · erişim hazır.': 'Azure DevOps account: {login} · access ready.',
  'Azure DevOps oturumu bulunamadı.': 'No Azure DevOps session found.',
  'Durum eşlemesini geçerli JSON olarak gir.': 'Enter the state mapping as valid JSON.',
  'Durum eşlemesi geçerli görev durumları ve iş öğesi durum adlarından oluşmalı.': 'The state mapping must contain valid task statuses and work item state names.',
  'Azure DevOps deposunu organizasyon/proje/depo biçiminde, alan yolunu ve iş öğesi türünü gir.': 'Enter the Azure DevOps repository as organization/project/repository, the area path and the work item type.',
  'Yerel proje': 'Local project',
  'Etiket aktarımı': 'Tag import',
  "Azure DevOps'tan içe": 'Import from Azure DevOps',
  'Yok': 'None',
  'Bağlı değil': 'Not connected',
  'Pano': 'Board',
};

export function activate(aiws) {
  aiws.i18n.add({ en: EN });
  aiws.codeHosts.register({
    id: HOST,
    texts: {
      connection: { tr: 'Azure Repos deposu ve Azure Boards bağlantısı, eşitleme ve erişim durumu.', en: 'Azure Repos repository and Azure Boards connection, sync and access status.' },
      wizard: { tr: "Klasördeki Azure Repos deposunu algıla, iş öğelerinin eşitleneceği alan yolunu ve türü seç. İstersen proje yerel kalır.", en: "Detect the folder's Azure Repos repository and choose the area path and work item type tasks sync with. The project can also stay local." },
      settings: { tr: 'Bağlı projelerin Azure Boards iş öğesi ve durum eşitlemesi.', en: 'Azure Boards work item and state sync for connected projects.' },
      trigger: { tr: "Bu kelimeyi içeren yeni iş öğesi Hazır olur; iş öğesi yorumundaki istek agent'a iletilir ve cevap yorum olarak yazılır. Bekleyen agent sorusuna iş öğesinden yorumla cevap verebilirsin. Yalnız bağlantının güvenilir gruplarının (varsayılan Contributors ve Project Administrators) üyeleri tetikleyebilir.",
        en: "A new work item containing this word becomes Ready; a request in a work item comment goes to the agent and the answer is posted as a comment. You can answer a pending agent question with a work item comment. Only members of the connection's trusted groups (by default Contributors and Project Administrators) can trigger it." },
    },
    // The board of a connection (work item type under an area path), next to the repository and sync rows the app shows.
    statusRows: project => { const connection = project.connection?.host === HOST ? project.connection : null; return [{ label: aiws.i18n.t('Pano'), value: connection ? `${connection.workItemType} · ${connection.areaPath}` : aiws.i18n.t('Bağlı değil') }]; },
    connectionForm: { render: (container, ctx) => connectionForm(aiws, container, ctx) },
  });
}

/** The Azure DevOps connection form: repository detection with the team project's area paths and work item types, an access
 * check, tag import and the connection fields. Element ids carry ctx.prefix, so the dialog and the settings page keep them apart. */
function connectionForm(aiws, container, ctx) {
  const t = aiws.i18n.t, esc = aiws.ui.esc, api = (path, method = 'GET', body) => aiws.http.api(path, { method, ...(body ? { body } : {}) });
  const format = (source, values) => t(source).replace(/\{(\w+)\}/g, (slot, name) => Object.hasOwn(values, name) ? String(values[name]) : slot);
  const p = ctx.prefix, id = name => `${p}${name}`, saved = ctx.project?.connection?.host === HOST ? ctx.project.connection : null;
  const q = name => container.querySelector(`#${id(name)}`), named = name => container.querySelector(`[name="${name}"]`), checked = name => Boolean(named(name)?.checked), value = name => String(named(name)?.value ?? '').trim();
  const input = (label, name, current = '', extra = '') => `<div class="form-field"><label for="${id(`field-${name}`)}">${esc(label)}</label><input id="${id(`field-${name}`)}" name="${name}" type="text" value="${esc(current)}" ${extra}></div>`;
  const choices = (name, values) => `<datalist id="${id(`${name}-choices`)}">${values.map(entry => `<option value="${esc(entry)}"></option>`).join('')}</datalist>`;
  container.innerHTML = `<section class="repository-detection"><div class="repository-detection-heading"><strong>${esc(t('Azure DevOps bağlantısı'))}</strong><button type="button" id="${id('detect-repository')}" class="button small">${esc(t('Git deposunu algıla'))}</button><button type="button" id="${id('check-azure-auth')}" class="button small ghost">${esc(t('Azure DevOps erişimini kontrol et'))}</button></div><div id="${id('repository-detection-result')}" class="form-hint">${esc(t('Proje klasörünün .git origin adresinden Azure Repos deposu, alan yolları ve iş öğesi türleri bulunur.'))}</div><div id="${id('azure-auth-status')}" class="form-hint" role="status"></div></section>`
    + (saved ? '' : `<label class="checkbox-field"><input type="checkbox" name="importLabels"> ${esc(t('Bağlanırken takım projesinin etiketlerini (tag) projeye aktar'))}</label>`)
    + `<label class="checkbox-field"><input type="checkbox" name="azureEnabled" id="${id('azure-enabled')}" ${saved ? 'checked' : ''}> ${esc(t("Bu projeyi Azure DevOps'a bağla"))}</label><div id="${id('azure-fields')}" ${saved ? '' : 'hidden'}>`
    + input(t('Azure Repos deposu'), 'repository', saved?.repository || '', 'placeholder="organization/project/repository"')
    + `<div class="form-grid">${input(t('Alan yolu (Area Path)'), 'areaPath', saved?.areaPath || '', `list="${id('areaPath-choices')}" placeholder="Project\\Team"`)}${input(t('İş öğesi türü'), 'workItemType', saved?.workItemType || '', `list="${id('workItemType-choices')}" placeholder="User Story"`)}</div><span id="${id('choices')}">${choices('areaPath', [])}${choices('workItemType', [])}</span>`
    + `<div class="form-field"><label for="${id('field-statuses')}">${esc(t('Özel durum eşlemesi (JSON, isteğe bağlı)'))}</label><textarea name="statuses" id="${id('field-statuses')}" placeholder="{}">${esc(JSON.stringify(saved?.statuses || {}, null, 2))}</textarea><small>${esc(t('Örnek: {"review":"Resolved","done":"Closed"}. Boş bırakılırsa durumlar iş öğesi türünün durum kategorilerinden eşlenir.'))}</small></div>`
    + `${input(t('Tetikleyebilecek gruplar (virgülle, isteğe bağlı)'), 'trustedGroups', (saved?.trustedGroups || []).join(', '), 'placeholder="Contributors, Project Administrators"')}<p class="form-hint">${esc(t('Boş bırakılırsa Contributors ve Project Administrators.'))}</p>`
    + `<p class="field-info">${esc(t('Bağlı projede görevler seçilen alan yolunda iş öğesi olarak açılır ve durumları eşitlenir. Erişim sunucudaki kişisel erişim belirteci (PAT), Microsoft Entra ID hizmet sorumlusu veya az login ile sağlanır.'))}</p></div>`;

  q('azure-enabled').onchange = event => { q('azure-fields').hidden = !event.target.checked; };
  q('check-azure-auth').onclick = async () => {
    const status = q('azure-auth-status'); if (!status) return;
    status.textContent = t('Azure DevOps erişimi kontrol ediliyor…');
    try {
      const auth = await aiws.codeHosts.auth(HOST);
      if (!ctx.alive()) return;
      status.textContent = auth.authenticated ? format('Azure DevOps hesabı: {login} · erişim hazır.', { login: auth.login || '?' }) : auth.message || t('Azure DevOps oturumu bulunamadı.');
    } catch (error) { if (ctx.alive()) status.textContent = error.message; }
  };
  let detecting = false;
  const detect = async () => {
    const path = ctx.repositoryPath(); if (!path || detecting) return;
    detecting = true; q('detect-repository').disabled = true; q('repository-detection-result').textContent = t('Git deposu, alan yolları ve iş öğesi türleri bulunuyor…');
    try {
      const result = await api('/repository/detect', 'POST', { path, host: HOST });
      if (!ctx.alive()) return;
      const box = q('repository-detection-result');
      if (!result.repository) { box.textContent = result.warning || t('Bu klasörde Azure DevOps origin bağlantısı bulunamadı. Yerel proje olarak kullanabilirsin.'); return; }
      q('choices').innerHTML = choices('areaPath', result.areaPaths || []) + choices('workItemType', result.workItemTypes || []);
      if (!saved) { q('field-repository').value = result.repository; q('field-areaPath').value = result.project || ''; q('field-workItemType').value = result.workItemType || ''; }
      box.innerHTML = `<div class="detected-repository"><span>◉</span><strong>${esc(result.repository)}</strong><span>${esc(result.defaultBranch || '')}</span></div>${result.warning ? `<p class="form-error">${esc(result.warning)}</p>` : ''}`;
    } catch (error) { if (ctx.alive()) q('repository-detection-result').textContent = error.message; }
    finally { detecting = false; if (ctx.alive()) q('detect-repository').disabled = false; }
  };
  q('detect-repository').onclick = detect;
  ctx.onRepositoryPathChange(detect);
  if (ctx.project?.repositoryPath) void detect();

  let importLabels = false;
  const statusMapping = () => { try { return JSON.parse(value('statuses') || '{}'); } catch { return undefined; } };
  const groups = () => value('trustedGroups').split(',').map(group => group.trim()).filter(Boolean);
  return {
    validate() {
      if (!checked('azureEnabled')) return null;
      const statuses = statusMapping();
      if (statuses === undefined) return t('Durum eşlemesini geçerli JSON olarak gir.');
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses) || Object.entries(statuses).some(([key, name]) => !ctx.taskStatuses.includes(key) || typeof name !== 'string' || !name.trim())) return t('Durum eşlemesi geçerli görev durumları ve iş öğesi durum adlarından oluşmalı.');
      if (!/^[^/\s]+\/[^/]+\/[^/]+$/.test(value('repository')) || !value('areaPath') || !value('workItemType')) return t('Azure DevOps deposunu organizasyon/proje/depo biçiminde, alan yolunu ve iş öğesi türünü gir.');
      return null;
    },
    collect() {
      importLabels = checked('importLabels');
      if (!checked('azureEnabled')) return null;
      const statuses = statusMapping() || {};
      return { repository: value('repository'), areaPath: value('areaPath'), workItemType: value('workItemType'), ...(Object.keys(statuses).length ? { statuses } : {}), ...(groups().length ? { trustedGroups: groups() } : {}) };
    },
    // The first tag import needs the saved, connected project.
    async saved(project) {
      if (!importLabels || saved || project.connection?.host !== HOST) return;
      try { await api(`/projects/${project.id}/labels/import`, 'POST', { overwrite: false }); } catch (error) { aiws.ui.error(error.message); }
    },
    // The new project dialog's summary: what saving will do with Azure DevOps.
    summary() {
      const connected = checked('azureEnabled') && value('repository');
      const rows = [{ label: 'Azure DevOps', value: connected ? `${value('repository')} · ${value('workItemType')} · ${value('areaPath')}` : t('Yerel proje') }];
      if (named('importLabels') && connected) rows.push({ label: t('Etiket aktarımı'), value: checked('importLabels') ? t("Azure DevOps'tan içe") : t('Yok') });
      return rows;
    },
  };
}
