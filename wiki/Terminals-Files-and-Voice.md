AI Agent Workspace keeps the tools you need around an agent in the same window: project terminals, a file tree with an editor, and dictation into any text field.

## Project terminals

Open a project and choose the **Terminal** tab, then **Open terminal**. A normal shell starts in the project folder: PowerShell on Windows, your login shell elsewhere.

![Project terminals side by side](https://raw.githubusercontent.com/demirmusa/ai-agent-workspace/main/media/screenshots/terminals.jpg)

Right-click a Codex, Claude Code, Antigravity or Copilot icon beside **+** to see recent conversations for this project folder. Select one to resume it directly in a terminal. AIWS focuses an already open conversation and leaves the task board unchanged. Right-click the shell icon to switch between retained shell panes. With an icon focused, **Shift+F10** opens the same menu.

The **+** menu opens other kinds of terminals:

| Kind | What it runs |
|---|---|
| Shell | PowerShell on Windows, `$SHELL` (or `/bin/sh -l`) elsewhere |
| Agent CLI | A provider CLI found on `PATH`, such as Claude Code or Codex, with your saved provider arguments |
| Agent CLI with account | Claude Code under one of your saved accounts. See [AI Providers](AI-Providers) |
| Run script | A shell that runs one of the project's run scripts |

Things to know:

- **Panes.** Terminals sit side by side. Resize them, swap them by dragging, or add more. A project can have up to 8 terminals.
- **Minimize a terminal.** The **–** button in a pane's header minimizes the terminal: its pane leaves the layout and a small chip with its icon, name and status stays in a tray under the terminals. The terminal keeps running and receiving output; click its chip (or focus it and press **Enter**) to restore it in the place it had. Minimized terminals are skipped by **Ctrl+PageUp/PageDown**. When every terminal of the Terminal tab is minimized, the tab says so above the tray. A docked terminal minimizes into a tray on its side, and a side whose terminals are all minimized shrinks to that tray.
- **Full view.** Double-click a terminal's header (its title included), press the square button in the header, or press **Ctrl+Shift+Enter** to show only that terminal over the whole content area, docked sides included. The other terminals keep running behind it. Double-click the header again, press the button again, press **Ctrl+Shift+Enter** again, or press **Esc** while the header has the focus to go back to the layout. **Ctrl+PageUp/PageDown** in full view shows the next terminal instead. Full view ends when you open another tab, project or screen, or open a new terminal; it is not saved.
- **Pane menu and renaming.** Right-click a pane's header, or press **Shift+F10** or the menu key on its title, for the pane menu: **Rename**, **Minimize** (**Restore** on a chip), **Full view**, and the dock sides below. Renaming is also on **F2** on the title, and on a single click on the focused terminal's title: the name field opens half a second later, unless a second click makes it a double-click, which shows the terminal in full view instead.
- **Dock a terminal to the window.** Drag a pane by its header: guides appear on the left, right and bottom of the window, and dropping on one docks the terminal on that side, VS Code style. The pane's layout button opens the pane menu, which does the same: **Dock left**, **Dock right**, **Dock bottom** or **Back to the Terminal tab** (the middle guide while dragging). A docked terminal stays on screen around everything the project shows in the middle: the board, the editor, sessions or settings keep working beside it. Each side holds up to 4 terminals, split along its length; drag a side's inner edge (or focus it and use the arrow keys) to resize it. Terminal shortcuts such as **Ctrl+PageUp/PageDown** also work inside a docked terminal. The dock belongs to the open project and is hidden under **All projects**.
- **Layout is remembered.** The split of the Terminal tab, which terminals are docked where, the size of each side and which terminals are minimized are saved per project in this browser and come back after a reload. A minimized terminal keeps its place in the saved layout: dividers moved while it is minimized last until it comes back. A terminal that no longer exists leaves the layout; closing the last terminal of a side closes that side.
- **They stay open.** Terminals live on the server. Switching tabs or reloading the page does not close them. After the control center restarts, each terminal comes back with its output; shells open a fresh prompt and agent terminals resume the same provider session. The same happens when the process that runs the terminals stops unexpectedly (see [How it is built](#how-it-is-built)).
- **Agent terminal to task.** A session started in an agent terminal can be converted into a board task later, and the task continues the same session.
- **Closing.** **Close terminal** ends that process; **Close all terminals** ends all of them. Quitting the control center ends every terminal.
- **All projects.** **All projects → Terminal** gathers terminals and task sessions of every project in one workspace. Drag a project from the sidebar onto this tab to bring in its open terminals with their split layout. You can rearrange them independently. Dropping the project again adds only missing panes. You can also pick a project terminal or a running session from the **+** menu, or open a new terminal. The eye button on a project terminal's pane hides it from All projects only; the terminal keeps running and stays open in its project, and the **+** menu shows it again. Minimize and full view work there too, remembered separately from the project's own Terminal tab.

Project terminals are not agent runs: they are not scheduled, do not use an execution slot and do not receive run credentials.

### Run scripts

The **Run** button in the project header starts a script you have defined, for example your dev server, in a terminal pane. Define scripts under **Project settings → Run scripts**.

| Field | Notes |
|---|---|
| Name | For example `Dev server` |
| Target | A script file inside the repository (`.ps1`, `.sh`, `.bash`, `.bat`, `.cmd`), an npm script from a `package.json`, or a command line |
| Arguments | Fixed arguments, or ask every time. Parameters of a `.ps1` `param(...)` block are detected |

AIWS suggests script candidates it finds in the repository. A project can have up to 50 run scripts. The last five argument sets per script are remembered, stored encrypted. On Windows, `.sh` scripts need Git Bash.

### Attaching from the CLI

A task run in terminal mode can also be reached from your own terminal:

```powershell
aiws control runs attach run_ID
# Ctrl+] detaches; the agent keeps running.
aiws control runs input run_ID 'New instruction' --enter
aiws control runs resize run_ID 120 40
```

### How it is built

node-pty creates the operating system pseudo-terminal and xterm.js renders it. Every terminal of the control center (project terminals, task runs in terminal mode, sign-ins and run scripts) runs in one shared **PTY host**: a separate system Node process, so `node` must be on `PATH` (or set `AIWS_NODE_BINARY`). On Linux a source install needs Python 3, make and a C++ compiler to build node-pty. The host starts with the first terminal and exits when the last one ends or the control center quits. The control center talks to it over one IPC channel for all terminals; the host sends each terminal's output at once after a quiet moment and otherwise in batches every 10 ms. Only a partial batch waiting for that interval needs a timer. A terminal that writes faster than the control center takes its output (a large `cat`) has at most one batch on the way at a time and is held back meanwhile, so it cannot delay another terminal's echo. A Docker worker keeps its own path: its terminal runs `docker run` in the host, and the container is removed when the run stops.

- **Nothing outlives the control center.** On Windows the PTY host first puts itself into a job object that ends every process of every terminal when the host ends, also when the control center is killed (`taskkill /F`, a crash) and the host loses its connection. Setting up the job goes through PowerShell, so the first terminal of a new host shows its first output about half a second later; terminals opened while the host runs do not wait. On macOS and Linux the host ends the process group of each terminal when that connection closes. A single watchdog process covers the rest: stream runs, Docker workers, and on Windows the PTY host's terminals if Windows refuses the job object (the error log then says so). When the control center quits normally it closes each terminal as before and then lets the job go, so a program that left a terminal's process tree, such as a browser a sign-in opened, keeps running.
- **If the host stops.** When the PTY host dies unexpectedly, the control center makes sure nothing of its terminals is left, writes the cause to the error log, and opens them again in a new host the way it does after a restart: each terminal shows a line saying what happened, shells open a fresh prompt and agent terminals resume their provider session. A task run in terminal mode is interrupted and resumes its session with a note to the agent. A host that stops more than three times in a minute is not trusted again: its terminals are shown as failed, with a note to restart them.

Programs ask the terminal questions in their output: the device attributes (`ESC[c`), the cursor position (`ESC[6n`), whether a mode is on (`ESC[?2004$p`), the colors (`ESC]11;?`). Agent CLIs and the Windows console host ask some of them when they start. The console's xterm answers, and the program reads the answer from its input; an answer that arrives when the program no longer waits for one is read as typed text and shows up as `[?1;2c[?2004;1$y]11;rgb:1616/1515/1818\` in the shell or the agent's prompt. So a console answers only output it draws within 1.5 seconds of its arrival: not a replay, not output it held while it was hidden (another tab of the app) and draws when shown again, and not output that a page in the background (another browser tab, a minimized window) gets to late because the browser slows the page down. A page in the background that keeps up still answers, since it may be the only console of the terminal. When several windows show the same terminal, each one answers; the control center passes the first answer for a piece of output to the PTY and drops the others. `aiws control runs attach` forwards whatever your own terminal sends, its answers included.

Terminals on screen are drawn with xterm.js's WebGL renderer, which costs far less than its DOM renderer while agent CLIs repaint spinners, status lines and diffs. A browser page can hold only about 16 WebGL contexts, so at most 12 visible terminals use the GPU at a time; the others, and every hidden terminal, are drawn with the DOM renderer, and a context freed by a hidden or closed terminal goes to the next visible one. A terminal whose WebGL renderer cannot start (no WebGL2) or loses its context switches to the DOM renderer for good and keeps working. **Settings → General → Appearance → Render terminals with the GPU** turns this off for every window, for example when terminal text looks wrong on a particular graphics driver.

## Files panel

The files button on the right of the header toggles the **Files** panel. It shows the project folder as a tree, folders first. `.git` is hidden, files ignored by Git are dimmed, and changed files carry Git status badges. Drag the panel's left edge to resize it. The tree follows the file system: files and folders that are created, deleted or renamed, by you or an agent, appear in the open folders without pressing **Refresh**.

| You want to | Do this |
|---|---|
| Reference a file in a task | Drag the file or folder into the task window. Its project-relative path is inserted where you drop it. |
| Attach files to an existing task | Drop them on the task's card. Attached paths show as chips on the card; up to 50 per task. The agent gets the list as context, the contents are not copied. |
| Mention a file while typing | In a task description, type `@` after a space. Search matches file and folder names in all subfolders. Use the arrow keys and Enter to insert the path, Tab to step into a folder, Esc to close. |
| Find a file by name | Type part of its name in the search field at the top of the panel. The tree shows the matching files and folders of all subfolders as you type, each with the folder that holds it. Arrow down or Enter moves to the results; Esc clears the search. |
| Open a file outside AIWS | Right-click → **Open with default program** |
| Find a folder on disk | Right-click → **Reveal in File Explorer** (**Reveal in Finder** on macOS) |
| Copy a path | Right-click → **Copy path** or **Copy relative path** |
| Create a file | The **New file** button in the panel header, or right-click → **New file…**. A name box opens right in the tree, VS Code style: the header button puts it in the selected item's folder, and the context menu of a folder puts it inside that folder (expanding it if collapsed). Type the name with its extension and press **Enter** to create it, or **Escape** to cancel; clicking away creates a typed name. The file is created empty, selected in the tree and opened in the editor; an existing file is never replaced, and a refused name shows the reason under the box. |

The panel stays usable while the **New task** window is open.

### File editor

Clicking a file opens it in the built-in editor (Monaco, the editor behind VS Code). Files open as tabs. Each tab carries the icon of its file type, as in the Files panel; its tooltip is the file's path. Tabs that do not fit continue on further lines, and the line of the shown file moves to the bottom, next to the text. While the Files panel is open, the shown file is also selected there. An edited tab shows an unsaved marker; **Save** writes the change to disk and confirms with "File saved". Closing a tab with edits asks before discarding them.

Markdown files open as text and can be shown rendered: tables, task lists, code blocks and front matter are drawn, links to other project files open them in the editor, and pictures and videos are shown, including the videos GitHub embeds by their address. Only `https` pictures and videos load from other sites, and only while a file is shown rendered; the site then sees your IP address, as with any page. The switch at the right of the tab bar shows the text (**Edit**), the text with a live preview beside it (**Side by side**) or the rendered page (**Preview**); **Ctrl+Shift+V** switches between the page and the text. Side by side, the preview follows your edits and your scrolling, and the divider between the two can be dragged.

To see two files side by side, drag a tab by its title onto the right, left, top or bottom half of the editor: the editor splits and the file moves into a new editor group there, VS Code style. Dropping a tab on another group's tab strip or middle moves it into that group. Each group has its own tabs and **Save** button; a file can be open in several groups and shares its text and unsaved changes between them. From the keyboard, a tab's context menu (**Shift+F10**) has **Split right** and **Split down**, which open the file in a new group and keep it in the current one, and **Ctrl+\** splits the shown file to the right. Drag the divider between groups, or focus it and use the arrow keys, to resize them. Closing the last tab of a group closes the group. Files clicked in the Files panel open in the group you last used. The groups, their files and sizes are saved per project in this browser: after a reload the Editor tab comes back with them, reading each file from disk again (a file deleted meanwhile is left out, and unsaved changes are not kept).

Pictures (PNG, JPEG, GIF, WebP, BMP, ICO and AVIF, up to 16 MiB) open as a preview in the same tab instead of the editor. SVG files are text, so they open in the editor.

Videos (MP4, WebM, MOV, OGV, MKV, AVI) and sounds (MP3, WAV, OGG, Opus, M4A, AAC, FLAC) open in a player in the same tab, whatever their size: the service sends them in parts, so they start at once and can be skipped through. Whether a file plays depends on the codecs in it; MP4 with H.264 and WebM do, AVI usually does not. A file that cannot be played offers **Open with default program**.

![Built-in file editor](https://raw.githubusercontent.com/demirmusa/ai-agent-workspace/main/media/screenshots/file-editor.jpg)

The editor is meant for small fixes next to the agent's work. For a task, the **Changes** view shows the files that task changed, also after its branch was merged and deleted.

## Images in tasks and terminals

- In a task description, paste with **Ctrl+V**, drag and drop, or use the image button: PNG, JPEG, GIF and WebP up to 10 MiB each. The description stays Markdown.
- When a run starts, images from the description and from the linked GitHub issue are placed in the run's `input/images` folder (up to 20) and the agent prompt lists their paths.
- Pasting an image into a native CLI terminal uploads it and types its path into the input. You still press Enter yourself.

## Voice dictation

Focus any text field and a microphone button appears near the caret. Click it or press **Ctrl + Shift + M** (**Cmd + Shift + M** on macOS) and speak. The text is written where the caret is.

| Key | Effect |
|---|---|
| Ctrl/Cmd + Shift + M | Start or stop listening |
| Esc | Stop listening. Text heard so far is already written |
| Enter | Stop listening and do its normal job: send the message, run the command |
| Shift + Enter | New line; keeps listening |

AIWS has no speech engine of its own. Audio is relayed through the control server to the speech service of an AI provider you are already signed in to. Supported providers are **Claude Code** (default) and **Codex**. Choose one under **Settings → Voice → Dictation provider**.

Dictation works in inputs, text areas, the Markdown editor and terminals. The provider's sign-in stays on the server and is never sent to the browser. The browser asks for microphone permission the first time.

## Related pages

- [Agent Console and Sessions](Agent-Console-and-Sessions)
- [Board and Tasks](Board-and-Tasks)
- [AI Providers](AI-Providers)
- [Git, Worktrees and Merging](Git-Worktrees-and-Merging)
- [Configuration](Configuration)
