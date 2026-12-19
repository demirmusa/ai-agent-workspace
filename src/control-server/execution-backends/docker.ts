import { isAbsolute, posix, relative } from 'node:path';
import { CONTROL_TOKEN_ENV, CONTROL_URL_ENV, RUN_ID_ENV } from '../../shared/core/control-endpoint.js';
import { aiProviders } from '../ai-providers/index.js';
import { ControlError, type Run } from '../types.js';
import { launchPty, launchStream, spawnPortable, type ContainerControl } from './processes.js';
import type { AgentPaths, ExecutionBackend, ExecutionCapabilities, LaunchSpec, PreparedLaunch, RuntimeCallbacks, RuntimeHandle } from './types.js';
import { cpuMillicores, memoryBytes, WORKER_PATHS, WORKER_USER, workerAgentPaths, type WorkerSpec } from './worker.js';

const { workspace: WORKSPACE, input: INPUT, skills: SKILLS } = WORKER_PATHS, GIT = '/run/aiws/git';

async function dockerControl(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawnPortable('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stderr = ''; child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.once('error', reject); child.once('close', (code) => code === 0 ? resolve() : reject(new ControlError(stderr.trim() || 'Docker control failed.')));
  });
}

/**
 * A task worktree's Git folders in the worker. The repository's `.git` folder is mounted whole and GIT_DIR names the
 * worktree's own folder inside it (`worktrees/<name>`): Git reads the shared refs through that folder's relative
 * `commondir` link (GIT_COMMON_DIR does not reach the ref store), which this keeps pointing at the mount.
 */
function worktreeGit(gitCommonDirectory: string, gitDirectory: string): string[] {
  const inside = relative(gitCommonDirectory, gitDirectory);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new ControlError(`Docker execution needs the task worktree's Git folder inside the repository's .git folder: ${gitDirectory}`);
  return ['--mount', `type=bind,src=${gitCommonDirectory},dst=${GIT}`, '--env', `GIT_DIR=${posix.join(GIT, ...inside.split(/[\\/]/))}`, '--env', `GIT_WORK_TREE=${WORKSPACE}`];
}

/** `docker run` flags for the worker's limits; Docker has no requests, which only Kubernetes uses to place a worker. */
function dockerResources(worker: WorkerSpec): string[] {
  const bytes = memoryBytes(worker.memoryLimit)!, unit = ([['g', 1024 ** 3], ['m', 1024 ** 2], ['k', 1024]] as const).find(([, size]) => bytes % size === 0);
  return ['--pids-limit', String(worker.pidsLimit), '--memory', unit ? `${bytes / unit[1]}${unit[0]}` : String(bytes), '--cpus', String(cpuMillicores(worker.cpuLimit)! / 1000)];
}

/**
 * Stops the worker once it has run `minutes` (paused time does not count) and reports the timeout as its error.
 * Docker has no run deadline of its own, and its workers do not outlive the service, so the service keeps the time.
 */
export function withRunTimeout(minutes: number, callbacks: RuntimeCallbacks, start: (callbacks: RuntimeCallbacks) => RuntimeHandle): RuntimeHandle {
  let timer: NodeJS.Timeout | undefined, left = minutes * 60_000, since = 0, expired = false, ended = false;
  const message = `The worker ran longer than its run timeout (${minutes} minutes) and was stopped.`;
  const count = (): void => {
    if (ended || timer) return;
    since = Date.now();
    timer = setTimeout(() => { expired = true; callbacks.output('stderr', `\n${message}\n`); void handle.stop().catch(() => {}); }, left); timer.unref();
  };
  const hold = (): void => { if (!timer) return; clearTimeout(timer); timer = undefined; left = Math.max(0, left - (Date.now() - since)); };
  const end = (): void => { hold(); ended = true; };
  const handle = start({ ...callbacks, close: (code, error) => { end(); callbacks.close(code, expired ? message : error); },
    ...(callbacks.lost ? { lost: (text: string) => { end(); callbacks.lost!(text); } } : {}) });
  count();
  return { ...handle,
    pause: async () => { const mode = await handle.pause(); hold(); return mode; },
    resume: async () => { await handle.resume(); count(); },
    stop: async () => { end(); await handle.stop(); } };
}

const containerName = (run: Run): string => `aiws-control-${run.id}`;
function containerControl(run: Run): ContainerControl {
  const container = containerName(run);
  return { container, stop: () => dockerControl(['rm', '--force', container]), pause: () => dockerControl(['pause', container]), resume: () => dockerControl(['unpause', container]) };
}

/**
 * Runs each provider turn in its own worker container (`docker run --rm`) with the run's worker image and limits
 * (`RuntimeOptions.worker`), as the worker user whatever the image says. The workspace,
 * the task worktree's Git folders and the run's input and skills are mounted; the container gets a run token, never
 * the control token or the host's provider homes. With AIWS_CONTROL_SKILLS_VOLUME (the service itself runs in Docker)
 * the run files come from the data volume instead of bind mounts. Provider credentials are the run's team's
 * (auth/provider-credentials.ts), passed by name so their values never appear in the command line. The worker's user also gets the root group (GID 0):
 * the service image creates files group-writable (umask 0002), so the worker can write the worktrees and Git folders
 * the service made as root.
 */
export class DockerBackend implements ExecutionBackend {
  readonly id = 'docker';
  readonly name = 'Docker container';
  readonly label = 'Docker container';
  readonly capabilities: ExecutionCapabilities = { host: false, pause: true, pty: true };
  agentPaths(): AgentPaths { return workerAgentPaths(); }
  assertRunFiles(dataDirectory: boolean): void {
    // The data volume holds only the run files of the service's data directory.
    if (process.env.AIWS_CONTROL_SKILLS_VOLUME && !dataDirectory) throw new ControlError('Docker planning skills require the control data directory.');
  }
  prepare({ project, task, run, options, invocation, env, providerEnv }: LaunchSpec): PreparedLaunch {
    const volume = process.env.AIWS_CONTROL_SKILLS_VOLUME;
    // `--mount` is a comma-separated list: a comma or quote in a host path would add or change mount options.
    for (const path of [project.repositoryPath, task.worktree?.gitCommonDirectory, task.worktree?.gitDirectory, run.skillsDirectory, run.inputDirectory, volume]) {
      if (path && /[,"\r\n]/.test(path)) throw new ControlError(`Docker execution cannot mount a path that contains a comma, quote or line break: ${path}`);
    }
    const args = ['run', '--rm', '--init', '--name', containerName(run), '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
      ...dockerResources(options.worker), '--user', `${WORKER_USER.uid}:${WORKER_USER.gid}`, '--group-add', '0',
      '--mount', `type=bind,src=${project.repositoryPath},dst=${WORKSPACE}${options.readOnly ? ',readonly' : ''}`, '--workdir', WORKSPACE,
      ...(task.worktree?.gitCommonDirectory && task.worktree.gitDirectory ? worktreeGit(task.worktree.gitCommonDirectory, task.worktree.gitDirectory) : []),
      ...(run.skillsDirectory ? ['--mount', volume
        ? `type=volume,src=${volume},dst=${SKILLS},volume-subpath=runs/${run.id}/skills,readonly`
        : `type=bind,src=${run.skillsDirectory},dst=${SKILLS},readonly`] : []),
      ...(run.inputDirectory ? ['--mount', volume
        ? `type=volume,src=${volume},dst=${INPUT},volume-subpath=runs/${run.id}/input,readonly`
        : `type=bind,src=${run.inputDirectory},dst=${INPUT},readonly`] : []),
      '--add-host', 'host.docker.internal:host-gateway',
      ...(process.env.AIWS_CONTROL_DOCKER_NETWORK ? ['--network', process.env.AIWS_CONTROL_DOCKER_NETWORK] : []),
      '--env', `${RUN_ID_ENV}=${run.id}`, '--env', `AIWS_TASK_ID=${task.id}`,
      '--env', `AIWS_AGENT_ID=${run.executionSnapshot?.agent?.id ?? ''}`, '--env', `AIWS_SKILLS_DIR=${SKILLS}`,
      '--env', `AIWS_AGENT_DIRECTORY_FILE=${INPUT}/agents.json`,
      '--env', `${CONTROL_URL_ENV}=${options.controlUrl}`,
      // Values the container needs from the service's environment are passed by name, so they never appear in its arguments.
      ...Object.keys(providerEnv).flatMap((name) => ['--env', name]),
      ...(options.token ? ['--env', CONTROL_TOKEN_ENV] : []),
      // Only the provider credentials of the run's team (or the installation's where it may use them): runner.ts put exactly those in `env`.
      ...aiProviders.credentialEnv().filter((name) => env[name]).flatMap((name) => ['--env', name]),
      '--interactive', ...(run.terminalMode === 'pty' ? ['--tty'] : []), options.worker.image, invocation.executable, ...invocation.args];
    // The `docker` CLI gets the provider's environment: the container receives the values named above from it.
    return { executable: 'docker', args, input: invocation.input, env };
  }
  launch({ project, run, options }: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    return withRunTimeout(options.worker.timeoutMinutes, callbacks, (guarded) => run.terminalMode === 'pty'
      ? launchPty(project, run, prepared.executable, prepared.args, prepared.env, guarded, {}, containerControl(run))
      : launchStream(project.repositoryPath, prepared, guarded, containerControl(run)));
  }
}
