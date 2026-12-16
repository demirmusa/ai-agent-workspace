# Azure DevOps

Ships with AIWS and is **off by default**.

The plugin makes Azure DevOps a code host: Azure Repos repositories and pull requests, Azure Boards work items (one
work item type under one area path of a team project) with their states, tags and comments, organization-wide change
polling and service hooks. While it is off its sync work stops and the interface hides its controls; Git work and pull
requests keep working.

Its server code is compiled with AIWS in `src/plugins/azure-devops`, which also holds `DESIGN.md`, the mapping of each
capability to the Azure DevOps REST API. Its browser module, `client.js`, registers the Azure DevOps connection form
(repository detection, area path, work item type, state mapping, trusted groups, tag import), the board row of the
connection status card and the Azure DevOps texts with `aiws.codeHosts.register`.

Access comes from a personal access token, a Microsoft Entra ID service principal or workload identity, or on a desktop
the Azure CLI login. Setup: the Azure DevOps Integration wiki page.
