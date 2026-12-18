Each task gets its own branch, and with worktrees enabled its own folder, so agents can work in parallel without touching each other's files. When a task succeeds, AIWS delivers it to your main branch by a local merge or a pull request and cleans up after itself.

![Branches and worktrees per task](https://raw.githubusercontent.com/demirmusa/ai-agent-workspace/main/media/screenshots/worktrees.jpg)

Git is optional. A plain folder works as a project; it just has no branches, worktrees or merging.

## How a task uses Git

1. **Source branch.** A new task starts from the project's **Default main branch** (default `main`). The task form's **Source branch** field lists local and `origin` branches if one task should start elsewhere.
2. **Task branch.** When the task starts, AIWS creates `aiws/<task-id>` from that source and works there. A branch that exists only on the remote is taken from its `origin` tracking ref. Fetch first if you need the latest remote state.
3. **Same branch for the whole task.** Retries, workflow stages and follow-up instructions reuse the task's branch and workspace.

```powershell
aiws control projects update project_ID --default-branch release
aiws control tasks create project_ID 'Fix cart rounding' --base-branch feature/source
```

## Worktrees

Without worktrees, a task switches the project's own checkout to `aiws/<task-id>`. Only one agent can then work in that folder at a time, and you should commit or stash your changes before switching tasks.

Turn on **Run tasks in separate Git worktrees** in **Project settings** (off by default, per project) and choose the main branch. From then on each new task runs in its own persistent worktree, and separate tasks run concurrently. Worktrees live under the worktrees root: `wt/<project>/<task>` in the control data directory, or the folder `AIWS_CONTROL_WORKTREES_ROOT` (`aiws control serve --worktrees-root`) names. The Compose setup puts them next to your projects so Docker workers can mount them; see [Docker Deployment](Docker-Deployment#task-worktrees).

```sh
aiws control projects branches <project-id>
aiws control projects update <project-id> --use-worktree true --main-branch main
```

- Turning the setting off affects new tasks only. Existing worktree tasks keep their workspace and merge target.
- Sessions imported or resumed from outside AIWS keep their original folder.

### Dependencies in a new worktree

A new worktree contains only tracked files, so it has no `node_modules`. Before a native agent starts, AIWS links the main checkout's `node_modules` into every folder where all of these hold:

- `package.json` is tracked,
- the lock file (`package-lock.json`, `npm-shrinkwrap.json` or `yarn.lock`) matches the main checkout,
- the folder has no install yet,
- every `dependencies` and `devDependencies` package is installed in the main checkout.

The link is a junction on Windows and a relative symlink elsewhere. An empty or partial main install is not linked; the agent installs that folder itself. pnpm and Yarn PnP installs are left to the agent. Agents are told to delete the link, not its contents, before changing dependencies.

## Merge method

The merge method (**Pull request (PR) / branch merge**) in the general settings picks how finished tasks reach main. A project's Git settings can inherit or override it.

| Method | What happens |
|---|---|
| Pull request (default) | The task branch is committed and pushed to `origin`, and a pull request linked to the task is created. Needs a remote on a code host that opens pull requests, such as GitHub or Azure DevOps. |
| Direct branch merge | Task changes are committed, the latest local main is merged into the task branch, then main is fast-forwarded to the result. Nothing is pushed. |

Worktree pull requests use a merge commit that keeps history, so the repository must allow that method.

For a direct merge the target workspace must be clean and the task process must have exited.

## Automatic merge

The **Automatic merge** setting exists per project and can be overridden per task.

- **On:** a successful task moves straight to **Done** after its last workflow stage, and the merge runs in the background.
- **Off:** the task waits in review. Moving it to **Done** yourself requests the merge.

With pull requests, GitHub's own checks, reviews and branch protection are never bypassed. The pull request is merged once they pass, using GitHub auto-merge when the repository supports it.

```powershell
aiws control projects update project_ID --auto-merge true
aiws control tasks update task_ID --auto-merge inherit
```

## The Completing state

An agent finishing its work is not the same as the work being delivered. While a merge is in progress the task sits in the **Done** column with the status **Completing**. It keeps its execution slot until all of this is finished:

- pull request checks,
- the merge into main,
- verification of local main,
- cleanup of the worktree and the local and remote branches.

If a step fails, the task becomes failed and can be completed again after the problem is fixed. Tasks that depend on this one start only after it has been delivered successfully.

If you merged the task branch by hand, AIWS verifies that the task's commit is on `origin` and on local main and then treats the task as delivered without a new pull request.

### Tasks waiting in review

By default a task waiting in **Review** with a branch or pull request to deliver also keeps its slot. With automatic merge off, a few pull requests waiting for human review can then block every new task.

To let the queue go on, release the slot of tasks in review: **Slot of a task in review** in **Settings → General**, set to **Released**, or `aiws control settings set --review-slot release`. A project can override it under **Execution → Agents** in its project settings, or with `aiws control projects update <id> --review-slot keep|release|inherit`; `inherit` follows the global setting.

With the slot released:

- A task in review does not count against the global, team or project [concurrency limit](Configuration#concurrency-limits), so the next Ready task starts. With **Concurrent agents** at 1, a second task starts while the first waits in review.
- Answering the review needs a slot again. A follow-up request (from Agent Console, a code host comment or moving the task back to Ready) and a conflict recovery wait in Ready until a slot is free. Like every continuation, they take the next free slot ahead of other Ready tasks.
- The merge itself runs no agent and starts at once. While it runs, the task is **Completing** and holds a slot as described above.

## Conflicts

A conflict never leaves main half merged; it stays in the task worktree.

For AI providers, AIWS resumes the session that did the work and gives it a focused instruction: resolve and verify the conflicts, commit on the task branch, integrate main again. Then the merge is retried. If main moved on and conflicts again, the cycle repeats. These recovery runs respect the concurrency limit and the system pause switch.

Tasks that run a custom command keep their conflicts for you to resolve by hand.

## Cleanup

After a successful merge, AIWS removes the task worktree and its local `aiws/<task>` branch. Copies pushed to a remote are deleted only when they are fully contained in main. When a task pull request is confirmed merged, its head branch is deleted on GitHub; the default branch is never deleted.

Merge metadata and the conversation are kept. A failed cleanup is recorded and retried in the background without undoing the merge. Continuing a cleaned-up task recreates its worktree at the same path from the latest merge target.

## Delivery in the journal and the audit log

Each delivery step is a journal event of the task (in the task's activity, `GET /api/state` `events`). Events of a pull request delivery carry the code host's id as their prefix, such as `github.` or `azure-devops.`; a local merge uses `worktree.`.

| Event | When |
|---|---|
| `<host>.branch.pushed` | AIWS pushed the task branch to the code host (each time it delivers new commits) |
| `<host>.pull-request.opened` | AIWS opened the task's pull request, or took over the one the agent opened for the branch |
| `<host>.merge`, `.merge.waiting`, `.merge.retry`, `.merge.recovery`, `.merge.error` | The merge result the code host reports (when AIWS merged the pull request, the event carries the host, number, URL, head and merge commit), waiting for the main workspace, a retry after an outage, a recovery handed to the agent, a failure |
| `worktree.merge`, `worktree.merge.recovery`, `worktree.merge.error` | A direct branch merge, its conflict recovery and its failure |
| `<host>.branch.deleted`, `worktree.branch.deleted` | AIWS deleted a merged branch on a remote (`git push --delete`) or through the code host's API; the message names the remote or the host. The prefix follows how the task is delivered, not what the project usually does: `<host>.` for a task delivered through a pull request, `worktree.` for a task merged directly. A merge task's source branch, deleted after its merge, gets the same prefix as its task |
| `worktree.cleanup`, `.cleanup.warning`, `.cleanup.error`, `.cleanup.recovery` | Main verified and the worktree and branches removed; a folder still in use; a failed cleanup and its recovery |

The writes AIWS makes to the code host with its own credential are also in the [audit log](Security#audit-log), with the service as the actor (`source: service`, actor `AIWS`) and the project, the task and the run in the record: `git.push` for the push of the task branch, `pull-request.opened` for a new pull request, `pull-request.merged` when AIWS merges the pull request and `git.delete` for a deleted merged branch. Who asked for the merge is the separate `task.merge-requested` record of their request.

Limits of these records:

- A merge the code host only confirms, because a person or the host's own auto-merge already merged the pull request, is not the service's write: it has the `<host>.merge` journal event but no `pull-request.merged` record.
- The push and the pull request are recorded when the code host reports the pull request. If AIWS pushes the branch and the code host then fails to open the pull request (an API error, or a branch with no new commits), that push has no `git.push` record; the journal shows what happened instead.

## Git panel

With a project open, the Git button at the left of the bottom bar shows the current branch, commits to push (↑) and pull (↓), uncommitted changes (●) and a conflict warning (!). Click it to open the panel.

| Control | What it does |
|---|---|
| **Fetch** | Fetches all remotes and prunes deleted remote branches |
| **Pull** | Fast-forward only. A diverged branch shows an error instead of starting a merge |
| **Push** | Pushes the current branch. A branch without upstream is pushed to `origin` with upstream set |
| **Commit** tab | Commits every change in the main workspace, untracked files included, with a required summary and optional description. Ctrl+Enter commits. Lists recent commits |
| **Branches** tab | Each local branch with upstream state, commits ahead of and behind main, last commit, worktree and linked task. Click the task to open it |
| **Worktrees** tab | Each worktree with branch, path, uncommitted changes, linked task and unresolved conflict files |

Network commands never prompt for credentials; Git authentication must already be set up.

The service's Git (this panel, merges, deliveries, worktrees) runs no Git hooks and takes programs such as the SSH
command, credential helpers, filters and merge drivers only from your own (system or global) Git configuration, not
from the repository's `.git/config`, because an agent can write that folder. Your `pre-commit` or `pre-push` hooks do
not run for commits and pushes made here, but a push still uploads Git LFS objects (the service runs `git lfs push`
first). A repository whose own configuration sets `core.worktree` or includes another configuration file
(`include.path`, `includeIf`) is refused. See [Security](Security#the-services-git-in-a-repository-an-agent-wrote-to).

### Merge into main and delete

**Merge into main and delete** on a branch is confirmed with a second click.

- **Task branch:** uses the same path as completing the task. The worktree, local branch and merged remote copy are removed and the task becomes Done. On conflict the task's agent is started to resolve it.
- **Branch without a task, no conflict:** merged in the main worktree, then deleted.
- **Branch without a task, with conflict:** main is not touched. AIWS creates a task named **Merge <branch> into main** that resolves the conflict in a separate worktree; after it succeeds both branches are deleted.

Worktrees with uncommitted changes and remote branches that contain commits missing from main are not deleted; they are reported as warnings. Only one Git operation runs per project at a time.

## Related pages

- [Board and Tasks](Board-and-Tasks)
- [GitHub Integration](GitHub-Integration)
- [Core Concepts](Core-Concepts)
- [Agent Console and Sessions](Agent-Console-and-Sessions)
- [Troubleshooting](Troubleshooting)
