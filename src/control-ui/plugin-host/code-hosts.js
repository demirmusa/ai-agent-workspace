/* Code host UI (aiws.codeHosts.register): the parts of the project form, project settings and Settings → Git that belong to a
 * code host plugin. The app shell renders the host-neutral frame (one subtab per enabled code host, the connection status
 * card, the sync settings) from state.codeHosts and calls these hooks for the host's own parts: its connection form, the
 * status rows of a connection and its texts. A registration is keyed by the server code host id it serves. */
(function (global) {
  'use strict';
  const kit = global.AIWSPluginKit, host = kit.host, { entries, guard, localized, appContext, clone } = kit;
  // Connection form handles by the form they were mounted in: { entry, ctx, handle } per mounted host.
  const forms = new WeakMap();
  const hostEntry = id => entries('codeHosts').find(entry => entry.def.id === id) || null;
  const hostInfo = id => clone((host.bridge?.state().codeHosts || []).find(item => item.id === id) || { id, name: id, capabilities: [] });
  /** The ids of the hosts whose plugin contributes interface parts, so a page built before a plugin loaded can rebuild. */
  function codeHostUiIds() { return entries('codeHosts').map(entry => entry.def.id); }
  /** One of a host's texts (connection, wizard, settings, trigger) in the interface language, or '' when it gives none. */
  function codeHostText(id, name) { const value = hostEntry(id)?.def.texts?.[name]; return value ? localized(value) : ''; }
  /** Mounts a host's connection form into container; options: { form, project, prefix, alive, repositoryPath, projectName, onRepositoryPathChange, taskStatuses }. */
  function mountConnectionForm(container, id, options = {}) {
    const entry = hostEntry(id), render = entry?.def.connectionForm?.render;
    if (!container || !options.form || typeof render !== 'function') return false;
    const ctx = { ...appContext(entry.plugin), host: hostInfo(id), project: options.project ? clone(options.project) : null, mode: options.project ? 'edit' : 'create', prefix: options.prefix || '',
      alive: () => container.isConnected && (!options.alive || options.alive()), repositoryPath: () => options.repositoryPath?.() || '', projectName: () => options.projectName?.() || '', onRepositoryPathChange: fn => options.onRepositoryPathChange?.(fn), taskStatuses: [...(options.taskStatuses || [])] };
    const handle = guard(entry.plugin, `codeHost ${id} connectionForm render`, () => render.call(entry.def.connectionForm, container, ctx));
    let list = forms.get(options.form); if (!list) forms.set(options.form, list = []);
    list.push({ entry, ctx, handle: handle && typeof handle === 'object' ? handle : {} });
    return true;
  }
  /** The project's connection from the mounted host forms: undefined keeps the saved one, null disconnects, an object (its host
   * filled in) connects. A host's validate() message stops the save, so this hook is not wrapped: the message must reach the form. */
  function collectConnection(form) {
    let result;
    for (const { entry, ctx, handle } of forms.get(form) || []) {
      const problem = handle.validate ? guard(entry.plugin, `codeHost ${entry.def.id} validate`, () => handle.validate(), null) : null;
      if (problem) throw new Error(localized(problem));
      const value = handle.collect ? guard(entry.plugin, `codeHost ${entry.def.id} collect`, () => handle.collect()) : undefined;
      if (value === undefined) continue;
      // A host whose form is off disconnects only its own connection, never another host's.
      if (value === null) { if (result === undefined && (!ctx.project?.connection || ctx.project.connection.host === entry.def.id)) result = null; continue; }
      if (result) throw new Error(kit.t('Bir proje yalnız bir kod barındırıcıya bağlanabilir.'));
      result = { ...clone(value), host: entry.def.id };
    }
    return result;
  }
  /** After the project was created or saved: each host form's saved(project), for connecting flows that need the project first. */
  async function connectionSaved(form, project) {
    for (const { entry, handle } of forms.get(form) || []) if (handle.saved) await guard(entry.plugin, `codeHost ${entry.def.id} saved`, () => handle.saved(clone(project)));
  }
  /** Summary rows ({ label, value }) of the host forms, for the new project dialog's last step. */
  function connectionSummary(form) {
    const rows = [];
    for (const { entry, handle } of forms.get(form) || []) for (const row of (handle.summary ? guard(entry.plugin, `codeHost ${entry.def.id} summary`, () => handle.summary(), []) : []) || []) rows.push({ label: localized(row.label), value: localized(row.value) });
    return rows;
  }
  /** The host's own rows ({ label, value }) of a project's connection status card. */
  function connectionStatusRows(id, project) {
    const entry = hostEntry(id);
    if (!entry?.def.statusRows) return [];
    return (guard(entry.plugin, `codeHost ${id} statusRows`, () => entry.def.statusRows(clone(project), { ...appContext(entry.plugin), host: hostInfo(id) }), []) || []).map(row => ({ label: localized(row.label), value: localized(row.value) }));
  }
  Object.assign(kit, { codeHostUiIds, codeHostText, mountConnectionForm, collectConnection, connectionSaved, connectionSummary, connectionStatusRows });
})(window);
