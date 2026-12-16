import { isAbsolute, posix, relative } from 'node:path';
import { aiProviders } from '../ai-providers/index.js';
import { ControlError, type Run } from '../types.js';
import { launchPty, launchStream, spawnPortable, type ContainerControl } from './processes.js';
import type { AgentPaths, ExecutionBackend, ExecutionCapabilities, LaunchSpec, PreparedLaunch, RuntimeCallbacks, RuntimeHandle } from './types.js';
import { WORKER_LIMITS, WORKER_PATHS, workerAgentPaths } from './worker.js';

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

const containerName = (run: Run): string => `aiws-control-${run.id}`;
function containerControl(run: Run): ContainerControl {
  const container = containerName(run);
  return { container, stop: () => dockerControl(['rm', '--force', container]), pause: () => dockerControl(['pause', container]), resume: () => dockerControl(['unpause', container]) };
}

/**
 * Runs each provider turn in its own worker container (`docker run --rm`) from the configured image. The workspace,
 * the task worktree's Git folders and the run's input and skills are mounted; the container gets a run token, never
 * the control token or the host's provider homes. With AIWS_CONTROL_SKILLS_VOLUME (the service itself runs in Docker)
 * the run files come from the data volume instead of bind mounts. The worker's user also gets the root group (GID 0):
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
      '--pids-limit', String(WORKER_LIMITS.pids), '--memory', `${WORKER_LIMITS.memoryGiB}g`, '--cpus', String(WORKER_LIMITS.cpus), '--group-add', '0',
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
      '--env', `AIWS_RUN_ID=${run.id}`, '--env', `AIWS_TASK_ID=${task.id}`,
      '--env', `AIWS_AGENT_ID=${run.executionSnapshot?.agent?.id ?? ''}`, '--env', `AIWS_SKILLS_DIR=${SKILLS}`,
      '--env', `AIWS_AGENT_DIRECTORY_FILE=${INPUT}/agents.json`,
      '--env', `AIWS_CONTROL_URL=${options.controlUrl}`,
      // Values the container needs from the service's environment are passed by name, so they never appear in its arguments.
      ...Object.keys(providerEnv).flatMap((name) => ['--env', name]),
      ...(options.token ? ['--env', 'AIWS_CONTROL_TOKEN'] : []),
      ...aiProviders.list().flatMap((item) => item.credentialEnv).filter((name) => process.env[name]).flatMap((name) => ['--env', name]),
      '--interactive', ...(run.terminalMode === 'pty' ? ['--tty'] : []), options.image, invocation.executable, ...invocation.args];
    // The `docker` CLI gets the provider's environment: the container receives the values named above from it.
    return { executable: 'docker', args, input: invocation.input, env };
  }
  launch({ project, run }: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    if (run.terminalMode === 'pty') return launchPty(project, run, prepared.executable, prepared.args, prepared.env, callbacks, {}, containerControl(run));
    return launchStream(project.repositoryPath, prepared, callbacks, containerControl(run));
  }
}
