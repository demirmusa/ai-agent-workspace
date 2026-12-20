import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { kubernetesSettingsFromEnv } from '../execution-backends/kubernetes.js';
import { CONTROLLER_CLAIMS_ENV, CONTROLLER_ID_ENV } from '../service/code-host-claims.js';
import { GITHUB_WEBHOOK_ENV } from '../../plugins/github/webhooks.js';
import { GITHUB_HOST } from '../../plugins/github/api.js';
import { publicOrigin, signInOptionsFromEnv } from '../auth/authentication.js';
import { uiFromEnv } from '../server.js';
import { DEFAULT_UI_PORT } from '../../shared/core/control-endpoint.js';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { PROXY_SECRET_MIN_LENGTH } from '../http/request.js';

// The Helm chart deploys the service with the Kubernetes execution backend; these checks keep it in step with the
// server's settings, the published images and the documented Role. Rendering needs `helm` on PATH (CI installs it).
const root = fileURLToPath(new URL('../../../', import.meta.url));
const chartPath = `${root}src/control-server/helm/aiws-control`;
const read = (path: string): string => readFileSync(root + path, 'utf8');
const helm = spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0;

// Helm prints a template's text with the line endings of its file, which a Windows checkout writes as CRLF.
const lf = (text: string): string => text.replace(/\r\n/g, '\n');

type Manifest = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string; labels?: Record<string, string> }; [key: string]: any };
function render(release: string, namespace: string, ...args: string[]): Manifest[] {
  const output = execFileSync('helm', ['template', release, chartPath, '--namespace', namespace, ...args], { encoding: 'utf8' });
  return parseAllDocuments(output).map((document) => document.toJS() as Manifest).filter(Boolean);
}
function renderError(...args: string[]): string {
  const result = spawnSync('helm', ['template', 'aiws', chartPath, '--namespace', 'aiws', ...args], { encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  return lf(result.stderr);
}
// The install notes, rendered without a cluster (no kubeconfig): lookups find nothing, as in `helm template`.
function notes(...args: string[]): string {
  const output = lf(execFileSync('helm', ['install', 'aiws', chartPath, '--namespace', 'aiws', '--dry-run=client', ...args], { encoding: 'utf8', env: { ...process.env, KUBECONFIG: `${chartPath}/no-kubeconfig` } }));
  return output.slice(output.indexOf('NOTES:'));
}
const find = (manifests: Manifest[], kind: string, name?: string): Manifest[] => manifests.filter((item) => item.kind === kind && (!name || item.metadata.name === name));
const one = (manifests: Manifest[], kind: string, name?: string): Manifest => {
  const found = find(manifests, kind, name);
  expect(found, `${kind} ${name ?? ''}`).toHaveLength(1);
  return found[0]!;
};
type EnvVar = { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } };
/** The Deployment of one part of the release: the service (`control`) or the separate UI (`ui`). */
const deployment = (manifests: Manifest[], component: 'control' | 'ui' = 'control'): Manifest => {
  const found = find(manifests, 'Deployment').filter((item) => item.metadata.labels?.['app.kubernetes.io/component'] === component);
  expect(found, `${component} Deployment`).toHaveLength(1);
  return found[0]!;
};
const controlContainer = (manifests: Manifest[], component: 'control' | 'ui' = 'control') => deployment(manifests, component).spec.template.spec.containers[0];
const plainEnv = (manifests: Manifest[], component: 'control' | 'ui' = 'control'): Record<string, string> =>
  Object.fromEntries((controlContainer(manifests, component).env as EnvVar[]).filter((item) => item.value !== undefined).map((item) => [item.name, item.value!]));
const matches = (selector: Record<string, string>, labels: Record<string, string>): boolean => Object.entries(selector).every(([key, value]) => labels[key] === value);

describe('helm chart', () => {
  it('deploys the published images of the package version', () => {
    const chart = parse(read('src/control-server/helm/aiws-control/Chart.yaml'));
    const values = parse(read('src/control-server/helm/aiws-control/values.yaml'));
    expect(chart.appVersion).toBe(JSON.parse(read('src/package.json')).version);
    const images = (parse(read('.github/workflows/container-images.yml')).jobs.publish.strategy.matrix.include as Array<{ target: string; image: string }>);
    const published = Object.fromEntries(images.map((item) => [item.target, item.image]));
    // The worker image is derived from the server repository by appending -worker (templates/_helpers.tpl).
    expect(values.image.repository).toBe(`ghcr.io/demirmusa/${published.server}`);
    expect(`${published.server}-worker`).toBe(published.worker);
  });

  it('grants the service exactly the Role documented for Kubernetes workers', () => {
    const wiki = read('wiki/Configuration.md');
    const documented = parse(/```yaml\r?\n([\s\S]*?)```/.exec(wiki.slice(wiki.indexOf('## Kubernetes workers')))![1]!);
    const template = read('src/control-server/helm/aiws-control/templates/rbac.yaml');
    const rules = parse(`rules:\n${/^rules:\r?\n([\s\S]*?)^---\r?$/m.exec(template)![1]}`);
    expect(documented.kind).toBe('Role');
    expect(rules.rules).toEqual(documented.rules);
    // Events are only read (the workers list explains a worker that does not start), and no rule names everything.
    expect(rules.rules).toContainEqual({ apiGroups: [''], resources: ['events'], verbs: ['get', 'list', 'watch'] });
    for (const rule of rules.rules as Array<{ resources: string[]; verbs: string[] }>) expect([...rule.resources, ...rule.verbs]).not.toContain('*');
  });

  it('lints and renders the chart in CI for both modes', () => {
    const workflow = parse(read('.github/workflows/helm-chart.yml'));
    const steps = workflow.jobs.chart.steps as Array<{ uses?: string; run?: string }>;
    const script = steps.map((step) => step.run ?? '').join('\n');
    expect(script).toContain('helm lint --strict');
    expect(script).toContain('examples/single-controller.yaml');
    expect(script).toContain('examples/per-team.yaml');
    expect(script).toContain('kubeconform -strict');
    expect(script).toContain('npx vitest run control-server/tests/control-helm-chart.test.ts');
    expect(workflow.on.pull_request.paths).toContain('src/control-server/helm/**');
    for (const step of steps.filter((item) => item.uses)) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it.skipIf(!helm)('runs the service as one non-root replica with the Kubernetes backend settings', () => {
    const manifests = render('aiws-control', 'aiws');
    const deployment = one(manifests, 'Deployment');
    expect(deployment.spec.replicas).toBe(1);
    expect(deployment.spec.strategy).toEqual({ type: 'Recreate' });
    const pod = deployment.spec.template.spec, container = controlContainer(manifests);
    expect(pod).toMatchObject({ serviceAccountName: 'aiws-control', automountServiceAccountToken: true,
      securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } } });
    expect(container.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    expect(container.image).toBe('ghcr.io/demirmusa/aiws-control:0.2.0');
    // The server reads what the chart sets: the runs namespace, the provider Secret and the Job TTL.
    const env = plainEnv(manifests);
    expect(kubernetesSettingsFromEnv(env)).toEqual({ connection: { namespace: 'aiws-runs' }, providerSecret: 'aiws-provider-keys', ttlSeconds: 600 });
    expect(env).toMatchObject({ AIWS_CONTROL_EXECUTION_MODE: 'kubernetes', AIWS_CONTROL_DATA_DIR: '/data', AIWS_CONTROL_DOCKER_IMAGE: 'ghcr.io/demirmusa/aiws-control-worker:0.2.0' });
    expect(container.resources).toMatchObject({ requests: { cpu: '100m', memory: '192Mi' }, limits: { memory: '1536Mi' } });
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=768 --max-semi-space-size=4');
    // Workers reach the service at its Service's cluster address.
    const service = one(manifests, 'Service');
    expect(new URL(env.AIWS_CONTROL_AGENT_URL!)).toMatchObject({ hostname: 'aiws-control.aiws.svc.cluster.local', port: String(service.spec.ports[0].port) });
    for (const [key, value] of Object.entries(service.spec.selector)) expect(deployment.spec.template.metadata.labels[key]).toBe(value);
    const token = (container.env as EnvVar[]).find((item) => item.name === 'AIWS_CONTROL_TOKEN')!;
    expect(token.valueFrom?.secretKeyRef).toEqual({ name: 'aiws-control-control-token', key: 'token' });
    expect(one(manifests, 'Secret', 'aiws-control-control-token').data.token).toMatch(/^[A-Za-z0-9+/=]{64}$/);
    expect(one(manifests, 'PersistentVolumeClaim').metadata.name).toBe(pod.volumes.find((item: { name: string }) => item.name === 'data').persistentVolumeClaim.claimName);
  });

  it.skipIf(!helm)('renders the smaller controller budget from the wiki without changing the native UI', () => {
    const wiki = read('wiki/Kubernetes-Deployment.md');
    const values = parse(/```yaml\r?\n([\s\S]*?)```/.exec(wiki.slice(wiki.indexOf('## Controller memory')))![1]!);
    const manifests = render('aiws-control', 'aiws', '--set', 'ui.mode=separate', '--set-json', JSON.stringify(values));
    expect(controlContainer(manifests).resources.limits.memory).toBe('1Gi');
    expect(plainEnv(manifests).NODE_OPTIONS).toBe('--max-old-space-size=512 --max-semi-space-size=4');
    expect(plainEnv(manifests, 'ui')).not.toHaveProperty('NODE_OPTIONS');
  });

  it.skipIf(!helm)('keeps secrets out of plain values and gives the service rights only in the runs namespace', () => {
    for (const manifests of [render('aiws-control', 'aiws'), render('aiws-control', 'aiws', '-f', `${chartPath}/examples/single-controller.yaml`), render('aiws-control', 'aiws', '-f', `${chartPath}/examples/per-team.yaml`)]) {
      expect(find(manifests, 'ConfigMap')).toHaveLength(0);
      expect(find(manifests, 'ClusterRole')).toHaveLength(0);
      expect(find(manifests, 'ClusterRoleBinding')).toHaveLength(0);
      // Plain environment values hold no credential: AIWS_CONTROL_K8S_PROVIDER_SECRET is only the name of a Secret, the webhook secret's variable only the path of its mounted file.
      for (const [name, value] of Object.entries(plainEnv(manifests))) if (name !== 'AIWS_CONTROL_K8S_PROVIDER_SECRET' && !(name.endsWith('_FILE') && value.startsWith('/run/secrets/'))) expect(name).not.toMatch(/TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY/);
      const role = one(manifests, 'Role'), binding = one(manifests, 'RoleBinding');
      expect(role.metadata.namespace).toBe('aiws-runs');
      expect(binding.metadata.namespace).toBe('aiws-runs');
      expect(binding.subjects).toEqual([{ kind: 'ServiceAccount', name: 'aiws-control', namespace: 'aiws' }]);
      expect(one(manifests, 'ServiceAccount').automountServiceAccountToken).toBe(false);
    }
    // Secrets given as values become Secrets: the service's in its namespace (as environment), the providers' in the runs namespace.
    const manifests = render('aiws-control', 'aiws', '--set-string', 'controlSecrets.values.AIWS_GITHUB_TOKEN=ghp_example', '--set-string', 'providerKeys.values.ANTHROPIC_API_KEY=sk-example');
    const env = one(manifests, 'Secret', 'aiws-control-env');
    expect(env.metadata.namespace).toBe('aiws');
    expect(Buffer.from(env.data.AIWS_GITHUB_TOKEN, 'base64').toString()).toBe('ghp_example');
    expect(controlContainer(manifests).envFrom).toEqual([{ secretRef: { name: 'aiws-control-env' } }]);
    const keys = one(manifests, 'Secret', kubernetesSettingsFromEnv(plainEnv(manifests)).providerSecret);
    expect(keys.metadata.namespace).toBe('aiws-runs');
    expect(Object.keys(keys.data)).toEqual(['ANTHROPIC_API_KEY']);
    expect(JSON.stringify(one(manifests, 'Deployment'))).not.toContain('sk-example');
    expect(renderError('--set', 'env.AIWS_GITHUB_TOKEN=x')).toContain('env.AIWS_GITHUB_TOKEN looks like a secret');
    expect(renderError('--set', 'env.AIWS_CONTROL_K8S_NAMESPACE=x')).toContain('is set by the chart');
  });

  it.skipIf(!helm)('lets workers reach only the service inside the cluster, and nothing reach the workers', () => {
    const manifests = render('aiws-control', 'aiws');
    const deployment = one(manifests, 'Deployment'), podLabels = deployment.spec.template.metadata.labels;
    const port = controlContainer(manifests).ports[0].containerPort;
    const workers = one(manifests, 'NetworkPolicy', 'aiws-control-workers');
    expect(workers.metadata.namespace).toBe('aiws-runs');
    expect(workers.spec.podSelector).toEqual({});
    expect(workers.spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(workers.spec.ingress).toBeUndefined();
    const [control, dns, outside, ...rest] = workers.spec.egress;
    expect(rest).toEqual([]);
    expect(control.to).toEqual([{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'aiws' } }, podSelector: { matchLabels: expect.any(Object) } }]);
    for (const [key, value] of Object.entries(control.to[0].podSelector.matchLabels)) expect(podLabels[key]).toBe(value);
    expect(control.ports).toEqual([{ protocol: 'TCP', port }]);
    expect(dns.ports.map((item: { port: number }) => item.port)).toEqual([53, 53]);
    // Outside the cluster only: every private, link-local and shared address range is excluded.
    expect(outside.to).toEqual([{ ipBlock: { cidr: '0.0.0.0/0', except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'] } }]);
    const service = one(manifests, 'NetworkPolicy', 'aiws-control-control');
    expect(service.spec.policyTypes).toEqual(['Ingress']);
    for (const rule of service.spec.ingress) expect(rule.ports).toEqual([{ protocol: 'TCP', port }]);
    expect(find(render('aiws-control', 'aiws', '--set', 'networkPolicy.enabled=false'), 'NetworkPolicy')).toHaveLength(0);
  });

  it.skipIf(!helm)('exposes only the webhook path publicly and mounts the webhook secret as the file the GitHub plugin reads', () => {
    const plain = render('aiws-control', 'aiws');
    expect(find(plain, 'Ingress', 'aiws-control-webhook')).toHaveLength(0);
    expect(controlContainer(plain).volumeMounts.map((item: { name: string }) => item.name)).not.toContain('webhook-secret');
    expect(plainEnv(plain)).not.toHaveProperty(GITHUB_WEBHOOK_ENV.secretFile);
    expect(plainEnv(plain)).not.toHaveProperty(CONTROLLER_ID_ENV);
    // Single-controller mode leaves repository claims to the service setting (off by default) unless controllerClaims is set.
    expect(plainEnv(plain)).not.toHaveProperty(CONTROLLER_CLAIMS_ENV);
    expect(plainEnv(render('aiws-control', 'aiws', '-f', `${chartPath}/examples/single-controller.yaml`))).not.toHaveProperty(CONTROLLER_CLAIMS_ENV);
    expect(plainEnv(render('aiws-control', 'aiws', '--set', 'controllerClaims=on'))[CONTROLLER_CLAIMS_ENV]).toBe('on');
    expect(renderError('--set', 'controllerClaims=yes')).toContain('controllerClaims');
    expect(renderError('--set', `env.${CONTROLLER_CLAIMS_ENV}=on`)).toContain('is set by the chart');
    const values = parse(read('src/control-server/helm/aiws-control/values.yaml'));
    expect(values.webhook).toMatchObject({ codeHost: GITHUB_HOST, secretFileEnv: GITHUB_WEBHOOK_ENV.secretFile });
    const manifests = render('aiws-control', 'aiws', '--set', 'webhook.ingress.enabled=true', '--set', 'webhook.ingress.host=hooks.example.com', '--set-string', 'webhook.secret.value=0123456789abcdef0123', '--set', 'controllerId=prod-main');
    const ingress = one(manifests, 'Ingress', 'aiws-control-webhook');
    // Exactly one path: the service's webhook route (http/routes/system.ts: POST code-hosts/:host/webhook), nothing else of the API.
    expect(ingress.spec.rules).toEqual([{ host: 'hooks.example.com', http: { paths: [{ path: `/api/code-hosts/${GITHUB_HOST}/webhook`, pathType: 'Exact', backend: { service: { name: one(manifests, 'Service').metadata.name, port: { name: 'http' } } } }] } }]);
    // The secret is a file of a read-only Secret volume, and the plugin's variable names that file.
    const deployment = one(manifests, 'Deployment'), container = controlContainer(manifests), env = plainEnv(manifests);
    const mount = container.volumeMounts.find((item: { name: string }) => item.name === 'webhook-secret'), volume = deployment.spec.template.spec.volumes.find((item: { name: string }) => item.name === 'webhook-secret');
    expect(mount).toEqual({ name: 'webhook-secret', mountPath: '/run/secrets/aiws-webhook', readOnly: true });
    expect(env[GITHUB_WEBHOOK_ENV.secretFile]).toBe(`${mount.mountPath}/${volume.secret.items[0].path}`);
    expect(volume.secret).toMatchObject({ secretName: 'aiws-control-webhook', defaultMode: 0o440, items: [{ key: 'secret', path: 'secret' }] });
    const secret = one(manifests, 'Secret', 'aiws-control-webhook');
    expect(secret.metadata.namespace).toBe('aiws');
    expect(Buffer.from(secret.data.secret, 'base64').toString()).toBe('0123456789abcdef0123');
    expect(JSON.stringify(deployment)).not.toContain('0123456789abcdef0123');
    expect(env[CONTROLLER_ID_ENV]).toBe('prod-main');
    // A Secret the operator created is only named; none is generated.
    const existing = render('aiws-control', 'aiws', '--set', 'webhook.secret.existingSecret=hooks', '--set', 'webhook.secret.key=github');
    expect(find(existing, 'Secret', 'aiws-control-webhook')).toHaveLength(0);
    expect(one(existing, 'Deployment').spec.template.spec.volumes.find((item: { name: string }) => item.name === 'webhook-secret').secret).toMatchObject({ secretName: 'hooks', items: [{ key: 'github', path: 'secret' }] });
    // With the service closed to the cluster, the webhook Ingress's controller is let in too.
    const closed = render('aiws-control', 'aiws', '--set', 'networkPolicy.controlIngressFrom[0].namespaceSelector.matchLabels.ns=internal', '--set', 'networkPolicy.webhookIngressFrom[0].namespaceSelector.matchLabels.ns=public');
    expect(one(closed, 'NetworkPolicy', 'aiws-control-control').spec.ingress.map((rule: { from?: unknown[] }) => rule.from)).toEqual([expect.any(Array), [{ namespaceSelector: { matchLabels: { ns: 'internal' } } }], [{ namespaceSelector: { matchLabels: { ns: 'public' } } }]]);
    expect(renderError('--set', 'webhook.ingress.enabled=true')).toContain('webhook.ingress.host');
    expect(renderError('--set', 'controllerId=-bad')).toContain('controllerId');
    expect(renderError('--set', `env.${CONTROLLER_ID_ENV}=x`)).toContain('is set by the chart');
  });

  it.skipIf(!helm)('exposes the UI only over TLS unless allowed, at the address sign-in redirects to', () => {
    const ui = ['--set', 'ingress.enabled=true', '--set', 'ingress.host=aiws.example.com'];
    const publicUrl = (manifests: Manifest[]) => (controlContainer(manifests).env as EnvVar[]).filter((item) => item.name === 'AIWS_CONTROL_PUBLIC_URL');
    // Without TLS the operator token and session cookies would cross the network in plain text.
    expect(renderError(...ui)).toContain('ingress.enabled needs ingress.tls.secretName');
    expect(renderError(...ui, '--set', 'ingress.allowInsecure=yes')).toContain('allowInsecure');
    const secure = render('aiws-control', 'aiws', ...ui, '--set', 'ingress.tls.secretName=aiws-tls');
    const ingress = one(secure, 'Ingress', 'aiws-control');
    expect(ingress.spec.tls).toEqual([{ hosts: ['aiws.example.com'], secretName: 'aiws-tls' }]);
    expect(ingress.spec.rules[0].http.paths).toEqual([{ path: '/', pathType: 'Prefix', backend: { service: { name: one(secure, 'Service').metadata.name, port: { name: 'http' } } } }]);
    // Sign-in builds its redirect addresses from AIWS_CONTROL_PUBLIC_URL (auth/authentication.ts): the Ingress's https origin.
    expect(publicUrl(secure)).toHaveLength(1);
    expect(publicOrigin(plainEnv(secure).AIWS_CONTROL_PUBLIC_URL!).origin).toBe('https://aiws.example.com');
    const example = plainEnv(render('aiws-control', 'aiws', '-f', `${chartPath}/examples/single-controller.yaml`));
    expect(publicOrigin(signInOptionsFromEnv(example)!.publicUrl).origin).toBe('https://aiws.example.com');
    // A value in env wins (TLS ending before the Ingress, another address) and is set once.
    const explicit = render('aiws-control', 'aiws', ...ui, '--set', 'ingress.allowInsecure=true', '--set', 'env.AIWS_CONTROL_PUBLIC_URL=https://aiws.corp.example');
    expect(publicUrl(explicit)).toEqual([{ name: 'AIWS_CONTROL_PUBLIC_URL', value: 'https://aiws.corp.example' }]);
    // Plain HTTP only when asked for (a local test cluster such as minikube).
    const insecure = render('aiws-control', 'aiws', ...ui, '--set', 'ingress.allowInsecure=true');
    expect(one(insecure, 'Ingress', 'aiws-control').spec.tls).toBeUndefined();
    expect(plainEnv(insecure).AIWS_CONTROL_PUBLIC_URL).toBe('http://aiws.example.com');
    // No UI Ingress, or only the webhook Ingress: no address is made up.
    expect(publicUrl(render('aiws-control', 'aiws'))).toEqual([]);
    expect(publicUrl(render('aiws-control', 'aiws', '--set', 'webhook.ingress.enabled=true', '--set', 'webhook.ingress.host=hooks.example.com'))).toEqual([]);
    // The ingress controller reaches the service port: anyone may by default, only the listed peers once they are set.
    const policy = (manifests: Manifest[]) => one(manifests, 'NetworkPolicy', 'aiws-control-control').spec.ingress.map((rule: { from?: unknown[] }) => rule.from);
    expect(policy(secure)).toEqual([expect.any(Array), undefined]);
    const controller = [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'ingress-nginx' } } }];
    expect(policy(render('aiws-control', 'aiws', ...ui, '--set', 'ingress.tls.secretName=aiws-tls', '--set-json', `networkPolicy.controlIngressFrom=${JSON.stringify(controller)}`))).toEqual([expect.any(Array), controller]);
  });

  it.skipIf(!helm)('tells in the install notes where the UI is and warns only when sign-in is really missing', () => {
    const ui = ['--set', 'ingress.enabled=true', '--set', 'ingress.host=aiws.example.com', '--set', 'ingress.tls.secretName=aiws-tls', '--set', 'trustedProxies[0]=10.244.0.0/16'];
    const noSignIn = 'WARNING: no sign-in method is set', unread = 'could not be read here';
    // The address is aiws.publicUrl's; a wildcard host has none, so the notes show the pattern with the Ingress's scheme.
    expect(notes(...ui)).toContain('https://aiws.example.com/');
    expect(notes('--set', 'ingress.enabled=true', '--set', 'ingress.host=*.example.com', '--set', 'ingress.allowInsecure=true')).toContain('  http://*.example.com/');
    expect(notes('--set', 'ingress.enabled=true', '--set', 'ingress.host=*.example.com', '--set', 'ingress.tls.secretName=aiws-tls')).toContain('  https://*.example.com/');
    expect(notes(...ui, '--set', 'env.AIWS_CONTROL_PUBLIC_URL=https://aiws.corp.example')).toContain('https://aiws.corp.example/');
    // Sign-in turns on wherever the service reads AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST from: env or the chart's Secret.
    expect(notes(...ui)).toContain(noSignIn);
    expect(notes(...ui, '--set', 'env.AIWS_AUTH_CODE_HOST=github')).not.toContain('WARNING');
    expect(notes(...ui, '--set-string', 'controlSecrets.values.AIWS_AUTH_OIDC_ISSUER=https://idp.example.com')).not.toContain('WARNING');
    // An empty value is no sign-in method, and another Secret key is none either.
    expect(signInOptionsFromEnv({ AIWS_AUTH_CODE_HOST: '' })).toBeUndefined();
    expect(notes(...ui, '--set-string', 'env.AIWS_AUTH_CODE_HOST=')).toContain(noSignIn);
    expect(notes(...ui, '--set-string', 'controlSecrets.values.AIWS_GITHUB_TOKEN=ghp_example')).toContain(noSignIn);
    // A Secret the operator created cannot be read without the cluster: the warning says so instead of claiming none is set.
    const existing = notes(...ui, '--set', 'controlSecrets.existingSecrets[0]=aiws-auth');
    expect(existing).toContain(unread);
    expect(existing).not.toContain(noSignIn);
    expect(notes(...ui, '--set', 'controlSecrets.existingSecrets[0]=aiws-auth', '--set', 'env.AIWS_AUTH_CODE_HOST=github')).not.toContain('WARNING');
    // Without a local aiws's port: the desktop app's own service listens on 4317.
    expect(notes()).toContain('port-forward svc/aiws 14317:4317\n  then http://127.0.0.1:14317/');
  });

  it.skipIf(!helm)('tells the service its ingress controller, so one client\'s wrong tokens do not refuse every client', () => {
    const ui = ['--set', 'ingress.enabled=true', '--set', 'ingress.host=aiws.example.com', '--set', 'ingress.tls.secretName=aiws-tls', '--set', 'env.AIWS_AUTH_CODE_HOST=github'];
    const proxies = (manifests: Manifest[]) => (controlContainer(manifests).env as EnvVar[]).filter((item) => item.name === 'AIWS_CONTROL_TRUSTED_PROXIES');
    const unset = 'WARNING: trustedProxies is empty';
    // None by default: the chart cannot know the controller's addresses, and a listed address may name any client.
    expect(proxies(render('aiws-control', 'aiws', ...ui))).toEqual([]);
    expect(notes(...ui)).toContain(unset);
    // Set once, comma-separated as the service reads it, in both modes; the notes no longer warn.
    const list = ['--set-json', 'trustedProxies=["10.244.0.0/16","fd00:10:244::/56","10.0.0.7"]'];
    const value = [{ name: 'AIWS_CONTROL_TRUSTED_PROXIES', value: '10.244.0.0/16,fd00:10:244::/56,10.0.0.7' }];
    expect(proxies(render('aiws-control', 'aiws', ...ui, ...list))).toEqual(value);
    expect(proxies(render('aiws-control', 'aiws', '-f', `${chartPath}/examples/single-controller.yaml`, ...list))).toEqual(value);
    expect(proxies(render('aiws-payments', 'aiws-payments', '-f', `${chartPath}/examples/per-team.yaml`, ...list))).toEqual(value);
    expect(notes(...ui, ...list)).not.toContain('WARNING');
    // Only the UI Ingress needs it: no warning without one, and a proxy of your own may still be listed.
    expect(notes()).not.toContain(unset);
    expect(proxies(render('aiws-control', 'aiws', ...list))).toEqual(value);
    // The value is the only owner; a host name or a free text is refused before the service would refuse to start.
    expect(renderError('--set', 'env.AIWS_CONTROL_TRUSTED_PROXIES=10.0.0.0/8')).toContain('is set by the chart');
    expect(renderError('--set', 'trustedProxies[0]=ingress-nginx.svc')).toContain('trustedProxies');
    expect(renderError('--set', 'trustedProxies=10.0.0.0/8')).toContain('trustedProxies');
  });

  it.skipIf(!helm)('serves the UI from the service by default, and leaves it out with ui.mode=none', () => {
    const combined = render('aiws-control', 'aiws');
    expect(find(combined, 'Deployment')).toHaveLength(1);
    expect(uiFromEnv(plainEnv(combined).AIWS_CONTROL_UI)).toBe(true);
    const none = render('aiws-control', 'aiws', '--set', 'ui.mode=none', '--set', 'ingress.enabled=true', '--set', 'ingress.host=aiws.example.com', '--set', 'ingress.tls.secretName=aiws-tls');
    expect(find(none, 'Deployment')).toHaveLength(1);
    expect(uiFromEnv(plainEnv(none).AIWS_CONTROL_UI)).toBe(false);
    expect((controlContainer(none).env as EnvVar[]).map((item) => item.name)).not.toContain('AIWS_CONTROL_PROXY_SECRET');
    expect(find(none, 'Secret', 'aiws-control-ui-proxy')).toHaveLength(0);
    // The Ingress then serves the API alone, at the service.
    expect(one(none, 'Ingress').spec.rules[0].http.paths[0].backend.service.name).toBe('aiws-control');
    expect(notes('--set', 'ui.mode=none')).toContain('The service runs without a UI (ui.mode=none)');
    expect(renderError('--set', 'ui.mode=both')).toContain('/ui/mode');
    for (const name of ['AIWS_CONTROL_UI', 'AIWS_CONTROL_PROXY_SECRET']) expect(renderError('--set', `env.${name}=x`)).toContain('is set by the chart');
  });

  it.skipIf(!helm)('runs the UI in its own Deployment that forwards to the service and names each client to it', () => {
    const separate = ['--set', 'ui.mode=separate', '--set', 'ingress.enabled=true', '--set', 'ingress.host=aiws.example.com', '--set', 'ingress.tls.secretName=aiws-tls', '--set', 'trustedProxies[0]=10.244.0.0/16'];
    const manifests = render('aiws-control', 'aiws', ...separate);
    const control = deployment(manifests), ui = deployment(manifests, 'ui'), container = controlContainer(manifests, 'ui');
    const service = plainEnv(manifests), env = plainEnv(manifests, 'ui');
    // The service serves no UI; the UI server forwards to the service's cluster address.
    expect(uiFromEnv(service.AIWS_CONTROL_UI)).toBe(false);
    // The UI image's static native binary, at the path the service's image holds it too.
    const { directory, name } = NATIVE_CONTRACT.nativeBinary;
    expect(container.command).toEqual([`/app/${directory}/${name}`, 'control', 'ui']);
    expect(container.image).toBe('ghcr.io/demirmusa/aiws-control-ui:0.2.0');
    expect(controlContainer(render('aiws-control', 'aiws', ...separate, '--set', 'ui.image.tag=edge'), 'ui').image).toBe('ghcr.io/demirmusa/aiws-control-ui:edge');
    // The native server writes no files: no writable folder, and a small memory budget (it measured 6.5 to 10 MB).
    expect(ui.spec.template.spec.volumes).toBeUndefined(); expect(container.volumeMounts).toBeUndefined();
    expect(container.resources).toEqual({ requests: { cpu: '25m', memory: '16Mi' }, limits: { cpu: '1', memory: '64Mi' } });
    expect(env).toEqual({ AIWS_UI_HOST: '0.0.0.0', AIWS_UI_PORT: String(DEFAULT_UI_PORT), AIWS_UI_CONTROLLER_URL: service.AIWS_CONTROL_AGENT_URL, AIWS_CONTROL_TRUSTED_PROXIES: '10.244.0.0/16' });
    expect(container.ports).toEqual([{ name: 'http', containerPort: DEFAULT_UI_PORT, protocol: 'TCP' }]);
    expect(container.livenessProbe.httpGet).toEqual({ path: NATIVE_CONTRACT.uiServer.healthPath, port: 'http' }); expect(container.readinessProbe.httpGet).toEqual({ path: NATIVE_CONTRACT.uiServer.healthPath, port: 'http' });
    // Both read the same generated proxy secret, long enough for the service to accept it.
    const secretOf = (item: { env: EnvVar[] }) => item.env.find((variable) => variable.name === 'AIWS_CONTROL_PROXY_SECRET')?.valueFrom?.secretKeyRef;
    expect(secretOf(container)).toEqual({ name: 'aiws-control-ui-proxy', key: 'secret' });
    expect(secretOf(controlContainer(manifests))).toEqual(secretOf(container));
    expect(Buffer.from(one(manifests, 'Secret', 'aiws-control-ui-proxy').data.secret, 'base64').toString().length).toBeGreaterThanOrEqual(PROXY_SECRET_MIN_LENGTH);
    expect(JSON.stringify(ui)).not.toMatch(/AIWS_CONTROL_TOKEN/);
    // A stateless, unprivileged pod without a Kubernetes API token.
    expect(ui.spec.replicas).toBe(1);
    expect(ui.spec.template.spec).toMatchObject({ automountServiceAccountToken: false, securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } } });
    expect(ui.spec.template.spec.serviceAccountName).toBeUndefined();
    expect(container.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    // Each Service selects only its own pods, and the Ingress points at the UI.
    const uiService = one(manifests, 'Service', 'aiws-control-ui'), controlService = one(manifests, 'Service', 'aiws-control');
    expect(matches(uiService.spec.selector, ui.spec.template.metadata.labels)).toBe(true); expect(matches(uiService.spec.selector, control.spec.template.metadata.labels)).toBe(false);
    expect(matches(controlService.spec.selector, ui.spec.template.metadata.labels)).toBe(false);
    expect(uiService.spec.ports).toEqual([{ name: 'http', port: DEFAULT_UI_PORT, targetPort: 'http', protocol: 'TCP' }]);
    expect(one(manifests, 'Ingress', 'aiws-control').spec.rules[0].http.paths).toEqual([{ path: '/', pathType: 'Prefix', backend: { service: { name: 'aiws-control-ui', port: { name: 'http' } } } }]);
    // The UI pods reach the service; the UI port is open to the ingress controller once it is named.
    const controller = [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'ingress-nginx' } } }];
    const closed = render('aiws-control', 'aiws', ...separate, '--set-json', `networkPolicy.controlIngressFrom=${JSON.stringify(controller)}`);
    const rules = one(closed, 'NetworkPolicy', 'aiws-control-control').spec.ingress as Array<{ from?: Array<{ podSelector?: { matchLabels: Record<string, string> } }> }>;
    expect(rules.some((rule) => rule.from?.some((peer) => peer.podSelector && matches(peer.podSelector.matchLabels, ui.spec.template.metadata.labels)))).toBe(true);
    expect(one(closed, 'NetworkPolicy', 'aiws-control-ui').spec).toEqual({ podSelector: { matchLabels: uiService.spec.selector }, policyTypes: ['Ingress'], ingress: [{ ports: [{ protocol: 'TCP', port: DEFAULT_UI_PORT }], from: controller }] });
    // A secret of the operator's is only named; the UI's image and replicas can be set apart.
    const own = render('aiws-control', 'aiws', '--set', 'ui.mode=separate', '--set', 'ui.proxySecret.existingSecret=my-proxy', '--set', 'ui.image.repository=registry.example/aiws-ui', '--set', 'ui.replicas=3');
    expect(find(own, 'Secret', 'aiws-control-ui-proxy')).toHaveLength(0);
    expect(secretOf(controlContainer(own, 'ui'))).toEqual({ name: 'my-proxy', key: 'secret' });
    expect(controlContainer(own, 'ui').image).toBe('registry.example/aiws-ui:0.2.0');
    // A mirror of the service's image gets the UI image next to it.
    expect(controlContainer(render('aiws-control', 'aiws', '--set', 'ui.mode=separate', '--set', 'image.repository=registry.corp/aiws-control'), 'ui').image).toBe('registry.corp/aiws-control-ui:0.2.0');
    expect(deployment(own, 'ui').spec.replicas).toBe(3);
    // Without an Ingress the notes point at the UI's Service.
    expect(notes('--set', 'ui.mode=separate')).toContain(`port-forward svc/aiws-ui 14318:${DEFAULT_UI_PORT}\n  then http://127.0.0.1:14318/`);
    expect(notes(...separate)).toContain('https://aiws.example.com/');
  });

  it.skipIf(!helm)('creates the runs namespace with restricted pod security and an optional quota', () => {
    const plain = render('aiws-control', 'aiws');
    expect(one(plain, 'Namespace').metadata.labels).toMatchObject({ 'pod-security.kubernetes.io/enforce': 'restricted', 'app.kubernetes.io/component': 'runs' });
    expect(find(plain, 'ResourceQuota')).toHaveLength(0);
    const quota = one(render('aiws-control', 'aiws', '--set', 'runs.resourceQuota.enabled=true', '--set-string', 'runs.resourceQuota.hard.pods=3'), 'ResourceQuota');
    expect(quota.metadata.namespace).toBe('aiws-runs');
    expect(quota.spec.hard).toMatchObject({ pods: '3', 'limits.memory': '32Gi' });
    const existing = render('aiws-control', 'aiws', '--set', 'runs.createNamespace=false', '--set', 'runs.namespace=shared-runs');
    expect(find(existing, 'Namespace')).toHaveLength(0);
    expect(kubernetesSettingsFromEnv(plainEnv(existing)).connection.namespace).toBe('shared-runs');
    expect(renderError('--set', 'runs.namespace=aiws')).toContain('runs.namespace must differ from the release namespace');
  });

  it.skipIf(!helm)('installs one release per team side by side without sharing anything', () => {
    const team = (name: string) => render(`aiws-${name}`, `aiws-${name}`, '-f', `${chartPath}/examples/per-team.yaml`, '--set', `team=${name}`);
    const [a, b] = [team('payments'), team('search')];
    for (const [manifests, name] of [[a, 'payments'], [b, 'search']] as const) {
      for (const item of manifests) expect(item.metadata.labels?.['aiws/team'], `${item.kind} ${item.metadata.name}`).toBe(name);
      expect(one(manifests, 'Namespace').metadata.name).toBe(`aiws-${name}-runs`);
      expect(one(manifests, 'Role').metadata.namespace).toBe(`aiws-${name}-runs`);
      expect(one(manifests, 'ResourceQuota').spec.hard.pods).toBe('4');
      expect(plainEnv(manifests).AIWS_CONTROL_K8S_NAMESPACE).toBe(`aiws-${name}-runs`);
      // Several teams' controllers share organizations: each one claims its repositories.
      expect(plainEnv(manifests)[CONTROLLER_CLAIMS_ENV]).toBe('on');
      // Each team's controller has its own webhook Ingress and secret, in its own namespace.
      expect(one(manifests, 'Ingress', `aiws-${name}-webhook`).metadata.namespace).toBe(`aiws-${name}`);
      expect(one(manifests, 'Deployment').spec.template.spec.volumes.find((item: { name: string }) => item.name === 'webhook-secret').secret.secretName).toBe('aiws-webhook');
    }
    // No object of one team has the same namespace and name as one of the other's.
    const keys = (manifests: Manifest[]) => manifests.map((item) => `${item.kind}/${item.metadata.namespace ?? ''}/${item.metadata.name}`);
    expect(keys(a).filter((key) => keys(b).includes(key))).toEqual([]);
    expect(plainEnv(render('aiws-x', 'aiws-x', '-f', `${chartPath}/examples/per-team.yaml`, '--set', 'team=x', '--set', 'controllerClaims=off'))[CONTROLLER_CLAIMS_ENV]).toBe('off');
    expect(renderError('--set', 'mode=per-team')).toContain('per-team mode needs `team`');
    expect(renderError('--set', 'mode=per-team', '--set', 'team=Not_A_Label')).toContain('team');
  });
});
