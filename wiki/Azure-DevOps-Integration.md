# Azure DevOps Integration

AIWS can use Azure DevOps as a code host: Azure Repos holds the repository and its pull requests, Azure Boards the work
items that tasks sync with. The built-in plugin `aiws.azure-devops` provides it and is **off by default**; turn it on
under **Settings → Plugins**. Its server code and the full mapping of each capability to the Azure DevOps REST API are
in `src/plugins/azure-devops` (`DESIGN.md`).

## What syncs

| AIWS | Azure DevOps |
|---|---|
| Repository | `organization/project/repository` in Azure Repos |
| Board | The work items of one type (such as User Story, Issue or Product Backlog Item) under one area path of the team project |
| Task status | The work item state, through the type's state categories |
| Labels | Work item tags |
| Requests and answers | Work item comments |
| Delivery | Azure Repos pull requests, linked to the task's work item |

Remotes AIWS recognises: `https://dev.azure.com/<org>/<project>/_git/<repo>` (also with `<org>@` in front),
`https://<org>.visualstudio.com/<project>/_git/<repo>`, `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>`, and URLs
under `AIWS_AZURE_DEVOPS_URL` for Azure DevOps Server.

### Status mapping

Every process (Basic, Agile, Scrum, CMMI and inherited ones) gives each state a category. AIWS writes a task status as
the first state of its category and reads a state back through its category:

| Task status | Category written | Read back from |
|---|---|---|
| Backlog, Ready, Failed | Proposed (New, To Do) | Proposed → Backlog |
| Running, Waiting, Paused | In Progress (Active, Doing, Committed) | In Progress → Running |
| Review, Completing | Resolved (In Progress when the type has none) | Resolved → Review |
| Done | Completed (Closed, Done) | Completed → Done |
| Cancelled | Removed (Completed when the type has none) | Removed → Cancelled |

A state that the task's current status is already written as keeps that status (a Ready task stays Ready on New). To
choose other states, give the connection a `statuses` map, such as `{"review": "Ready for QA"}`. AIWS writes the state
(`System.State`), never a board column: columns are views over states.

### Intake and trust

The board's open work items (Completed and Removed ones are not imported; **Download work items** imports them too)
become tasks when their creator may direct agents: a member, directly or through groups, of one of the connection's
trusted groups of the team project. By default these are **Contributors** and **Project Administrators**; stakeholders
and readers who can open work items never put work in front of an agent. Change them with the connection's
`trustedGroups`. The same rule applies to comments. Work items opened after the connection start by the trigger word
or the project's **start new work items automatically** option, as with GitHub. AIWS links a work item to its task with
a Hyperlink relation (`https://aiws.invalid/tasks/<task id>`), which survives edits in the Azure DevOps editor.

## Repositories

**Clone from URL** and bulk onboarding list the Git repositories of the organization (`AIWS_AZURE_DEVOPS_ORGANIZATION`
and the organizations of connected projects); disabled repositories are left out. Opt-in discovery reads `.aiws.yml` on
the default branch through the Git Items API. Azure Repos reports no last push in its repository list, so discovery
reads the file at every pass.

## Connect a project

Open **Project settings → Git → Azure DevOps** (or the new project dialog), press **Detect Git repository**, choose
the area path and work item type, and save. The API equivalent:

```json
PATCH /api/projects/<id>
{ "connection": { "host": "azure-devops", "repository": "acme/Shop/app", "areaPath": "Shop\\Web", "workItemType": "User Story" } }
```

`POST /api/projects/<id>/connect` without options fills in the team project's root area and its requirement type.

## Authentication

Configure one of these for the service (first one set wins):

1. **Personal access token**: `AIWS_AZURE_DEVOPS_TOKEN_FILE` (or `AIWS_AZURE_DEVOPS_TOKEN`). Scopes: Code (read &
   write), Work Items (read & write), Identity (read), Project and Team (read).
2. **Microsoft Entra ID service principal**: `AIWS_AZURE_DEVOPS_TENANT_ID`, `AIWS_AZURE_DEVOPS_CLIENT_ID` and
   `AIWS_AZURE_DEVOPS_CLIENT_SECRET_FILE` (or `..._CLIENT_SECRET`). Add the service principal to the organization and
   give it Basic access and Contributor rights in the team project.
3. **Workload identity** (Kubernetes): `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, as the AKS
   workload identity webhook injects them. The file is read again for every token.
4. On a desktop with none of them, the Azure CLI login (`az login`).

Entra tokens live in memory only and are renewed before they expire. Inline secrets are removed from the environment
once read, so agents and terminals do not inherit them; every secret value is kept out of the journal, conversations
and posted comments. `AIWS_AZURE_DEVOPS_ORGANIZATION` names the organization for the access check and account lookups
before a project is connected.

### Git credentials

With a token, service principal or workload identity, the service's own Git commands (fetch, push, clone) get it
through AIWS's askpass helper, one command at a time, never in Git's config or the remote URL. A remote that names a
user (`https://acme@dev.azure.com/...`, the URL the Azure DevOps page offers) keeps Git's own credential helper: change
it to `https://dev.azure.com/...` to use the service's credentials. A desktop's Azure CLI login is never given to Git;
Git Credential Manager keeps working there.

## Pull requests

AIWS pushes the task branch and opens a pull request linked to the task's work item (or adopts the one the agent
opened on the branch; pull requests from forks are never adopted). Automatic merge completes it when every blocking
branch policy approved it, with a squash merge, or a merge commit for worktree tasks, as far as the branch's **Limit
merge types** policy allows. While reviewers or builds are still pending, AIWS sets **auto-complete** instead, so Azure
DevOps completes the pull request once the policies pass. Completing it resolves the linked work item. The changes view
lists the pull request's files; Azure DevOps serves no patches through its API, so open the pull request to read them.

## Change detection

Automatic sync polls each organization once per interval: one WIQL query finds the work items changed since the last
poll in the connected team projects, and only projects whose board holds them synchronize. Throttling (`429` with
`Retry-After`) pauses the organization's polls until then.

### Service hooks

Azure DevOps can call AIWS instead. Set `AIWS_AZURE_DEVOPS_WEBHOOK_SECRET_FILE` (or `..._SECRET`, at least 16
characters), set **Settings → Git → Change detection** to webhooks, and create service hook subscriptions (**Project
settings → Service hooks → Web Hooks**) for *Work item created, updated, deleted, restored, commented on*, *Pull request
created, updated, merge attempted*, *Pull request commented on* and *Code pushed*, with the URL
`<AIWS_CONTROL_PUBLIC_URL>/api/code-hosts/azure-devops/webhook`. Service hooks are not signed, so give the
subscription the secret as the **Basic authentication password** (any user name) or as the HTTP header
`X-AIWS-Webhook-Secret: <secret>`. AIWS compares it in constant time and answers every failure with the same `401`.
Do not put the secret in the URL.

## Linked accounts

A system administrator can link a person's Azure DevOps account to their AIWS user by sign-in name or email; AIWS
keeps the account's identity id, which work items and comments report for their authors. People cannot sign in to AIWS
with Azure DevOps itself; use OIDC single sign-on with Microsoft Entra ID ([Security](Security)).

## Not covered yet

- Iterations are not mapped to project milestones; milestones stay local.
- Local images in task descriptions are not uploaded to Azure DevOps.
- Work item types whose text field is not `System.Description` (such as Bug's Repro Steps) sync without their text.
