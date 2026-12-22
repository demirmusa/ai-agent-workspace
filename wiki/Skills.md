## Skill packages

A skill is a `SKILL.md` plus optional resource files such as `references/`, `scripts/` and `assets/`. The library starts empty; no hidden or automatic skills are added.

Create a skill with `aiws control skills create` or import a folder. The optional **Skills** screen also supports these actions when `aiws.library` is set to `on` in browser storage.

- Write the `SKILL.md` text or upload the file.
- Add supporting files or a folder from your computer.
- **Import from server** imports a folder that exists on the machine running the control service, with its resources.

```powershell
# The file is read on this computer and sent to the API.
aiws control skills create "Code review" --file D:\Skills\review\SKILL.md

# The folder must exist on the backend machine.
aiws control skills import D:\Skills\review
aiws control skills list
aiws control tasks update task_ID --skills skill_EXTRA
```

### How skills reach a run

Attach skills directly to a task. Each run gets its own copy of the selected skills and their files. Later edits apply to future runs. Use `--skills ""` to clear the selection. Remove task references before deleting a skill.

### Limits and safety

| Limit | Value |
|---|---|
| Resource files per skill | 64 |
| Size per file and per `SKILL.md` | 256 KiB |
| Size per package | 1 MiB |

- Paths outside the package, absolute resource paths and symlinks are rejected.
- Scripts are not executed on import. The agent may run them during a run.
- Only load skills you trust, and do not put tokens or secrets in them: their content reaches the prompt, the stored snapshot and the operator API.

## Managing AIWS from your own agent

AIWS ships an agent skill, `aiws-project-manager`, that teaches Codex and Claude Code to manage projects, tasks, skills and runs through the `aiws` CLI.

```powershell
aiws agent-skills install
aiws agent-skills status
```

- It installs into `~/.agents/skills/` for Codex and `~/.claude/skills/` for Claude Code. User scope is the default, so it works from any repository.
- Call it with `$aiws-project-manager` in Codex or `/aiws-project-manager` in Claude Code.
- `--provider codex|claude` limits the install to one provider. `aiws -C <repo-path> agent-skills install --scope project` installs into one repository.
- `--dry-run` shows the targets without writing. Modified files are kept unless you pass `--force`.

The control center must be running. The CLI uses `AIWS_CONTROL_URL` (and `AIWS_CONTROL_TOKEN` if needed), and otherwise finds the local service on its own. This local skill is separate from the catalog skills managed with `aiws control skills`.

## Related pages

- [Core Concepts](Core-Concepts)
- [AI Providers](AI-Providers)
- [Planning with AI](Planning-with-AI)
- [Agent Console and Sessions](Agent-Console-and-Sessions)
- [Plugins and Themes](Plugins-and-Themes)
- [CLI Reference](CLI-Reference)
