import { join } from 'node:path';
import type { Project, Run } from '../types.js';
import { launchPty, launchStream } from './processes.js';
import type { AgentPaths, ExecutionBackend, ExecutionCapabilities, LaunchSpec, PreparedLaunch, RuntimeCallbacks, RuntimeHandle } from './types.js';

/** Runs the provider directly on this machine as the service's user, in the shared PTY host or as a stream process. */
export class NativeBackend implements ExecutionBackend {
  readonly id = 'native';
  readonly name = 'This system (native)';
  readonly label = 'Bu sistem (native)';
  readonly capabilities: ExecutionCapabilities = { host: true, pause: true, pty: true };
  agentPaths(run: Run, project: Project): AgentPaths {
    return { workspace: project.repositoryPath, input: run.inputDirectory ?? '', skills: run.skillsDirectory ?? '', join };
  }
  prepare({ invocation, env }: LaunchSpec): PreparedLaunch {
    return { executable: invocation.executable, args: invocation.args, input: invocation.input, env };
  }
  launch({ project, run }: LaunchSpec, prepared: PreparedLaunch, callbacks: RuntimeCallbacks): RuntimeHandle {
    if (run.terminalMode === 'pty') return launchPty(project, run, prepared.executable, prepared.args, prepared.env, callbacks);
    return launchStream(project.repositoryPath, prepared, callbacks);
  }
}
