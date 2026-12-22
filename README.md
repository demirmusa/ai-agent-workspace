<div align="center">

<img src="src/control-ui/icons/aiws-256.png" alt="AI Agent Workspace logo" width="96" height="96">

# AI Agent Workspace

**All your coding agents in one place.**

Run Claude Code, Codex and other coding agents from a local-first Kanban board.<br>
Plan tasks, follow agents in real time and review changes in the desktop app or your browser.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 22.13+](https://img.shields.io/badge/node-%E2%89%A5%2022.13-339933?logo=node.js&logoColor=white)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

[Quick start](#quick-start) · [Features](#features) · [Documentation](https://github.com/demirmusa/ai-agent-workspace/wiki) · [Plugins](https://github.com/demirmusa/ai-agent-workspace/wiki/Plugins-and-Themes)

</div>

https://github.com/user-attachments/assets/0192f416-2aa2-451e-bb12-352fbd436df7

## What is it?

In AI Agent Workspace (AIWS), each card is a task for a coding agent. Move a card to **Ready** and an agent
picks it up on your machine as soon as a slot is free and its dependencies are done. Open the card to follow
the agent's work, answer questions and review the diff.

- **Local first.** Projects, tasks and history are stored on your device. No account and no cloud service are required.
- **Uses your existing agent CLIs.** Claude Code, Codex, OpenCode, Antigravity and GitHub Copilot run with the logins
  and subscriptions you already have.
- **Optional integrations.** Sync tasks with GitHub Projects or Azure Boards, or keep the board entirely local.

![The board: tasks flow from Backlog to Done while agents work in parallel](media/screenshots/board.png)

## Quick start

Install [Node.js 22.13 or newer](https://nodejs.org/), [Git](https://git-scm.com/) and the
[Rust toolchain](https://rustup.rs). The build compiles the native `aiws` binary from source.
Install and sign in to at least one agent CLI, such as [Claude Code](https://code.claude.com/docs)
or [Codex](https://developers.openai.com/codex/cli).
On Linux, also install Python 3, `make` and a C++ compiler. See the
[installation guide](https://github.com/demirmusa/ai-agent-workspace/wiki/Installation#rust-toolchain) for Windows toolchain options.

### Windows

```powershell
git clone https://github.com/demirmusa/ai-agent-workspace.git
cd ai-agent-workspace
.\run.ps1
```

That is the whole installation. `run.ps1` installs the dependencies, links the `aiws` command, builds the project
and opens the desktop app. Run it again any time you pull a new version.

> If PowerShell blocks the script, run `powershell -ExecutionPolicy Bypass -File .\run.ps1` instead.

### macOS and Linux

```bash
git clone https://github.com/demirmusa/ai-agent-workspace.git
cd ai-agent-workspace/src
npm install
npm link          # makes the aiws command available to agents
npm run desktop   # downloads Electron on first run, builds, opens the app
```

### Your first task

1. Click **+** next to your workspace name, choose a project folder and save the project.
2. Click **New task**, describe what you want, and create it. Or click **Prepare with AI**, explain the goal in
   your own words, and let it split the work into tasks.
3. Move the card to **Ready**. Open it to follow the run and answer any questions.
4. When the card reaches **Review**, check the changes. Ask for revisions in **Chat** or move the card to **Done**.
   With **Automatic merge** enabled, successful tasks skip manual review.

Prefer the browser over the desktop app? Run `npm run build` and `npm run control` in `src`, then open
<http://127.0.0.1:4317>. More options are in the [installation guide](https://github.com/demirmusa/ai-agent-workspace/wiki/Installation).

## Features

<table>
<tr>
<td width="50%" valign="top">

**Just say what you need**

Describe your goal. *Prepare with AI* drafts tasks and their dependencies for you to review before adding them to the board.

<img src="media/screenshots/prepare-with-ai.jpg" alt="Prepare with AI drafting tasks">
</td>
<td width="50%" valign="top">

**Run agents in parallel**

Enable **Run tasks in separate Git worktrees** in **Project settings** so each task gets its own working directory.
Set **Concurrent agents** in **Settings** to choose how many can run at once.

<img src="media/screenshots/parallel-agents.jpg" alt="Agents running in parallel">
</td>
</tr>
<tr>
<td valign="top">

**Watch any agent work**

Open a card to read the chat, follow tool calls and diffs, or drop into the real CLI in Agent Console.

<img src="media/screenshots/agent-console.jpg" alt="Agent chat and console">
</td>
<td valign="top">

**Agents that spawn agents**

Subagents and their own helpers appear as a live tree. Open any of them to see exactly what it did.

<img src="media/screenshots/subagents.jpg" alt="Subagent hierarchy">
</td>
</tr>
<tr>
<td valign="top">

**Terminals beside your work**

Agent CLIs, shells and your dev server side by side. Resize, swap, add more; sessions survive a page reload.

<img src="media/screenshots/terminals.jpg" alt="Terminals side by side">
</td>
<td valign="top">

**Files, editor and Git built in**

Edit files side by side, preview Markdown and images, and inspect branches and worktrees in the Git panel.

<img src="media/screenshots/file-editor.jpg" alt="Built-in file editor">
</td>
</tr>
<tr>
<td valign="top">

**Add work from GitHub, from anywhere**

Open an issue on your GitHub Project and set it to Ready. An agent on your machine takes it and replies on the issue.

<img src="media/screenshots/github-answer.jpg" alt="The agent answers on the GitHub issue">
</td>
<td valign="top">

**Every run, token and dollar**

A dashboard across all projects and agents: runs, success rate, token usage, cost and who is doing what right now.

<img src="media/screenshots/dashboard.png" alt="Dashboard">
</td>
</tr>
</table>

And more:

- **Reusable agents, skills and workflows.** Define agents with instructions, context and skill packages, start from
  163 community templates, and chain agents into multi-stage workflows.
- **Scheduled and recurring tasks.** Run work once at a set time, every day, on chosen weekdays, monthly or by cron.
- **Questions and approvals.** Agents ask you through one channel; you get a notification and answer in the task.
- **Session history.** Browse, resume or convert your existing Claude Code and Codex sessions, and move a
  conversation from one provider to another.
- **Usage at a glance.** Remaining short-term and weekly quota for your providers in the status bar.
- **Plugins and themes.** Add pages, menu items, task fields, server routes and color themes.
- **Voice dictation, light and dark themes, English and Turkish UI.**
- **A full CLI.** Everything in the app is available through `aiws control`, so agents can manage projects too.

## Supported agents

| Provider | CLI | Notes |
| --- | --- | --- |
| Claude Code | `claude` | Multiple accounts supported |
| Codex | `codex` | |
| OpenCode | `opencode` | |
| Antigravity | `agy` | |
| GitHub Copilot | `copilot` | |
| Custom command | any executable | Run your own script as a task |

AIWS starts the CLI that is installed on your machine, under your account. It does not include or resell model access.

## How it works

```text
 Desktop app or browser            aiws control CLI
            \                         /
             v                       v
        Control server  (127.0.0.1, your machine)
          |           |                 |
   SQLite data    agent CLIs        Optional integrations
  (~/.aiws)     in project folders  GitHub, Azure DevOps
```

The desktop app starts a local server that stores your data and runs your agent CLIs. In a Git repository,
AIWS creates a branch for each task. Without worktrees, tasks share the project's checkout and run one at a time.
With separate worktrees enabled, agents can work on the same repository in parallel.

AIWS can open a pull request or merge the task branch locally. After a successful merge, it cleans up the
task branch and worktree.

## Documentation

The full guide lives in the **[wiki](https://github.com/demirmusa/ai-agent-workspace/wiki)**:

| Start here | Use it | Go deeper |
| --- | --- | --- |
| [Installation](https://github.com/demirmusa/ai-agent-workspace/wiki/Installation) | [Board and tasks](https://github.com/demirmusa/ai-agent-workspace/wiki/Board-and-Tasks) | [CLI reference](https://github.com/demirmusa/ai-agent-workspace/wiki/CLI-Reference) |
| [Quick start](https://github.com/demirmusa/ai-agent-workspace/wiki/Quick-Start) | [Planning with AI](https://github.com/demirmusa/ai-agent-workspace/wiki/Planning-with-AI) | [HTTP API](https://github.com/demirmusa/ai-agent-workspace/wiki/HTTP-API) |
| [Core concepts](https://github.com/demirmusa/ai-agent-workspace/wiki/Core-Concepts) | [Agents, skills and workflows](https://github.com/demirmusa/ai-agent-workspace/wiki/Agents-Skills-and-Workflows) | [Configuration](https://github.com/demirmusa/ai-agent-workspace/wiki/Configuration) |
| [AI providers](https://github.com/demirmusa/ai-agent-workspace/wiki/AI-Providers) | [Agent Console and sessions](https://github.com/demirmusa/ai-agent-workspace/wiki/Agent-Console-and-Sessions) | [Docker deployment](https://github.com/demirmusa/ai-agent-workspace/wiki/Docker-Deployment) |
| [FAQ](https://github.com/demirmusa/ai-agent-workspace/wiki/FAQ) | [Git, worktrees and merging](https://github.com/demirmusa/ai-agent-workspace/wiki/Git-Worktrees-and-Merging) | [Plugins and themes](https://github.com/demirmusa/ai-agent-workspace/wiki/Plugins-and-Themes) |
| [Troubleshooting](https://github.com/demirmusa/ai-agent-workspace/wiki/Troubleshooting) | [GitHub integration](https://github.com/demirmusa/ai-agent-workspace/wiki/GitHub-Integration) | [Security](https://github.com/demirmusa/ai-agent-workspace/wiki/Security) |
| [Terminals, files and voice](https://github.com/demirmusa/ai-agent-workspace/wiki/Terminals-Files-and-Voice) | [Azure DevOps integration](https://github.com/demirmusa/ai-agent-workspace/wiki/Azure-DevOps-Integration) | [Kubernetes deployment](https://github.com/demirmusa/ai-agent-workspace/wiki/Kubernetes-Deployment) |

## Security

Agents run on your machine with your account's permissions, and the control server can read files and run commands
in your projects. It listens on `127.0.0.1` by default; exposing it to a network requires an access token. Only run
tasks and install plugins you trust. Details: [Security](https://github.com/demirmusa/ai-agent-workspace/wiki/Security).

## Contributing

The application lives in `src/`. Start with the
[development guide](https://github.com/demirmusa/ai-agent-workspace/wiki/Development); the repository rules for both
people and agents are in [AGENTS.md](AGENTS.md).

```bash
cd src
npm install
npm run typecheck
npm test
```

## License

[MIT](LICENSE). Agent templates are from
[VoltAgent/awesome-claude-code-subagents](https://github.com/VoltAgent/awesome-claude-code-subagents) (MIT).
Provider names and logos belong to their owners; this project is not affiliated with them.

> [!NOTE]
> **I haven't released v1 yet.** I use AI Agent Workspace on my own projects and keep improving it as I go.
