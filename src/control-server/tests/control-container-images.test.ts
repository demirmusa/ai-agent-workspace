import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { NATIVE_CONTRACT } from '../../shared/contract/native-contract.js';
import { DEFAULT_UI_PORT } from '../../shared/core/control-endpoint.js';

// The publish workflow, the Dockerfile and the Compose file name the same two images; these checks keep them in step.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dockerfilePath = 'src/control-server/docker/Dockerfile.control';
const read = (path: string): string => readFileSync(root + path, 'utf8');
const workflowText = read('.github/workflows/container-images.yml');
const workflow = parse(workflowText);
const compose = parse(read('src/control-server/docker/compose.control.yaml'));
const dockerfile = read(dockerfilePath);
const job = workflow.jobs.publish;
const step = (uses: string) => job.steps.find((item: { uses?: string }) => item.uses?.startsWith(`${uses}@`));
const matrix: Array<{ target: string; image: string }> = job.strategy.matrix.include;
const stages = [...dockerfile.matchAll(/^FROM\s+(?:--platform=\S+\s+)?\S+\s+AS\s+(\S+)\s*$/gim)].map((match) => match[1]);
// `${NAME:-default}`: the variable that selects a published image and the local build used without it.
const imageChoice = (value: string) => {
  const match = /^\$\{(\w+):-([^}]+)\}$/.exec(value);
  if (!match) throw new Error(`Not a variable with a default: ${value}`);
  return { variable: match[1], fallback: match[2] };
};

describe('container images', () => {
  it('publishes the server and worker targets under the names Compose builds locally', () => {
    expect(matrix.map((item) => item.target)).toEqual(['server', 'worker']);
    for (const { target } of matrix) expect(stages).toContain(target);
    const services = Object.values(compose.services) as Array<{ image: string; build?: { target: string; dockerfile: string } }>;
    for (const { target, image } of matrix) {
      const service = services.find((item) => item.build?.target === target);
      expect(service, target).toBeDefined();
      expect(service!.build!.dockerfile).toBe(dockerfilePath);
      expect(imageChoice(service!.image).fallback).toBe(`${image}:local`);
    }
    expect(imageChoice(compose.services.control.image).variable).toBe('AIWS_CONTROL_IMAGE');
    // The worker the service starts is the image the build profile produces, and both follow one variable.
    expect(compose.services.control.environment.AIWS_CONTROL_DOCKER_IMAGE).toBe(compose.services['worker-image'].image);
    expect(imageChoice(compose.services['worker-image'].image).variable).toBe('AIWS_CONTROL_DOCKER_IMAGE');
  });

  it('builds the release and main images for amd64 and arm64 with attestations, only when started by hand', () => {
    // Automatic publishing is off for now (wiki: Development → Releasing the images).
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    const build = step('docker/build-push-action').with;
    expect(build.file).toBe(dockerfilePath);
    expect(existsSync(root + build.file)).toBe(true);
    expect(build.target).toBe('${{ matrix.target }}');
    expect(build.platforms.split(',')).toEqual(['linux/amd64', 'linux/arm64']);
    expect(build).toMatchObject({ push: true, provenance: 'mode=max', sbom: true });
    const tags = step('docker/metadata-action').with.tags;
    expect(tags).toContain('type=semver,pattern={{version}}');
    expect(tags).toContain('type=edge,branch=main');
    expect(step('docker/login-action').with.registry).toBe('ghcr.io');
    expect(job.permissions).toMatchObject({ contents: 'read', packages: 'write' });
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('refuses a release tag that differs from the package version', () => {
    const check = job.steps.find((item: { name?: string }) => item.name?.includes('release tag'));
    expect(check.if).toBe("github.ref_type == 'tag'");
    expect(check.run).toContain("require('./src/package.json').version");
    expect(check.run).toContain('"$GITHUB_REF_NAME" != "v$version"');
  });

  it('uses no secret but the workflow token and pins every action to a commit', () => {
    expect(new Set([...workflowText.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))).toEqual(new Set(['GITHUB_TOKEN']));
    const uses = job.steps.flatMap((item: { uses?: string }) => item.uses ? [item.uses] : []);
    expect(uses.length).toBeGreaterThan(0);
    for (const item of uses) expect(item).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('builds the server and UI once on the build machine and only the native dependencies per platform', () => {
    expect(dockerfile).toMatch(/^FROM --platform=\$BUILDPLATFORM \S+ AS build$/m);
    // `npm run build` also produces the UI bundle, which reaches the image with dist. The native binary is built in a
    // stage of its own and copied to where the package's build would have put it.
    const { directory, name, pathEnv } = NATIVE_CONTRACT.nativeBinary;
    expect(dockerfile).toContain(`\nRUN ${pathEnv}=/app/${directory}/${name} npm run build\n`);
    expect(dockerfile).toContain(`COPY --from=native /${name} ./${directory}/${name}`);
    expect(dockerfile).toContain('COPY --from=build /app/dist ./dist');
    expect(dockerfile).toContain('COPY --from=deps /app/node_modules ./node_modules');
    expect(dockerfile).toMatch(/npm ci --omit=dev --ignore-scripts && npm rebuild node-pty/);
  });

  it('builds the native binary with the Rust release rust-toolchain.toml names', () => {
    const channel = /^channel = "([^"]+)"/m.exec(read('rust/rust-toolchain.toml'))?.[1];
    expect(channel).toMatch(/^\d+\.\d+\.\d+$/);
    expect(dockerfile).toContain(`\nARG RUST_VERSION=${channel}\n`);
    expect(dockerfile).toMatch(/^FROM rust:\$\{RUST_VERSION\}-bookworm AS native$/m);
    expect(dockerfile).toContain('RUSTUP_TOOLCHAIN=${RUST_VERSION} cargo build --release --locked -p aiws');
  });

  it('lets Docker workers mount task worktrees and join the network of any Compose project name', () => {
    const environment = compose.services.control.environment;
    // Worktrees live in the folder mounted at the same path on the host, never in the control-data volume.
    const mount = compose.services.control.volumes.find((item: string) => item.startsWith('${AIWS_WORKSPACE_ROOT'));
    expect(mount).toMatch(/:\$\{AIWS_WORKSPACE_ROOT\}$/);
    expect(environment.AIWS_CONTROL_WORKTREES_ROOT).toBe('${AIWS_WORKSPACE_ROOT}/.aiws-worktrees');
    expect(environment.AIWS_CONTROL_DATA_DIR).toBe('/data');
    expect(environment.AIWS_CONTROL_DOCKER_NETWORK).toBe('${AIWS_CONTROL_DOCKER_NETWORK:-${COMPOSE_PROJECT_NAME}_default}');
    // The service runs as root; what it creates stays writable for its group, which workers join (--group-add 0).
    expect(dockerfile).toMatch(/^CMD \["sh", "-c", "umask 0002; /m);
  });

  it('publishes the port on the host\'s loopback only and passes the trusted proxy through, empty by default', () => {
    expect(compose.services.control.ports).toEqual(['127.0.0.1:${AIWS_CONTROL_PORT:-4317}:4317']);
    // The host reaches the service from the network's gateway; listing it is the operator's choice for a proxy on the host (wiki: Docker Deployment → Security).
    expect(compose.services.control.environment.AIWS_CONTROL_TRUSTED_PROXIES).toBe('${AIWS_CONTROL_TRUSTED_PROXIES:-}');
  });

  it('runs the UI in a container of its own on request, forwarding to the service with the shared proxy secret', () => {
    const ui = compose.services.ui, control = compose.services.control;
    expect(ui.profiles).toEqual(['ui']);
    // The service's image, which holds the UI server too; no data volume, no Docker socket.
    expect(ui.image).toBe(control.image); expect(ui.build).toBeUndefined(); expect(ui.volumes).toBeUndefined();
    expect(ui.command).toEqual(['node', 'dist/cli/index.js', 'control', 'ui']);
    expect(ui.ports).toEqual([`127.0.0.1:\${AIWS_UI_PORT:-${DEFAULT_UI_PORT}}:${DEFAULT_UI_PORT}`]);
    expect(ui.environment).toMatchObject({ AIWS_UI_PORT: DEFAULT_UI_PORT, AIWS_UI_CONTROLLER_URL: `http://control:${control.environment.AIWS_CONTROL_PORT}` });
    expect(ui.healthcheck.test.join(' ')).toContain(`:${DEFAULT_UI_PORT}${NATIVE_CONTRACT.uiServer.healthPath}`);
    expect(ui.environment.AIWS_CONTROL_PROXY_SECRET).toBe(control.environment.AIWS_CONTROL_PROXY_SECRET);
    expect(control.environment.AIWS_CONTROL_UI).toBe('${AIWS_CONTROL_UI:-}');
  });

  it('gives commits a default identity below the repository and user ones, configurable when the service starts', () => {
    // Git's system level has the lowest precedence, so a repository's or user's own user.name and user.email win.
    expect(dockerfile).toContain('git config --system user.name "AI Agent Workspace" && git config --system user.email "aiws@localhost"');
    // Root writes the system file; another user (the Helm chart runs the service as 1000) its global file, also below a repository's.
    expect(dockerfile).toContain('scope=--system; [ \\"$(id -u)\\" = 0 ] || scope=--global;');
    expect(dockerfile).toContain('[ -z \\"$AIWS_GIT_USER_NAME\\" ] || git config $scope user.name \\"$AIWS_GIT_USER_NAME\\"');
    expect(dockerfile).toContain('exec node dist/cli/index.js control serve');
    expect(compose.services.control.environment).toMatchObject({ AIWS_GIT_USER_NAME: '${AIWS_GIT_USER_NAME:-}', AIWS_GIT_USER_EMAIL: '${AIWS_GIT_USER_EMAIL:-}' });
  });
});
