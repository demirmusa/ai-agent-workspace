# Azure DevOps code host: design

The built-in Azure DevOps plugin (`aiws.azure-devops`, code host id `azure-devops`) implements the code host extension
point (`src/control-server/code-hosts.ts`) for Azure Repos and Azure Boards. Everything Azure-specific lives in this
folder and in `src/assets/plugins/aiws-azure-devops` (manifest, connection form, texts); the core talks to it only
through the extension point. The GitHub plugin (`src/plugins/github`) is the reference for behavior; this page maps each
capability to the Azure DevOps REST API (version 7.1, `https://dev.azure.com/{organization}`; identities on
`https://vssps.dev.azure.com/{organization}`). Azure DevOps Server works with `AIWS_AZURE_DEVOPS_URL` set to the
collection's parent URL (`https://server/tfs`, organization = collection).

## Names

| AIWS | Azure DevOps |
|---|---|
| repository (`Project.connection.repository`) | `organization/project/repository`, the Git repository in a team project |
| work item (`Task.workItem.number`) | a work item id (organization-wide integer) |
| board | the work items of one work item type under one area path of the team project (Azure Boards) |
| task status | the work item state (`System.State`), through the state categories of the work item type |
| label | a work item tag (`System.Tags`) |
| pull request | an Azure Repos pull request (`pullRequestId`) |

Remotes it recognises: `https://dev.azure.com/{org}/{project}/_git/{repo}`, the same with `{org}@` in front (the URL the
Azure DevOps web page offers), `https://{org}.visualstudio.com/{project}/_git/{repo}` (old URLs, with or without
`DefaultCollection`), `git@ssh.dev.azure.com:v3/{org}/{project}/{repo}` and URLs under `AIWS_AZURE_DEVOPS_URL`.
Names are compared case-insensitively, as Azure DevOps does; `%20` in project and repository names is decoded.

## Capabilities

### identity: authentication and Git credentials

Credentials, first configured wins (`auth.ts`):

1. Personal access token: `AIWS_AZURE_DEVOPS_TOKEN_FILE` or `AIWS_AZURE_DEVOPS_TOKEN` (scopes: Code read & write,
   Work items read & write, Identity read, Project and team read). REST: `Authorization: Basic base64(":" + pat)`.
2. Microsoft Entra ID service principal with a client secret: `AIWS_AZURE_DEVOPS_TENANT_ID`,
   `AIWS_AZURE_DEVOPS_CLIENT_ID`, `AIWS_AZURE_DEVOPS_CLIENT_SECRET_FILE` or `..._CLIENT_SECRET`. Token:
   `POST {authority}/{tenant}/oauth2/v2.0/token` (`grant_type=client_credentials`,
   `scope=499b84ac-1321-427f-aa17-267ca6975798/.default`, the Azure DevOps resource).
3. Workload identity (Kubernetes, AKS workload identity or any federated credential): `AZURE_FEDERATED_TOKEN_FILE`
   with `AZURE_CLIENT_ID` and `AZURE_TENANT_ID` (the variables the AKS webhook injects; the `AIWS_AZURE_DEVOPS_*` ids
   win when set). Same token endpoint with `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`
   and the file's content (read again for every token, as the platform rotates it) as `client_assertion`.
4. On a desktop with none of these: the Azure CLI login (`az account get-access-token --resource 499b84ac-...`), like
   GitHub's `gh auth token`. `authorize()` opens `az login` in a terminal.

Entra tokens are kept in memory and minted again five minutes before they expire. `AZURE_AUTHORITY_HOST` changes the
authority (sovereign clouds). Inline secrets are removed from the environment once read, so agents and terminals do not
inherit them; files are preferred. Every secret value (PAT, client secret, Entra tokens, webhook secret) is reported by
`identity.secrets()` and so redacted from the journal, conversations and posted comments; the variable names are in
`credentialEnv`.

- `status()`: `GET {org}/_apis/connectionData` → `authenticatedUser` (organization from `AIWS_AZURE_DEVOPS_ORGANIZATION`
  or the first connected project). PAT scopes cannot be read back, so `scopes` is null.
- `gitCredentials(repository)`: only for service credentials (1-3), never for the desktop Azure CLI login, which keeps
  Git's own credential helper (Git Credential Manager) in charge, as GitHub does with `gh`. Username `aiws`, password
  the PAT or the Entra access token (Azure Repos accepts both with Basic authentication; GCM does the same with
  `azreposCredentialType=oauth`), with `expiresAt` for Entra tokens. AIWS's askpass never answers for a remote URL that
  names a user (`https://org@dev.azure.com/...`): such remotes keep Git's own helpers; clones AIWS makes use
  `cloneUrl`, which names none.

### repositories

- `fromRemote(url)`: the forms above → `org/project/repo`.
- `detect(path)`: the origin remote → `GET {org}/{project}/_apis/git/repositories/{repo}` (default branch, web URL),
  plus what the connection form offers: `GET {org}/{project}/_apis/wit/workitemtypecategories/Microsoft.RequirementCategory`
  (the process's backlog type: Issue, User Story, Product Backlog Item or Requirement) and
  `GET {org}/{project}/_apis/wit/classificationnodes/Areas?$depth=5` (area paths).
- `cloneUrl(repo)`: `https://dev.azure.com/{org}/{project}/_git/{repo}` (no user part).
- `list()`: `GET {org}/_apis/git/repositories` for the configured organization(s) (Cloud 17 picker).
  Disabled repositories are left out. Azure Repos has no repository topics and lists no last push, so `topics` and
  `pushedAt` stay empty and opt-in discovery reads `.aiws.yml` at every pass.
- `file(repository, path)`: `GET {org}/{project}/_apis/git/repositories/{repo}/items?path=/{path}&includeContent=true&$format=json`
  (the default branch): 404 or a folder → null, binary → 415, larger than 64 KiB → 413.

### connections

`connection = { host: 'azure-devops', repository: 'org/project/repo', areaPath, workItemType, statuses?, trustedGroups? }`.
`validate` checks the names; `connect` reads the repository (it must exist) and fills the defaults: area path = the team
project's root area, work item type = the requirement category's default type, trusted groups = Contributors and
Project Administrators.

### workItems: intake and status (Azure Boards)

- Board items: WIQL `POST {org}/{project}/_apis/wit/wiql?timePrecision=true` —
  `[System.TeamProject] = @project AND [System.WorkItemType] = '<type>' AND [System.AreaPath] UNDER '<areaPath>' AND
  [System.State] NOT IN (<Completed and Removed states>)`, then `POST {org}/_apis/wit/workitemsbatch` (`$expand:
  Relations`, 200 ids per call). Linked tasks are read by id whatever their state. Work items that were completed before
  AIWS saw them are not imported (an area path can hold years of closed work); the download action imports them.
- Status: `GET {org}/{project}/_apis/wit/workitemtypes/{type}/states` gives each state's category (Proposed,
  InProgress, Resolved, Completed, Removed), so the mapping works for every process (Basic, Agile, Scrum, CMMI and
  inherited ones). backlog, ready, failed → first Proposed state; running, waiting, paused → first InProgress;
  review, completing → first Resolved (InProgress when the type has none); done → first Completed; cancelled → first
  Removed (Completed when none). Back: Proposed → backlog, InProgress → running, Resolved → review, Completed → done,
  Removed → cancelled; a state that still maps to the task's current status keeps it (ready stays ready). The
  connection's `statuses` (`{ "review": "Ready for QA" }`) overrides single states. Board columns are a view over states
  (and per-team custom columns), so AIWS writes the state, never `System.BoardColumn`.
- Writes: `POST {org}/{project}/_apis/wit/workitems/${type}` and `PATCH {org}/_apis/wit/workitems/{id}` (JSON Patch:
  `System.Title`, `System.Description`, `System.State`, `System.Tags`, `System.AreaPath`). Description is HTML in Azure
  Boards; task descriptions are Markdown-like text, converted both ways (`html.ts`) so a round trip is stable.
- Task marker: a `Hyperlink` relation `https://aiws.invalid/tasks/<task id>` on the work item (the GitHub plugin uses an
  HTML comment in the issue body; Azure's rich text editor may drop comments, a relation survives edits). As on GitHub
  it links a task to a work item only when a trusted account created it, and a lost create is reconciled by title +
  marker before creating again.
- Trust (GitHub: owner, member, collaborator): the creator (`System.CreatedBy`) or comment author must belong, directly
  or through groups, to one of the connection's `trustedGroups` in the team project (default Contributors and Project
  Administrators). `GET vssps/{org}/_apis/identities?searchFilter=General&filterValue=[{project}]\{group}` gives the
  group's descriptor, `GET vssps/{org}/_apis/identities?identityIds={id}&queryMembership=Expanded` the author's groups;
  answers are cached for ten minutes. Stakeholders and readers who can open work items never put work in front of an
  agent.
- `opened` / `openedBy`: imported items created at or after `connectedAt`, with `System.CreatedBy` as
  `{ id: identity id (GUID), login: uniqueName }` (Cloud 22: the stable id, never the name).
- `download`: the same query without the state filter, over the requirement category
  (`[System.WorkItemType] IN GROUP 'Microsoft.RequirementCategory'`) when the project has no connection; writes nothing.
- `lookup(n)`: `GET {org}/_apis/wit/workitems/{n}` (must be in the connection's team project); open unless its state
  category is Completed or Removed.
- `delete(link)`: `DELETE {org}/{project}/_apis/wit/workitems/{id}` (to the recycle bin).
- Milestones (GitHub milestones ↔ Azure iterations) are not mapped in this version; `milestones` is left out of the
  result, so project milestones stay local.

### labels

`list`: `GET {org}/{project}/_apis/wit/tags` (tags have no color or description; AIWS keeps its own colors). `export`:
Azure DevOps creates a tag when a work item first carries it and has no API to create one alone, so export creates
nothing and reports the labels that do not exist yet; the next sync adds them with the tasks that carry them.

### comments

- `list(project, since)`: the board's work items changed since `since` (WIQL on `System.ChangedDate`, which a comment
  moves), then `GET {org}/{project}/_apis/wit/workItems/{id}/comments?order=asc` (7.1-preview.4) per item; author =
  `createdBy` (identity id, uniqueName), trusted as above, `own` when the text carries `<!-- aiws-comment -->`.
- `post`: `POST .../workItems/{id}/comments?format=markdown` with the marker appended.
- `react`: `PUT .../workItems/{id}/comments/{commentId}/reactions/{like|confused}` (Azure has no "eyes"). The
  reactions URL needs the work item, so the core contract now passes it: `react(project, commentId, reaction, workItem)`
  (a generic, backward compatible addition; GitHub ignores it).

### pullRequests

- `create`: commit + push the task branch through `remoteGit` (askpass), then
  `GET {org}/{project}/_apis/git/repositories/{repo}/pullrequests?searchCriteria.sourceRefName=refs/heads/{branch}&searchCriteria.targetRefName=refs/heads/{main}&searchCriteria.status=all`;
  adopt the one marked with the task (or the open unmarked one the agent opened), else
  `POST .../pullrequests` with `workItemRefs: [{ id }]` (links the work item; completing the PR can transition it).
  Pull requests from forks (`forkSource`) are never adopted. Descriptions are cut at Azure's 4000 characters.
- `changes`: `GET .../pullRequests/{id}/iterations` (last) → `.../iterations/{n}/changes`: the file list. The REST API
  returns no patches; files carry a note pointing to the pull request.
- `merge`: verified like GitHub: auto merge enabled, write permission (`POST {org}/_apis/security/permissionevaluationbatch`,
  Git namespace `2e9eb7ed-...`, `GenericContribute` on `repoV2/{projectId}/{repoId}`), same repository, target = main
  branch, head unchanged, linked by marker or by the task's work item (`GET .../pullRequests/{id}/workitems`; without a
  stored number the work item's `ArtifactLink` relations name exactly one pull request). Then:
  `status: completed` → merged (`lastMergeCommit`); abandoned or draft → refused; `mergeStatus: conflicts` →
  `PullRequestConflict`. Merge strategy: a merge commit (`noFastForward`) for worktree tasks, else `squash`, limited to
  what the branch's "Limit merge types" policy (`fa4e907d-...`) allows (`rebaseMerge`, `rebase` as the last choices).
  Policies: `GET {org}/{project}/_apis/policy/evaluations?artifactId=vstfs:///CodeReview/CodeReviewId/{projectId}/{id}`;
  when every blocking policy is approved and the merge status is `succeeded`, `PATCH .../pullrequests/{id}`
  `{ status: completed, lastMergeSourceCommit, completionOptions }` completes it; otherwise AIWS sets auto-complete
  (`autoCompleteSetBy` = the AIWS identity), so Azure completes it once reviewers and builds approve — the same contract
  as GitHub auto-merge. `completionOptions`: `mergeStrategy`, `deleteSourceBranch: false` (the core deletes branches
  itself), `transitionWorkItems: true` (completing resolves the linked work item, as `Closes #n` closes a GitHub issue).
- `deleteBranch`: `GET .../refs?filter=heads/{branch}` then `POST .../refs` with `newObjectId` all zeros; never the
  default branch; false when the branch is gone.

### changes: detection without inbound access

`scope(project)` = the organization. `poll` runs one organization-wide WIQL per interval:
`[System.TeamProject] IN (...) AND [System.ChangedDate] >= '<since>'` (`timePrecision=true`, up to 1000 ids), then
reads `System.TeamProject`, `System.AreaPath` and `System.ChangedDate` of those ids in one batch, and reports a change
for each connected repository whose team project and area path contain them. The cursor is `{ since, seen }` with the
two-minute overlap GitHub's poll uses; more than 1000 hits reports every repository of the scope. `429` with
`Retry-After` becomes `CodeHostRateLimited`; Azure's `X-RateLimit-*` headers (sent only when a request was delayed)
become the reported budget.

### webhooks: service hooks

Azure DevOps service hooks (Web Hooks consumer) do not sign deliveries. The subscription is given a secret either as
Basic authentication (any user name, the secret as password) or as an HTTP header `X-AIWS-Webhook-Secret: <secret>`;
`verify` compares it in constant time (SHA-256 of both sides, `timingSafeEqual`) and the core answers every failure
with the same `401`. A secret in the URL is not accepted (URLs end up in logs). Secret: `AIWS_AZURE_DEVOPS_WEBHOOK_SECRET_FILE`
or `..._SECRET` (at least 16 characters). `parse` (only after `verify`): delivery id = the event `id`; events
`workitem.created|updated|deleted|restored|commented` → a change for the connected repository whose team project and
area path hold the item (old and new area path for moves); `git.pullrequest.created|updated|merged` and
`ms.vss-code.git-pullrequest-comment-event` → `pullRequest`; `git.push` → `repository`. The organization comes from
`resourceContainers.account.baseUrl` or the resource URL.

### users: mapping accounts (Cloud 22)

`users.lookup(login)`: `GET vssps/{org}/_apis/identities?searchFilter=General&filterValue={login}` (or
`identityIds={guid}`), → `{ id: identity id (GUID), login: uniqueName (email or UPN), name }`. The identity id is what
work items and comments report for their authors, so links and trigger checks use it; the login is only for people.
Organization: `AIWS_AZURE_DEVOPS_ORGANIZATION`, else every organization of a connected project. `signIn` (people
signing in to AIWS with Azure DevOps) is not offered: Entra ID sign-in is OIDC single sign-on (Cloud 18), and
administrators link accounts by lookup.

### images

Images in work items are Azure DevOps attachments (`https://dev.azure.com/{org}/{projectId}/_apis/wit/attachments/{guid}`);
`images.allows` accepts those on the configured host, `images.headers` gives them the API authorization. Local AIWS
images in task descriptions are not uploaded to Azure DevOps in this version (they stay local links).
