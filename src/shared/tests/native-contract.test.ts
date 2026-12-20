import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import contractFile from '../contract/native-contract.json' with { type: 'json' };
import { NATIVE_CONTRACT } from '../contract/native-contract.js';
import { CLIENT_HEADER, CONTROL_TOKEN_FILE_ENV, DEFAULT_CONTROL_PORT, DEFAULT_UI_PORT, SERVICE_LOCK_FILE, SERVICE_LOCK_STALE_MS } from '../core/control-endpoint.js';
import { IMAGE_CONTENT_TYPES } from '../core/media-types.js';
import { MAX_IMAGE_BYTES } from '../../control-server/attachments.js';
import { ALLOWED_HOSTS_ENV, FORWARDING_HEADERS, LOOPBACK_HOSTS, PROXY_SECRET_ENV, PROXY_SECRET_HEADER, PROXY_SECRET_MIN_LENGTH, SECURITY_HEADERS, TRUSTED_PROXIES_ENV } from '../../control-server/http/request.js';
import { BUNDLE_MANIFEST, BUNDLE_MANIFEST_VERSION, BUNDLE_PAGE, BUNDLE_PREFIX } from '../../control-server/http/ui-bundle.js';
import { RESULT_BUNDLE_TYPES, RUN_INPUT_FOLDERS, RUN_INPUT_LIMITS, SOURCE_HEADERS } from '../../control-server/service/run-transfer-protocol.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from '../version.js';

// src/shared/contract/native-contract.json is the only owner of the values TypeScript and the Rust binary share. Rust
// checks its side in rust/crates/aiws-contract (cargo test); these checks keep the TypeScript side reading the file.
const src = fileURLToPath(new URL('../../', import.meta.url));
const repository = join(src, '..');
const contract = NATIVE_CONTRACT;

/** The TypeScript sources of the package, without tests, dependencies and build output. */
function sources(folder = src): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'dist', 'tests', 'coverage'].includes(entry.name) ? [] : sources(path);
    return /\.(?:ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('shared contract with the Rust binary', () => {
  it('is the very file TypeScript reads', () => {
    expect(NATIVE_CONTRACT).toBe(contractFile);
  });

  it('gives its values to the modules that own the concepts', () => {
    const transfer = contract.transfer, endpoint = contract.controlEndpoint, http = contract.http, assets = contract.staticAssets;
    // Objects and lists are the contract's own, not copies of them.
    for (const [owner, value] of [[RUN_INPUT_LIMITS, transfer.runInputLimits], [RUN_INPUT_FOLDERS, transfer.runInputFolders], [RESULT_BUNDLE_TYPES, transfer.resultBundleTypes], [SOURCE_HEADERS, transfer.sourceHeaders],
      [LOOPBACK_HOSTS, http.loopbackHosts], [FORWARDING_HEADERS, http.forwardingHeaders], [SECURITY_HEADERS, http.securityHeaders], [IMAGE_CONTENT_TYPES, assets.imageContentTypes]] as const) expect(owner).toBe(value);
    expect([CLIENT_HEADER, MAX_IMAGE_BYTES, DEFAULT_CONTROL_PORT, DEFAULT_UI_PORT, SERVICE_LOCK_FILE, SERVICE_LOCK_STALE_MS, CONTROL_TOKEN_FILE_ENV,
      PROXY_SECRET_HEADER, PROXY_SECRET_ENV, PROXY_SECRET_MIN_LENGTH, ALLOWED_HOSTS_ENV, TRUSTED_PROXIES_ENV, BUNDLE_PREFIX, BUNDLE_MANIFEST, BUNDLE_MANIFEST_VERSION, BUNDLE_PAGE])
      .toEqual([contract.client.header, contract.attachments.maxImageBytes, endpoint.defaultControlPort, endpoint.defaultUiPort, endpoint.serviceLockFile, endpoint.serviceLockStaleMs, endpoint.tokenFileEnv,
        http.proxySecret.header, http.proxySecret.env, http.proxySecret.minLength, http.allowedHostsEnv, http.trustedProxiesEnv, assets.bundlePrefix, assets.bundleManifest, assets.bundleManifestVersion, assets.bundlePage]);
  });

  it('is the only place that defines the shared values', () => {
    const files = sources().map((path) => ({ path: relative(src, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }));
    // Every shared constant is defined once, from the contract, with no literal of its own.
    const names = ['RUN_INPUT_LIMITS', 'RUN_INPUT_FOLDERS', 'RESULT_BUNDLE_TYPES', 'SOURCE_HEADERS', 'REQUEST_TIMEOUT', 'TOKEN_REFRESH_WAIT', 'MAX_ERROR_TEXT', 'MAX_IMAGE_BYTES',
      'CLIENT_HEADER', 'DEFAULT_CONTROL_PORT', 'DEFAULT_UI_PORT', 'SERVICE_LOCK_FILE', 'SERVICE_LOCK_STALE_MS', 'CONTROL_TOKEN_FILE_ENV',
      'LOOPBACK_HOSTS', 'ALLOWED_HOSTS_ENV', 'TRUSTED_PROXIES_ENV', 'SECURITY_HEADERS', 'FORWARDING_HEADERS', 'PROXY_SECRET_HEADER', 'PROXY_SECRET_ENV', 'PROXY_SECRET_MIN_LENGTH',
      'IMAGE_CONTENT_TYPES', 'CONTENT_TYPES', 'VENDOR', 'MONACO', 'PLUGIN_ASSET', 'COMPRESSIBLE', 'CACHE_LIMITS', 'BUNDLE_PREFIX', 'BUNDLE_MANIFEST', 'BUNDLE_MANIFEST_VERSION', 'BUNDLE_PAGE'];
    for (const name of names) {
      const definitions = files.flatMap(({ path, text }) => [...text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^=]*=\\s*([^;\\n]*)`, 'g'))].map((match) => ({ path, value: match[1]!, text })));
      expect(definitions.map(({ path }) => path), name).toHaveLength(1);
      const [definition] = definitions;
      expect(definition!.value, `${name} in ${definition!.path}`).not.toMatch(/['"`]|\b\d/);
      expect(definition!.text, definition!.path).toMatch(/from '[./]+(?:shared\/)?contract\/native-contract\.js'/);
    }
    // Header and variable names of the contract appear in no source as a literal.
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    const distinct = strings(contract).filter((value) => /^(?:x-aiws-|AIWS_)/i.test(value) || value === contract.controlEndpoint.serviceLockFile);
    expect(distinct.length).toBeGreaterThan(4);
    for (const value of distinct) for (const { path, text } of files) expect(text.includes(`'${value}'`) || text.includes(`"${value}"`), `${value} in ${path}`).toBe(false);
    // Nor as a property name (`process.env.AIWS_RUN_ID`): code reads a variable through its contract name.
    for (const value of distinct.filter((name) => name.startsWith('AIWS_'))) for (const { path, text } of files) expect(new RegExp(`\\.${value}\\b`).test(text), `${value} in ${path}`).toBe(false);
  });
});

describe('package version', () => {
  // src/package.json is its only owner: TypeScript reads it in shared/version.ts, Rust in aiws-contract's build script.
  const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8')) as { name: string; version: string };

  it('comes from src/package.json', () => {
    expect([PACKAGE_NAME, PACKAGE_VERSION]).toEqual([manifest.name, manifest.version]);
  });

  it('is written in no TypeScript source', () => {
    const literals = [manifest.version, `v${manifest.version}`].flatMap((value) => [`'${value}'`, `"${value}"`, `\`${value}\``]);
    for (const path of sources()) {
      const text = readFileSync(path, 'utf8');
      for (const literal of literals) expect(text.includes(literal), `${literal} in ${relative(src, path)}`).toBe(false);
    }
    // version.ts holds no version of its own, whatever the current one is.
    expect(readFileSync(join(src, 'shared/version.ts'), 'utf8')).not.toMatch(/['"`]v?\d+\.\d+\.\d+/);
  });
});

describe('Rust workspace', () => {
  const workflowText = readFileSync(join(repository, '.github/workflows/rust.yml'), 'utf8');
  const workflow = parse(workflowText);

  it('checks fmt, clippy, the tests and the advisories on three systems and the Windows GNU host, and builds all six targets', () => {
    const steps = (job: string): string => (workflow.jobs[job].steps as Array<{ run?: string }>).map((step) => step.run ?? '').join('\n');
    expect(workflow.jobs.check.strategy.matrix.include).toEqual([{ os: 'ubuntu-latest' }, { os: 'windows-latest' }, { os: 'macos-latest' }, { os: 'windows-latest', host: 'x86_64-pc-windows-gnu' }]);
    // The GNU host checks without a C compiler on PATH, as on a Windows machine without Visual Studio.
    expect(steps('check')).toContain("rustup set default-host '${{ matrix.host }}'");
    expect(steps('check')).toContain("$compilers = 'gcc.exe'");
    expect(steps('check')).toContain('"PATH=$($kept -join \';\')" | Out-File -FilePath $env:GITHUB_ENV');
    expect(steps('check')).toContain('cargo fmt --all --check');
    expect(steps('check')).toContain('cargo clippy --all-targets --locked -- -D warnings');
    expect(steps('check')).toContain('cargo test --locked');
    // The GNU host links with rust-lld and the dlltool npm run build sets up, and runs the release binary it builds.
    expect(steps('check')).toContain('node ../src/scripts/build-native.mjs --print-env >> "$GITHUB_ENV"');
    expect(steps('check')).toContain('../src/native/bin/aiws.exe --version');
    expect(readFileSync(join(repository, 'rust/.cargo/config.toml'), 'utf8')).toMatch(/\[target\.x86_64-pc-windows-gnu\]\r?\nlinker = "rust-lld"/);
    expect(steps('advisories')).toContain('cargo deny check advisories');
    expect(workflow.on.pull_request.paths).toContain('src/scripts/build-native.mjs');
    expect((workflow.jobs.build.strategy.matrix.include as Array<{ target: string }>).map((item) => item.target).sort()).toEqual([
      'aarch64-apple-darwin', 'aarch64-pc-windows-msvc', 'aarch64-unknown-linux-musl', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-musl']);
    expect(workflow.on.pull_request.paths).toEqual(expect.arrayContaining(['rust/**', 'src/shared/contract/**', 'src/package.json']));
  });

  it('only checks: read-only, no secrets, no publishing, actions pinned to commits', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(workflow.jobs) as Array<{ permissions?: unknown; steps: Array<{ uses?: string }> }>) {
      expect(job.permissions).toBeUndefined();
      for (const step of job.steps.filter((item) => item.uses)) expect(step.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
    expect(workflowText).not.toMatch(/secrets\.|upload-artifact|gh release|cargo publish/);
  });

  it('builds the target folder outside git', () => {
    expect(readFileSync(join(repository, '.gitignore'), 'utf8').split(/\r?\n/)).toContain('/rust/target/');
  });
});
