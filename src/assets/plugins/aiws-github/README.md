# GitHub

Ships with AIWS and is **off by default**: out of the box AIWS works only locally.

The plugin covers GitHub *sync*, the traffic in which GitHub reaches into this computer:

- connecting a project to a GitHub Projects board, board and issue sync (manual and automatic),
- issue download,
- reading issue comments to answer agent questions or start requests,
- posting run outcomes and questions to issues.

While it is off these stop and the interface hides their controls; saved project connections are kept and work again
when it is turned back on. Git work does not depend on it: branches, commits, pushes, and opening and merging pull
requests keep working with the plugin off.

Its server code is compiled with AIWS in `src/plugins/github` and implements the code host extension point
(`src/control-server/code-hosts.ts`, see the Plugins and Themes wiki page); the AIWS core reaches GitHub only through it.
Its browser module, `client.js` (styles in `client.css`), registers the GitHub interface with `aiws.codeHosts.register`:
the connection form (repository detection, GitHub Projects boards, a new repository, access check, label transfer and the
manual fields), the GitHub Project row of the connection status card and the GitHub texts of the sync settings.
When the service starts it moves the `github` fields older AIWS versions stored on projects, tasks and milestones to
the provider-neutral `connection`, `workItem` and `remote` fields.

GitHub access comes from a personal token or `gh auth`, or from a GitHub App (`AIWS_GITHUB_APP_*`, `app.ts`): then AIWS
acts as the app's bot with short-lived installation tokens for the accounts the app is installed on. Setup and
permissions: the GitHub Integration wiki page, "GitHub App".

With a webhook secret (`AIWS_GITHUB_WEBHOOK_SECRET_FILE` or `AIWS_GITHUB_WEBHOOK_SECRET`, `webhooks.ts`) the plugin
verifies GitHub's webhook deliveries (`X-Hub-Signature-256`) and reports the issues, comments, pull requests, board
cards and installations they name as changes, so automatic sync reacts within seconds. Setup: the GitHub Integration
wiki page, "Webhooks".
