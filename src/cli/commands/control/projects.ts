import { Option, type Command } from 'commander';
import { resolve } from 'node:path';
import { addWorkerOptions, booleanOption, codeHostId, limitOption, print, readLocalJson, request, segment, workerOptions } from './client.js';

/** A clone may take as long as the service lets Git run (10 minutes), plus the project's creation. */
const CLONE_TIMEOUT = 11 * 60_000;

/** A scan lists the host's repositories and reads up to 200 .aiws.yml files. */
const ONBOARDING_SCAN_TIMEOUT = 5 * 60_000;
/** Polls an onboarding job until every repository is done. */
async function waitForOnboarding(command: Command, jobId: string): Promise<unknown> {
  for (;;) {
    const job = await request(command, `/api/onboarding/${segment(jobId)}`);
    if (job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** Local projects, provider sessions in their folders, AI planning and optional code host connections. */
export function registerProjectCommands(control: Command): void {
  const projects = control.command('projects').description('Manage local projects and optional code host connections (such as GitHub Projects).');
  projects.command('show <id>').action(async (id, _options, command) => print(await request(command, `/api/projects/${segment(id)}`)));
  projects.command('list').description('List projects; --workspace lists only the projects of one workspace.').option('--workspace <workspace>', 'workspace id or name')
    .action(async (options, command) => print(options.workspace ? await request(command, `/api/projects?workspace=${segment(options.workspace)}`) : (await request(command, '/api/state')).projects));
  projects.command('create <name>').description('Register an existing folder (--path), or clone a repository URL into the service\'s projects root (--clone).')
    .option('--path <path>', 'existing repository working directory').option('--clone <url>', 'HTTPS repository URL the service clones with its code host credentials').option('--folder <name>', 'folder name in the projects root for --clone (default: the repository name)')
    .option('--description <text>', 'project description', '').option('--default-branch <branch>', 'default source branch for new tasks (default: main, or the cloned repository\'s HEAD branch)')
    .option('--workspace <workspace>', 'workspace id or name the project is listed in (default: the default workspace)')
    .action(async (name, options, command) => {
      if (!options.path === !options.clone) throw new Error('Give either --path or --clone.');
      if (options.folder && !options.clone) throw new Error('--folder needs --clone.');
      const fields = { name, description: options.description, ...(options.defaultBranch ? { defaultBranch: options.defaultBranch } : {}), ...(options.workspace ? { workspaceId: options.workspace } : {}) };
      print(options.clone ? await request(command, '/api/projects', 'POST', { ...fields, clone: { url: options.clone, ...(options.folder ? { folder: options.folder } : {}) } }, CLONE_TIMEOUT)
        : await request(command, '/api/projects', 'POST', { defaultBranch: 'main', ...fields, repositoryPath: resolve(options.path) }));
    });
  const onboard = projects.command('onboard [repositories...]').description('Add many repositories of a code host as projects at once: each is cloned into the projects root, gets the defaults (and its own .aiws.yml), and repositories that already are projects are skipped.')
    .option('--host <id>', 'code host (default: the first one)').option('--all', 'every repository the code host lists', false).option('--match <pattern>', 'repositories whose name matches, * matches any text (such as acme/*)')
    .option('--defaults-file <file>', 'project defaults as a JSON object (worker, maxConcurrent, autoStartWorkItems, autoStartLabel, labels, taskMergeMode, autoMerge, description)')
    .option('--max-concurrent <count>', 'most agents each project runs at once').option('--auto-start-work-items <boolean>', 'start new work items without the trigger word: true or false').option('--auto-start-label <label>', 'start only new work items with this label')
    .option('--connect', 'connect each project to the code host (its linked board)', false).option('--team <team>', 'move each project to this team (id or name)').option('--concurrency <count>', 'repositories cloned at once, 1 to 8 (default 3)')
    .option('--wait', 'wait until every repository is done and print the result', false);
  addWorkerOptions(onboard, { image: true }).action(async (repositories: string[], options, command) => {
    const host = await codeHostId(command, options.host);
    let names = repositories;
    if (options.all || options.match) {
      const pattern = options.match ? new RegExp(`^${String(options.match).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i') : null;
      const listed = await request(command, `/api/code-hosts/${segment(host)}/repositories`) as Array<{ repository: string; archived?: boolean }>;
      names = [...names, ...listed.filter((item) => !item.archived && (!pattern || pattern.test(item.repository))).map((item) => item.repository)];
    }
    if (!names.length) throw new Error('Name the repositories (owner/name or an HTTPS URL), or use --all or --match.');
    const autoStartWorkItems = booleanOption(options.autoStartWorkItems, '--auto-start-work-items'), worker = workerOptions(options);
    const defaults = { ...(options.defaultsFile ? await readLocalJson(options.defaultsFile) as Record<string, unknown> : {}), ...(worker ? { worker } : {}), ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: Number(options.maxConcurrent) }),
      ...(autoStartWorkItems === undefined ? {} : { autoStartWorkItems }), ...(options.autoStartLabel === undefined ? {} : { autoStartLabel: options.autoStartLabel }) };
    const job = await request(command, '/api/onboarding', 'POST', { host, repositories: [...new Set(names)], ...(Object.keys(defaults).length ? { defaults } : {}), ...(options.connect ? { connect: true } : {}),
      ...(options.team ? { team: options.team } : {}), ...(options.concurrency === undefined ? {} : { concurrency: Number(options.concurrency) }) });
    print(options.wait ? await waitForOnboarding(command, job.id) : job);
  });
  projects.command('onboarding [job]').description('Show bulk onboarding jobs and opt-in discovery, or one job with the outcome of each repository.').option('--cancel', 'stop the job: repositories still queued are not added', false)
    .action(async (job, options, command) => {
      if (options.cancel && !job) throw new Error('--cancel needs the job id.');
      print(job ? await request(command, `/api/onboarding/${segment(job)}${options.cancel ? '/cancel' : ''}`, options.cancel ? 'POST' : 'GET', options.cancel ? {} : undefined) : await request(command, '/api/onboarding'));
    });
  projects.command('discover').description('Scan the discovery code host now for repositories with a .aiws.yml (or the discovery topic) and add them as projects (settings set --discovery).').option('--wait', 'wait until the found repositories are added', false)
    .action(async (options, command) => {
      const result = await request(command, '/api/onboarding/scan', 'POST', {}, ONBOARDING_SCAN_TIMEOUT);
      print(options.wait && result.job ? { scan: result.scan, job: await waitForOnboarding(command, result.job.id) } : result);
    });
  const update = projects.command('update <id>').description('Change project settings; --worker-* options override the global worker settings for this project.').option('--name <name>').option('--path <path>').option('--description <text>').option('--default-branch <branch>').option('--auto-merge <boolean>', 'task pull request auto-merge: true or false')
    .addOption(new Option('--use-worktree <boolean>').choices(['true', 'false'])).option('--main-branch <branch>').option('--max-concurrent <count>', 'most agents this project runs at once, or none to remove the limit')
    .addOption(new Option('--review-slot <mode>', 'whether a task waiting in review keeps its execution slot (keep) or frees it (release); inherit uses the global setting').choices(['keep', 'release', 'inherit']))
    .option('--auto-start-work-items <boolean>', 'start new work items that people with write access open on the code host without the trigger word: true or false').option('--auto-start-label <label>', 'start only new work items with this label, or none for every new one')
    .option('--linked-users-only <boolean>', 'let only people whose code host account is linked to an AIWS user with permission on the project start work, send requests or answer agents from work items and comments: true or false')
    .option('--worker-defaults', 'remove every worker override, so the global worker settings apply');
  addWorkerOptions(update, { image: true, inherit: true }).action(async (id, options, command) => {
      const autoMerge = booleanOption(options.autoMerge, '--auto-merge'), autoStartWorkItems = booleanOption(options.autoStartWorkItems, '--auto-start-work-items'), linkedUsersOnly = booleanOption(options.linkedUsersOnly, '--linked-users-only');
      const worker = options.workerDefaults ? null : workerOptions(options), fields = Object.fromEntries(Object.entries(options).filter(([key]) => !key.startsWith('worker')));
      print(await request(command, `/api/projects/${segment(id)}`, 'PATCH', { ...fields, ...(worker === undefined ? {} : { worker }), ...(options.useWorktree === undefined ? {} : { useWorktree: options.useWorktree === 'true' }), ...(autoMerge === undefined ? {} : { autoMerge }), ...(autoStartWorkItems === undefined ? {} : { autoStartWorkItems }), ...(linkedUsersOnly === undefined ? {} : { linkedUsersOnly }), ...(options.autoStartLabel === undefined ? {} : { autoStartLabel: options.autoStartLabel === 'none' ? null : options.autoStartLabel }), ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: limitOption(options.maxConcurrent) }), ...(options.reviewSlot === undefined ? {} : { reviewSlot: options.reviewSlot === 'inherit' ? null : options.reviewSlot }), ...(options.path ? { repositoryPath: resolve(options.path) } : {}) }));
    });
  projects.command('branches <id>').description('List local Git branches for a project.').action(async (id, _options, command) => { const project = await request(command, `/api/projects/${segment(id)}`); print(await request(command, '/api/repository/branches', 'POST', { path: project.repositoryPath })); });
  projects.command('delete <id>').action(async (id, _options, command) => print(await request(command, `/api/projects/${segment(id)}`, 'DELETE')));
  projects.command('detect <path>').description('Discover the code host repository and boards from the backend Git remote.').option('--host <id>', 'code host to ask (default: the one the remote belongs to)').action(async (path, options, command) => print(await request(command, '/api/repository/detect', 'POST', { path, ...(options.host ? { host: options.host } : {}) })));
  projects.command('plan <id> <message>').description('Converse with a real planning agent and create its validated tasks.').option('--agent <id>').option('--draft', 'plan without creating tasks', false)
    .action(async (id, message, options, command) => print(await request(command, `/api/projects/${segment(id)}/plan`, 'POST', { message, ...(options.agent ? { agentId: options.agent } : {}), createTasks: !options.draft })));
  projects.command('conversation <id>').action(async (id, _options, command) => print((await request(command, '/api/state')).plannerMessages.filter((message: any) => message.projectId === id)));
  projects.command('sessions <id>').description('Read existing Codex and Claude sessions belonging to the project directory.').addOption(new Option('--provider <provider>').choices(['codex', 'claude'])).option('--search <text>', 'match title, first user message or session ID across all pages').addOption(new Option('--sort <order>').choices(['recent', 'oldest', 'created'])).option('--limit <number>', 'page size', '20').option('--cursor <cursor>').option('--refresh', 'refresh the read-only history index', false)
    .action(async (id, options, command) => {
      const params = new URLSearchParams({ limit: options.limit });
      if (options.provider) params.set('provider', options.provider);
      if (options.search) params.set('q', options.search);
      if (options.sort) params.set('sort', options.sort);
      if (options.cursor) params.set('cursor', options.cursor);
      if (options.refresh) params.set('refresh', '1');
      print(await request(command, `/api/projects/${segment(id)}/sessions?${params}`));
    });
  projects.command('session <projectId> <sessionId>').description('Read a provider session transcript without starting a task.').option('--cursor <cursor>').option('--limit <number>', 'event page size', '100')
    .action(async (projectId, sessionId, options, command) => {
      const params = new URLSearchParams({ limit: options.limit }); if (options.cursor) params.set('cursor', options.cursor);
      print(await request(command, `/api/projects/${segment(projectId)}/sessions/${segment(sessionId)}?${params}`));
    });
  projects.command('resume <projectId> <sessionId>').description('Explicitly continue the original provider session; listing or reading never starts it.').option('--message <text>', 'new instruction; required for stream mode').addOption(new Option('--terminal <mode>').choices(['stream', 'pty']).default('pty'))
    .action(async (projectId, sessionId, options, command) => print(await request(command, `/api/projects/${segment(projectId)}/sessions/${segment(sessionId)}/resume`, 'POST', { terminalMode: options.terminal, ...(options.message === undefined ? {} : { message: options.message }) })));
  projects.command('draft <id> <message>').description('Prepare one editable task draft with a read-only AI; never creates tasks or runs.').option('--agent <id>').option('--draft-file <file>', 'current form fields as a JSON object').option('--history-file <file>', 'modal conversation as a JSON array of role/text messages')
    .action(async (id, message, options, command) => print(await request(command, `/api/projects/${segment(id)}/draft`, 'POST', {
      message, ...(options.agent ? { agentId: options.agent } : {}),
      ...(options.draftFile ? { draft: await readLocalJson(options.draftFile) } : {}),
      ...(options.historyFile ? { messages: await readLocalJson(options.historyFile) } : {}),
    })));
  projects.command('organize <id>').description('Let an AI order the backlog against the ready queue, record dependencies and move actionable tasks to Ready; no board task is created.').option('--cancel', 'stop the running organizer', false)
    .action(async (id, options, command) => print(await request(command, `/api/projects/${segment(id)}/organize${options.cancel ? '/cancel' : ''}`, 'POST', {})));
  projects.command('connect <id>').option('--host <id>', 'code host (default: the one the remote belongs to)').option('--repository <owner/repo>', 'manual connection override').option('--owner <owner>').option('--number <number>', 'Project number selected from discovery')
    .addOption(new Option('--owner-type <type>').choices(['user', 'organization']).default('user')).option('--status-field <name>', 'Projects status field', 'Status')
    .option('--create-project', 'create and link a GitHub Project after discovering the repository', false).option('--project-title <title>')
    .option('--create-repository', 'create a GitHub repository for a folder without a GitHub remote, then a linked Project', false).option('--repository-name <name>').option('--public', 'make the created repository public', false)
    .option('--statuses <json>', 'task status to GitHub option name mapping as a JSON object')
    .option('--take-over', 'take the repository over when another control center claims it (system administrators only)', false)
    .action(async (id, options, command) => {
      const statuses: unknown = options.statuses === undefined ? undefined : JSON.parse(options.statuses);
      if (statuses !== undefined && (!statuses || typeof statuses !== 'object' || Array.isArray(statuses) || Object.values(statuses).some((value) => typeof value !== 'string'))) throw new Error('--statuses must be a JSON object containing string values.');
      if (!options.repository) { print(await request(command, `/api/projects/${segment(id)}/connect`, 'POST', { ...(options.host ? { host: options.host } : {}), ...(options.number ? { projectNumber: Number(options.number) } : {}), ...(options.owner ? { projectOwner: options.owner, projectOwnerType: options.ownerType } : {}), createProject: options.createProject, ...(options.projectTitle ? { projectTitle: options.projectTitle } : {}), ...(options.createRepository ? { createRepository: true, repositoryPrivate: !options.public, ...(options.repositoryName ? { repositoryName: options.repositoryName } : {}) } : {}), ...(options.takeOver ? { takeOver: true } : {}) })); return; }
      if (options.takeOver) throw new Error('--take-over needs Git discovery; omit --repository, or connect manually and then run projects claim <id> --take-over.');
      if (!options.owner || !options.number) throw new Error('Manual --repository connections also require --owner and --number; omit --repository to use Git discovery.');
      print(await request(command, `/api/projects/${segment(id)}`, 'PATCH', { connection: { ...(options.host ? { host: options.host } : {}), repository: options.repository, owner: options.owner, number: Number(options.number), ownerType: options.ownerType, statusField: options.statusField, ...(statuses ? { statuses } : {}) } }));
    });
  projects.command('disconnect <id>').action(async (id, _options, command) => print(await request(command, `/api/projects/${segment(id)}`, 'PATCH', { connection: null })));
  projects.command('claim <id>').description('Check which control center owns the connected repository and claim it for this one when it is free.')
    .option('--take-over', 'take the repository over from the control center that claims it (system administrators only)', false)
    .action(async (id, options, command) => print(await request(command, `/api/projects/${segment(id)}/claim`, 'POST', options.takeOver ? { takeOver: true } : {})));
  projects.command('sync <id>').action(async (id, _options, command) => print(await request(command, `/api/projects/${segment(id)}/sync`, 'POST', {})));
}
