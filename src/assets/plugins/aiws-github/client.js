// AIWS GitHub plugin, browser part: the GitHub connection form of the project form and project settings, the rows of a
// GitHub connection's status card and the GitHub texts of the code host settings, registered with aiws.codeHosts.register.
// The server part (src/plugins/github) registers the "github" code host. This module uses only the `aiws` API and the
// elements it is given, never page globals.
const HOST = 'github';

// English for the form's Turkish source texts; the interface language picks one (aiws.i18n).
const EN = {
  'GitHub bağlantısı': 'GitHub connection',
  'Git deposunu algıla': 'Detect Git repository',
  'GitHub yetkisini kontrol et': 'Check GitHub access',
  'Proje klasörünün .git origin adresinden depo ve Projects bağlantıları bulunur.': "Finds repository and Projects connections from the project's Git origin.",
  'Etiketler': 'Tags',
  'Bağlanırken GitHub deposundaki etiketleri projeye aktar': "Import the repository's GitHub labels into the project when connecting",
  'Projenin etiketlerini GitHub deposuna aktar': "Export the project's labels to the GitHub repository",
  "Bu projeyi GitHub'a bağla": 'Connect this project to GitHub',
  'Gelişmiş / manuel GitHub ayarları': 'Advanced / manual GitHub settings',
  'GitHub deposu': 'GitHub repository',
  'Project sahibi': 'Project owner',
  'Kullanıcı veya organizasyon': 'User or organization',
  'Project numarası': 'Project number',
  'Sahip türü': 'Owner type',
  'Kullanıcı': 'User',
  'Organizasyon': 'Organization',
  'Project durum alanı': 'Project status field',
  'Özel durum eşlemesi (JSON, isteğe bağlı)': 'Custom status mapping (JSON, optional)',
  'Örnek: {"backlog":"Todo","running":"In Progress","done":"Done"}': 'Example: {"backlog":"Todo","running":"In Progress","done":"Done"}',
  'Bağlı projede görevler GitHub issue olarak açılır ve Projects durumları eşitlenir. GitHub erişimi sunucudaki gh oturumu veya AIWS_GITHUB_TOKEN ile sağlanır.': "Connected projects create GitHub issues and sync Projects statuses. GitHub access uses the server's gh session or AIWS_GITHUB_TOKEN.",
  'Git deposu ve erişilebilir projeler bulunuyor…': 'Finding Git repository and accessible projects…',
  'Bu klasörde GitHub origin bağlantısı bulunamadı. Yerel proje olarak kullanabilirsin.': 'No GitHub origin found. You can use this as a local project.',
  "GitHub'da yeni depo ve Project oluştur, bağla": 'Create and connect a new GitHub repository and Project',
  'Depo adı': 'Repository name',
  'Herkese açık depo': 'Public repository',
  'Kaydettiğinde depo oluşturulur, origin olarak eklenir, commit varsa mevcut branch gönderilir ve görevler için bir GitHub Project panosu açılır.': 'On save, the repository is created and added as origin, the current branch is pushed when commits exist, and a GitHub Project board is created for tasks.',
  'Mevcut bağlantıyı koru': 'Keep existing connection',
  'Şimdilik yerelde tut': 'Keep local for now',
  ' · depoya bağlı': ' · linked to repository',
  '+ Yeni GitHub Project oluştur ve bağla': '+ Create and connect a GitHub Project',
  'Kaydettiğinde seçili projeye bağlanır. Depo sahibi ve proje numarasını otomatik bulduk.': 'Connects to the selected project when saved. Repository owner and project number were detected automatically.',
  'GitHub erişimi kontrol ediliyor…': 'Checking GitHub access…',
  'GitHub hesabı: @{login} · depo ve Projects yetkisi hazır.': 'GitHub account: @{login} · repository and Projects access ready.',
  'Eksik GitHub yetkileri: {scopes}': 'Missing GitHub scopes: {scopes}',
  'GitHub oturumu bulunamadı.': 'No GitHub session found.',
  'GitHub yetkisi ver': 'Grant GitHub access',
  'Durum eşlemesini geçerli JSON olarak gir.': 'Enter the status mapping as valid JSON.',
  'Durum eşlemesi geçerli görev durumları ve GitHub seçenek adlarından oluşmalı.': 'Status mapping must contain valid task statuses and GitHub option names.',
  'GitHub deposunu owner/repository biçiminde, sahibi ve Project numarasını gir.': 'Enter the GitHub repository as owner/repository, its owner and Project number.',
  'Yeni depo oluşturulacak': 'A new repository will be created',
  'Herkese açık': 'Public',
  'Gizli': 'Private',
  'Yerel proje': 'Local project',
  'Etiket aktarımı': 'Label transfer',
  'GitHub’dan içe': 'Import from GitHub',
  'GitHub’a dışa': 'Export to GitHub',
  'Yok': 'None',
  'Bağlı değil': 'Not connected',
};

export function activate(aiws) {
  aiws.i18n.add({ en: EN });
  aiws.codeHosts.register({
    id: HOST,
    texts: {
      connection: { tr: 'Depo ve GitHub Projects bağlantısı, eşitleme ve yetki durumu.', en: 'Repository and GitHub Projects connection, sync and access status.' },
      wizard: { tr: 'Klasördeki Git deposunu algıla, GitHub Projects panosuna bağlan veya yeni depo oluştur. İstersen proje yerel kalır.', en: "Detect the folder's Git repository, connect a GitHub Projects board or create a new repository. The project can also stay local." },
      settings: { tr: 'Bağlı projelerin GitHub Projects ve issue eşitlemesi.', en: 'GitHub Projects and issue sync for connected projects.' },
      trigger: { tr: "Bu kelimeyi içeren yeni issue Hazır olur; issue yorumundaki istek agent'a iletilir ve cevap yorum olarak yazılır. Bekleyen agent sorusuna issue'dan yorumla cevap verebilirsin. Yalnız depo sahibi, üyeler ve collaborator'lar tetikleyebilir.",
        en: 'A new issue containing this word becomes Ready; a request in an issue comment goes to the agent and the answer is posted as a comment. You can answer a pending agent question with an issue comment. Only the repository owner, members and collaborators can trigger it.' },
    },
    // The GitHub Projects board of a connection, next to the repository and sync rows the app shows.
    statusRows: project => { const connection = project.connection?.host === HOST ? project.connection : null; return [{ label: 'GitHub Project', value: connection ? `${connection.owner} · #${connection.number}` : aiws.i18n.t('Bağlı değil') }]; },
    connectionForm: { render: (container, ctx) => connectionForm(aiws, container, ctx) },
  });
}

/** The GitHub connection form: repository detection with the accessible Projects boards, a new repository, access checks,
 * label transfer and the manual fields. Element ids carry ctx.prefix, so the dialog and the settings page keep them apart. */
function connectionForm(aiws, container, ctx) {
  const t = aiws.i18n.t, esc = aiws.ui.esc, api = (path, method = 'GET', body) => aiws.http.api(path, { method, ...(body ? { body } : {}) });
  const format = (source, values) => t(source).replace(/\{(\w+)\}/g, (slot, name) => Object.hasOwn(values, name) ? String(values[name]) : slot);
  const p = ctx.prefix, id = name => `${p}${name}`, saved = ctx.project?.connection?.host === HOST ? ctx.project.connection : null;
  const q = name => container.querySelector(`#${id(name)}`), named = name => container.querySelector(`[name="${name}"]`), checked = name => Boolean(named(name)?.checked), value = name => String(named(name)?.value ?? '').trim();
  const input = (label, name, current = '', type = 'text', extra = '') => `<div class="form-field"><label for="${id(`field-${name}`)}">${esc(label)}</label><input id="${id(`field-${name}`)}" name="${name}" type="${type}" value="${esc(current)}" ${extra}></div>`;
  container.innerHTML = `<section class="repository-detection"><div class="repository-detection-heading"><strong>${esc(t('GitHub bağlantısı'))}</strong><button type="button" id="${id('detect-repository')}" class="button small">${esc(t('Git deposunu algıla'))}</button><button type="button" id="${id('check-github-auth')}" class="button small ghost">${esc(t('GitHub yetkisini kontrol et'))}</button></div><div id="${id('repository-detection-result')}" class="form-hint">${esc(t('Proje klasörünün .git origin adresinden depo ve Projects bağlantıları bulunur.'))}</div><div id="${id('github-auth-status')}" class="form-hint" role="status"></div></section>`
    + (saved ? '' : `<fieldset class="github-label-options"><legend>${esc(t('Etiketler'))}</legend><label class="checkbox-field"><input type="checkbox" name="importLabels" checked> ${esc(t('Bağlanırken GitHub deposundaki etiketleri projeye aktar'))}</label><label class="checkbox-field"><input type="checkbox" name="exportLabels"> ${esc(t('Projenin etiketlerini GitHub deposuna aktar'))}</label></fieldset>`)
    + `<label class="checkbox-field"><input type="checkbox" name="githubEnabled" id="${id('github-enabled')}" ${saved ? 'checked' : ''}> ${esc(t("Bu projeyi GitHub'a bağla"))}</label><details class="github-advanced" id="${id('github-advanced')}"><summary>${esc(t('Gelişmiş / manuel GitHub ayarları'))}</summary><div id="${id('github-fields')}" ${saved ? '' : 'hidden'}>`
    + `${input(t('GitHub deposu'), 'repository', saved?.repository || '', 'text', 'placeholder="owner/repository"')}<div class="form-grid">${input(t('Project sahibi'), 'owner', saved?.owner || '', 'text', `placeholder="${esc(t('Kullanıcı veya organizasyon'))}"`)}${input(t('Project numarası'), 'number', saved?.number || '', 'number', 'min="1" placeholder="1"')}</div>`
    + `<div class="form-field"><label for="${id('field-ownerType')}">${esc(t('Sahip türü'))}</label><select id="${id('field-ownerType')}" name="ownerType"><option value="user" ${saved?.ownerType !== 'organization' ? 'selected' : ''}>${esc(t('Kullanıcı'))}</option><option value="organization" ${saved?.ownerType === 'organization' ? 'selected' : ''}>${esc(t('Organizasyon'))}</option></select></div>`
    + `${input(t('Project durum alanı'), 'statusField', saved?.statusField || 'Status')}<div class="form-field"><label for="${id('field-statuses')}">${esc(t('Özel durum eşlemesi (JSON, isteğe bağlı)'))}</label><textarea name="statuses" id="${id('field-statuses')}" placeholder="{}">${esc(JSON.stringify(saved?.statuses || {}, null, 2))}</textarea><small>${esc(t('Örnek: {"backlog":"Todo","running":"In Progress","done":"Done"}'))}</small></div>`
    + `<p class="field-info">${esc(t('Bağlı projede görevler GitHub issue olarak açılır ve Projects durumları eşitlenir. GitHub erişimi sunucudaki gh oturumu veya AIWS_GITHUB_TOKEN ile sağlanır.'))}</p></div></details>`;

  q('github-enabled').onchange = event => { q('github-fields').hidden = !event.target.checked; if (event.target.checked) q('github-advanced').open = true; };
  const checkAuth = async () => {
    const status = q('github-auth-status'); if (!status) return;
    status.textContent = t('GitHub erişimi kontrol ediliyor…');
    try {
      const auth = await aiws.codeHosts.auth(HOST);
      if (!ctx.alive()) return;
      if (auth.authenticated && !auth.missing.length) { status.textContent = format('GitHub hesabı: @{login} · depo ve Projects yetkisi hazır.', { login: auth.login || '?' }); return; }
      status.innerHTML = `<span>${esc(auth.authenticated ? format('Eksik GitHub yetkileri: {scopes}', { scopes: auth.missing.join(', ') }) : auth.message || t('GitHub oturumu bulunamadı.'))}</span> <button type="button" class="button small" id="${id('authorize-github')}">${esc(t('GitHub yetkisi ver'))}</button>`;
      q('authorize-github').onclick = async () => { try { const result = await aiws.codeHosts.authorize(HOST); aiws.ui.toast(result.message); if (!result.launched && ctx.alive()) q('github-auth-status').textContent = result.message; } catch (error) { aiws.ui.error(error.message); } };
    } catch (error) { if (ctx.alive()) status.textContent = error.message; }
  };
  let detecting = false;
  const detect = async () => {
    const path = ctx.repositoryPath(); if (!path || detecting) return;
    detecting = true; q('detect-repository').disabled = true; q('repository-detection-result').textContent = t('Git deposu ve erişilebilir projeler bulunuyor…');
    try {
      const result = await api('/repository/detect', 'POST', { path });
      if (!ctx.alive()) return;
      const box = q('repository-detection-result');
      if (!result.repository) {
        box.textContent = result.warning || t('Bu klasörde GitHub origin bağlantısı bulunamadı. Yerel proje olarak kullanabilirsin.');
        if (result.canCreateRepository) {
          box.insertAdjacentHTML('beforeend', `<label class="checkbox-field"><input type="checkbox" name="createRepository" id="${id('create-repository')}"> ${esc(t("GitHub'da yeni depo ve Project oluştur, bağla"))}</label><div class="form-field"><label for="${id('field-repositoryName')}">${esc(t('Depo adı'))}</label><input id="${id('field-repositoryName')}" name="repositoryName" value="${esc(result.suggestedName || '')}"></div><label class="checkbox-field"><input type="checkbox" name="repositoryPublic"> ${esc(t('Herkese açık depo'))}</label><p class="form-hint">${esc(t('Kaydettiğinde depo oluşturulur, origin olarak eklenir, commit varsa mevcut branch gönderilir ve görevler için bir GitHub Project panosu açılır.'))}</p>`);
          q('create-repository').onchange = event => { if (event.target.checked) void checkAuth(); };
        }
        return;
      }
      if (!saved) { q('field-repository').value = result.repository; q('field-owner').value = result.owner || result.repository.split('/')[0]; q('field-ownerType').value = result.ownerType || 'user'; if (result.suggestedProject) q('field-number').value = result.suggestedProject; }
      box.innerHTML = `<div class="detected-repository"><span>◉</span><strong>${esc(result.repository)}</strong><span>${esc(result.defaultBranch || '')}</span></div>${result.warning ? `<p class="form-error">${esc(result.warning)}</p>` : ''}<label class="form-field" for="${id('connection-project')}">GitHub Project<select id="${id('connection-project')}" name="connectionProject"><option value="">${esc(saved ? t('Mevcut bağlantıyı koru') : t('Şimdilik yerelde tut'))}</option>${(result.projects || []).map(project => `<option value="${esc(project.id)}" data-project-number="${esc(project.number)}" data-owner="${esc(project.owner)}" data-owner-type="${esc(project.ownerType)}" >${esc(project.title)} · ${esc(project.owner)}${project.linked ? esc(t(' · depoya bağlı')) : ''}</option>`).join('')}<option value="create">${esc(t('+ Yeni GitHub Project oluştur ve bağla'))}</option></select></label><p class="form-hint">${esc(t('Kaydettiğinde seçili projeye bağlanır. Depo sahibi ve proje numarasını otomatik bulduk.'))}</p>`;
    } catch (error) { if (ctx.alive()) q('repository-detection-result').textContent = error.message; }
    finally { detecting = false; if (ctx.alive()) q('detect-repository').disabled = false; }
  };
  q('check-github-auth').onclick = checkAuth;
  q('detect-repository').onclick = detect;
  ctx.onRepositoryPathChange(detect);
  if (ctx.project?.repositoryPath) void detect();

  // The choices collect() read before the save, for saved() to connect with.
  let choices = null;
  const statusMapping = () => { try { return JSON.parse(value('statuses') || '{}'); } catch { return undefined; } };
  return {
    validate() {
      if (!checked('githubEnabled')) return null;
      const statuses = statusMapping();
      if (statuses === undefined) return t('Durum eşlemesini geçerli JSON olarak gir.');
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses) || Object.entries(statuses).some(([key, name]) => !ctx.taskStatuses.includes(key) || typeof name !== 'string')) return t('Durum eşlemesi geçerli görev durumları ve GitHub seçenek adlarından oluşmalı.');
      if (!/^[^/\s]+\/[^/\s]+$/.test(value('repository')) || !value('owner') || !(Number(value('number')) >= 1)) return t('GitHub deposunu owner/repository biçiminde, sahibi ve Project numarasını gir.');
      return null;
    },
    collect() {
      const option = named('connectionProject')?.selectedOptions?.[0];
      choices = { importLabels: checked('importLabels'), exportLabels: checked('exportLabels'), createRepository: checked('createRepository'), repositoryPublic: checked('repositoryPublic'), repositoryName: value('repositoryName'),
        project: value('connectionProject'), metadata: option ? { ...option.dataset } : null, manual: checked('githubEnabled') };
      if (!choices.manual) return null;
      return { repository: value('repository'), owner: value('owner'), number: Number(value('number')), ownerType: value('ownerType'), statusField: value('statusField') || 'Status', statuses: statusMapping() };
    },
    // Connecting to a chosen or new board, or a new repository, needs the saved project; so does the first label transfer.
    async saved(project) {
      if (!choices) return;
      const labels = { importLabels: choices.importLabels, exportLabels: choices.exportLabels };
      try {
        if (choices.createRepository) await api(`/projects/${project.id}/connect`, 'POST', { ...labels, createRepository: true, repositoryPrivate: !choices.repositoryPublic, projectTitle: project.name, ...(choices.repositoryName ? { repositoryName: choices.repositoryName } : {}) });
        else if (choices.project) await api(`/projects/${project.id}/connect`, 'POST', { ...labels, ...(choices.project === 'create' ? { createProject: true, projectTitle: project.name } : { projectNumber: Number(choices.metadata?.projectNumber), projectOwner: choices.metadata?.owner, projectOwnerType: choices.metadata?.ownerType }) });
        else if (choices.manual && !saved) { if (labels.importLabels) await api(`/projects/${project.id}/labels/import`, 'POST', { overwrite: false }); if (labels.exportLabels) await api(`/projects/${project.id}/labels/export`, 'POST', {}); }
      } catch (error) { aiws.ui.error(error.message); }
    },
    // The new project dialog's summary: what saving will do with GitHub.
    summary() {
      const connection = named('connectionProject'), manual = checked('githubEnabled') && value('repository');
      const choice = checked('createRepository') ? `${t('Yeni depo oluşturulacak')}: ${value('repositoryName') || ctx.projectName()} · ${checked('repositoryPublic') ? t('Herkese açık') : t('Gizli')}`
        : connection?.value ? connection.selectedOptions[0]?.textContent.trim() || '' : manual ? `${manual} · #${value('number') || '?'}` : t('Yerel proje');
      const rows = [{ label: 'GitHub', value: choice }];
      if (named('importLabels') && choice !== t('Yerel proje')) rows.push({ label: t('Etiket aktarımı'), value: [checked('importLabels') && t('GitHub’dan içe'), checked('exportLabels') && t('GitHub’a dışa')].filter(Boolean).join(' · ') || t('Yok') });
      return rows;
    },
  };
}
