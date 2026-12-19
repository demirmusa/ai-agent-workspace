import { homedir, platform } from 'node:os';
import { resolve } from 'node:path';
import { CONTROL_TOKEN_ENV, CONTROL_URL_ENV, RUN_ID_ENV } from '../shared/core/control-endpoint.js';
import type { Project, Run, Task } from './types.js';
import { ControlError } from './types.js';
import { effectiveProviderArgs } from './provider-args.js';
import { aiProviders, DIRECT_PROMPT_LIMIT, type LaunchContext, type ProviderInvocation } from './ai-providers/index.js';
import { applyCredentials, installationCredentials } from './auth/provider-credentials.js';
import { executionBackends, type ExecutionBackend, type LaunchSpec, type PreparedLaunch, type RuntimeCallbacks, type RuntimeHandle, type RuntimeOptions } from './execution-backends/index.js';

/** Longer resume messages are written to prompt.md, keeping the command line within Windows limits. */
export { DIRECT_PROMPT_LIMIT };

export function providerInvocation(task: Task, prompt: string, readOnly = false): ProviderInvocation {
  if (task.provider === 'command') {
    if (readOnly) throw new ControlError(`Read-only planning requires ${aiProviders.names()}; arbitrary commands cannot enforce this policy.`);
    if (!task.command) throw new ControlError('A command task requires command.executable and command.args.');
    return { executable: task.command.executable, args: task.command.args, input: prompt };
  }
  return aiProviders.require(task.provider).headlessInvocation(task, prompt, readOnly);
}

/** The provider turn of a run: its command line and environment, built by the provider, then wrapped by the run's execution backend. */
function prepareLaunch(project: Project, task: Task, run: Run, prompt: string, options: RuntimeOptions): { backend: ExecutionBackend; spec: LaunchSpec; prepared: PreparedLaunch } {
  const backend = executionBackends.forRun(run);
  if (options.readOnly && run.terminalMode === 'pty') throw new ControlError('Read-only planning uses the bounded provider interface, not an interactive terminal.');
  const effectiveTask = { ...task };
  if (run.executionSnapshot) {
    effectiveTask.provider = run.executionSnapshot.provider;
    delete effectiveTask.model; delete effectiveTask.reasoningEffort; delete effectiveTask.command;
    if (run.executionSnapshot.model !== undefined) effectiveTask.model = run.executionSnapshot.model;
    if (run.executionSnapshot.reasoningEffort !== undefined) effectiveTask.reasoningEffort = run.executionSnapshot.reasoningEffort;
    if (run.executionSnapshot.command !== undefined) effectiveTask.command = run.executionSnapshot.command;
  }
  let invocation = providerInvocation(effectiveTask, prompt, options.readOnly);
  const paths = backend.agentPaths(run, project);
  const nativePrompt = `Read and follow the task instructions in ${paths.join(paths.input, 'prompt.md')}. Perform the work in the current project. When finished, run aiws control complete --run ${run.id} --summary Completed. If unsuccessful add --failed. This is a real interactive terminal.`;
  const provider = effectiveTask.provider === 'command' ? undefined : aiProviders.require(effectiveTask.provider);
  const context: LaunchContext = { project, run, task: effectiveTask, prompt, nativePrompt, readOnly: Boolean(options.readOnly), paths };
  if (provider) {
    if (run.terminalMode === 'pty') invocation = provider.terminalInvocation(effectiveTask.model, nativePrompt);
    invocation = provider.prepareSession(invocation, context);
  }
  if (run.historyResume) {
    if (!provider || !provider.sessionIdPattern.test(run.historyResume.sessionId) || run.historyResume.provider !== provider.id) throw new ControlError('Invalid historical provider session reference.');
    if (!backend.capabilities.host) throw new ControlError('Historical provider sessions require native execution mode.');
    // The resumed session already knows the task, so the new message goes in directly instead of through prompt.md.
    const message = run.historyResume.initialMessage.trim() ? [prompt.length <= DIRECT_PROMPT_LIMIT ? prompt : nativePrompt] : [];
    invocation = provider.resumeInvocation(run.historyResume.sessionId, message, context);
  }
  const extraArgs = effectiveProviderArgs(effectiveTask.provider, options.providerArgs, effectiveTask.model, options.readOnly, effectiveTask.reasoningEffort);
  if (provider && extraArgs.length) invocation.args = provider.mergeArgs(invocation.args, extraArgs, context);
  const providerEnv = provider?.runEnv(Boolean(options.readOnly)) ?? {};
  const env: NodeJS.ProcessEnv = { ...process.env, [RUN_ID_ENV]: run.id, AIWS_TASK_ID: task.id,
    AIWS_AGENT_ID: run.executionSnapshot?.agent?.id ?? '', AIWS_SKILLS_DIR: paths.skills,
    AIWS_AGENT_DIRECTORY_FILE: run.inputDirectory ? paths.join(paths.input, 'agents.json') : '',
    [CONTROL_URL_ENV]: options.controlUrl, ...(options.token ? { [CONTROL_TOKEN_ENV]: options.token } : {}),
    ...providerEnv };
  if (run.historyResume && options.providerHome) {
    // Pointing CLAUDE_CONFIG_DIR at the default ~/.claude moves Claude's config file
    // to ~/.claude/.claude.json and starts first-run onboarding, so only a custom home is passed.
    const resumed = aiProviders.require(run.historyResume.provider), key = resumed.homeEnv;
    const fallback = resumed.homeDirectory({}, homedir());
    const same = (a: string, b: string) => platform() === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
    if (key && (process.env[key] || !same(options.providerHome, fallback))) env[key] = options.providerHome;
  }
  // Provider credentials: the team's, else the installation's where allowed; never another team's or the service's own secrets.
  const credentials = options.credentials ?? installationCredentials();
  applyCredentials(env, credentials);
  if (options.accountEnv) {
    if (!backend.capabilities.host) throw new ControlError('Provider accounts run only in native execution mode.');
    // An API key or token in the service environment would take precedence over the chosen account.
    for (const name of provider?.accounts?.overrideEnv ?? []) delete env[name];
    Object.assign(env, options.accountEnv);
  }
  if (options.readOnly) {
    delete env[CONTROL_TOKEN_ENV]; delete env[CONTROL_URL_ENV];
    delete env[RUN_ID_ENV]; delete env.AIWS_TASK_ID;
  }
  const spec: LaunchSpec = { project, task, run, options, invocation, env, credentials, providerEnv, paths };
  return { backend, spec, prepared: backend.prepare(spec) };
}

/** The command that starts the run's provider turn on this machine (the provider itself, or what runs it elsewhere). */
export function prepareRuntime(project: Project, task: Task, run: Run, prompt: string, options: RuntimeOptions): PreparedLaunch {
  return prepareLaunch(project, task, run, prompt, options).prepared;
}

/** Starts the run's provider turn with its execution backend. */
export function launchRuntime(project: Project, task: Task, run: Run, prompt: string, options: RuntimeOptions, callbacks: RuntimeCallbacks): RuntimeHandle {
  const { backend, spec, prepared } = prepareLaunch(project, task, run, prompt, options);
  return backend.launch(spec, prepared, callbacks);
}
