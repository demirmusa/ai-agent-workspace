# GitHub

Ships with AIWS and is **off by default**: out of the box AIWS works only locally. It gates the server's GitHub integration (`GitHubBridge`):

- board sync (manual and automatic, see the **GitHub sync interval** setting, off by default),
- issue download and project connection,
- answering agent questions and starting requests from issue comments,
- posting run outcomes and questions to issues.

Turn it on in **Settings → Plugins** to use GitHub. Turning it off stops all GitHub traffic; project connections are
kept and work again when it is turned back on.
