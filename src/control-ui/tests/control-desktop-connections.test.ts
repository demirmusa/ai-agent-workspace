import { describe, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/desktop-connections.js', import.meta.url), 'utf8');
const formFields = readFileSync(new URL('../app/form-fields.js', import.meta.url), 'utf8');
const teamAdmin = readFileSync(new URL('../app/team-admin.js', import.meta.url), 'utf8');
const esc = (value: unknown) => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function mount(connections?: Record<string, any>) {
  const window = new Window({ url: 'http://localhost' }) as any;
  window.aiwsDesktop = connections ? { connections } : undefined;
  window.AIWSI18n = { text: (value: string) => value, format: (value: string, values: Record<string, unknown>) => value.replace(/\{(\w+)\}/g, (_match, name) => String(values[name])), template: (parts: string[], ...values: unknown[]) => parts.reduce((all, part, index) => all + part + (index < values.length ? String(values[index]) : ''), ''), language: 'en' };
  window.esc = esc;
  window.$ = (selector: string, root?: any) => (root ?? window.document).querySelector(selector);
  window.error = vi.fn();
  // The one modal shell: the body goes into the page, and the submit handler is kept for the test to call.
  window.showModal = vi.fn((title: string, body: string, submit: (data: unknown, form: unknown) => Promise<void>) => {
    const modal = window.document.getElementById('modal'); modal.innerHTML = body; modal.dataset.title = title;
    window.submitModal = () => submit(new window.FormData(modal.querySelector('form')), modal.querySelector('form'));
  });
  // team-admin.js gives the real list chips and toolbar; it wires its account menu entry when it loads.
  window.document.body.innerHTML = '<div id="settings"></div><div id="modal"></div><button id="open-team-admin" hidden></button>';
  window.eval(`${formFields};${teamAdmin};${source};window.desktopConnectionsMarkup=desktopConnectionsMarkup;`);
  window.document.getElementById('settings').innerHTML = window.desktopConnectionsMarkup();
  return window;
}
const view = (overrides: Record<string, unknown> = {}) => ({ active: 'c1', encryption: true, connections: [{ id: 'c1', name: 'Cluster <prod>', url: 'https://aiws.example.test', hasToken: true, allowInsecureHttp: false }], ...overrides });
const bridge = (list = view()) => ({ list: vi.fn().mockResolvedValue(list), use: vi.fn().mockResolvedValue({ switched: true }), remove: vi.fn().mockResolvedValue({ removed: true }), save: vi.fn().mockResolvedValue({ saved: {} }), test: vi.fn() });

describe('desktop connections card', () => {
  it('is absent in a browser', () => { expect(mount().document.getElementById('desktop-connections')).toBeNull(); });

  it('lists this computer and the saved connections, marks the one in use, and switches through the bridge', async () => {
    const connections = bridge(), window = mount(connections), find = (selector: string) => window.document.querySelector(selector);
    await vi.waitFor(() => expect(find('[data-connection-row=c1]')).not.toBeNull());
    expect(find('[data-connection-row=c1] .team-admin-name').textContent).toBe('Cluster <prod>');
    expect(find('[data-connection-row=c1] prod')).toBeNull();
    expect(find('[data-connection-row=c1]').getAttribute('aria-current')).toBe('true');
    expect(find('[data-connection-row=c1]').textContent).toContain('Kullanımda');
    expect(find('[data-connection-row=c1] [data-connection-action=use]')).toBeNull();
    expect(find('[data-connection-row=local] [data-connection-action=edit]')).toBeNull();
    find('[data-connection-row=local] [data-connection-action=use]').click();
    expect(connections.use).toHaveBeenCalledWith({ id: 'local', language: 'en' });
    await vi.waitFor(() => expect(connections.list).toHaveBeenCalledTimes(2));
    find('[data-connection-row=c1] [data-connection-action=remove]').click();
    expect(connections.remove).toHaveBeenCalledWith({ id: 'c1', language: 'en' });
  });

  it('shows an AIWS_CONTROL_URL override first and offers no switch while it is set', async () => {
    const window = mount(bridge(view({ environment: { url: 'https://env.example.test', hasToken: true } }))), find = (selector: string) => window.document.querySelector(selector);
    await vi.waitFor(() => expect(find('[data-connection-row=environment]')).not.toBeNull());
    expect(find('.desktop-connections-note').textContent).toContain('AIWS_CONTROL_URL');
    expect(find('[data-connection-row=environment]').getAttribute('aria-current')).toBe('true');
    expect(find('[data-connection-row=c1]').getAttribute('aria-current')).toBeNull();
    expect(window.document.querySelectorAll('[data-connection-action=use]')).toHaveLength(0);
  });

  it('marks unencrypted HTTP with the warning tone and the other chips with none', async () => {
    const window = mount(bridge(view({ connections: [{ id: 'c1', name: 'LAN', url: 'http://aiws.lan:4317', hasToken: true, allowInsecureHttp: true }] }))), find = (selector: string) => window.document.querySelector(selector);
    await vi.waitFor(() => expect(find('[data-connection-row=c1]')).not.toBeNull());
    const chips = [...window.document.querySelectorAll('[data-connection-row=c1] .team-admin-chip')].map((chip: any) => [chip.textContent, chip.dataset.tone ?? null]);
    expect(chips).toEqual([['Kullanımda', null], ['Anahtar kayıtlı', null], ['Şifresiz HTTP', 'needs']]);
  });

  it('adds a connection in the shared modal: tests it, trusts a self-signed certificate and saves; a refused one or one without a UI shows its text', async () => {
    const connections = bridge(view({ connections: [] })), window = mount(connections), find = (selector: string) => window.document.querySelector(selector);
    await vi.waitFor(() => expect(find('[data-connection-action=add]')).not.toBeNull());
    find('[data-connection-action=add]').click();
    expect(window.showModal).toHaveBeenCalledOnce();
    find('#field-connection-name').value = 'Minikube'; find('#field-connection-url').value = 'https://minikube.test'; find('#field-connection-token').value = 'aiws_pat_x';
    const fingerprint = `sha256/${'C'.repeat(43)}=`;
    connections.test.mockResolvedValueOnce({ ok: false, reason: 'certificate', certificate: { fingerprint, subject: '<b>minikube</b>', issuer: 'minikubeCA', validUntil: '2030-01-01T00:00:00.000Z' } }).mockResolvedValueOnce({ ok: true, mode: 'sign-in', user: 'Ada' });
    find('[data-connection-test]').click();
    await vi.waitFor(() => expect(find('[data-connection-trust]')).not.toBeNull());
    expect(connections.test).toHaveBeenCalledWith({ name: 'Minikube', url: 'https://minikube.test', token: 'aiws_pat_x', clearToken: false, allowInsecureHttp: false, certificateFingerprint: '', language: 'en' });
    expect(find('.desktop-connection-certificate').textContent).toContain('<b>minikube</b>');
    expect(find('.desktop-connection-certificate b')).toBeNull();
    find('[data-connection-trust]').click();
    expect(find('#field-connection-fingerprint').value).toBe(fingerprint);
    await vi.waitFor(() => expect(find('#desktop-connection-test-result').dataset.state).toBe('ok'));
    expect(connections.test).toHaveBeenLastCalledWith(expect.objectContaining({ certificateFingerprint: fingerprint }));
    expect(find('#desktop-connection-test-result').textContent).toContain('Ada');
    // The unencrypted-HTTP warning follows its checkbox.
    const insecure = find('[data-connection-insecure]'); insecure.checked = true; insecure.dispatchEvent(new window.Event('change'));
    expect(find('[data-connection-insecure-note]').hidden).toBe(false);
    connections.save.mockResolvedValueOnce({ error: 'insecure-http' });
    await expect(window.submitModal()).rejects.toThrow('https');
    await window.submitModal();
    expect(connections.save).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Minikube', allowInsecureHttp: true, certificateFingerprint: fingerprint }));
    connections.save.mockResolvedValueOnce({ canceled: true });
    await expect(window.submitModal()).rejects.toThrow('Kaydetmeden');
    // A test the main process asked about and the user declined (from a remote service's page) is not a failure.
    connections.test.mockResolvedValueOnce({ canceled: true });
    find('[data-connection-test]').click();
    await vi.waitFor(() => expect(find('#desktop-connection-test-result').textContent).toBe('Test edilmedi.'));
    expect(find('#desktop-connection-test-result').dataset.state).toBeUndefined();
    // A service without its UI (chart ui.mode=none) is a failure with its own text, not "Connected".
    connections.test.mockResolvedValueOnce({ ok: false, reason: 'no-ui' });
    find('[data-connection-test]').click();
    await vi.waitFor(() => expect(find('#desktop-connection-test-result').dataset.state).toBe('failed'));
    expect(find('#desktop-connection-test-result').textContent).toContain('arayüzü olmadan');
  });

  it('edits a saved connection without ever showing its token, and removes Electron’s IPC prefix from errors', async () => {
    const connections = bridge(), window = mount(connections), find = (selector: string) => window.document.querySelector(selector);
    await vi.waitFor(() => expect(find('[data-connection-action=edit]')).not.toBeNull());
    find('[data-connection-action=edit]').click();
    expect(find('#field-connection-token').value).toBe('');
    expect(find('#field-connection-token').placeholder).toBe('Kayıtlı anahtar korunur');
    expect(find('[name=clearToken]')).not.toBeNull();
    connections.save.mockRejectedValueOnce(new Error("Error invoking remote method 'aiws:connections-save': Error: Untrusted connections request."));
    await expect(window.submitModal()).rejects.toThrow(/^Untrusted connections request\.$/);
    expect(connections.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1', name: 'Cluster <prod>' }));
    expect(connections.save.mock.calls[0]![0]).not.toHaveProperty('token');
  });
});
