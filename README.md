# BLACK_STAR

BLACK_STAR is a local macOS-first task manager for running multiple Codex workspaces on a single machine.

It is designed for research and CTF-style workflows where each task gets:

- its own workspace
- its own Codex session
- a local transcript and memory flow
- lightweight browser-based task management

This project is currently experimental. It is useful as a local operator tool, but it is not a production-grade supervisor.

## Status

- Platform: macOS-first
- Runtime: local machine only
- Session model: mixed bridge + legacy support
- Maturity: experimental

## Features

- Create and manage multiple Codex-backed tasks
- Launch one Codex workspace per task
- View task transcript, alerts, and session metadata in the browser
- Send direct messages and quick prompts to the active task
- Persist local task configuration and runtime state
- Support task memory files such as `ctf_memory.md`

## Requirements

- macOS
- Node.js
- Python 3
- locally installed `codex` CLI available on `PATH`

## Install

```bash
npm install
```

## Run

```bash
npm start
```

Then open:

```text
http://localhost:3017
```

## Important Runtime Directories

These directories are created or used locally and should not be committed:

- `.black_star/`
- `workspaces/`
- `.backup/`

They are intentionally ignored by `.gitignore`.

## Repository Layout

```text
public/
  app.js
  index.html
  styles.css
server.js
task_terminal_bridge.py
package.json
package-lock.json
README.md
README.zh-CN.md
SECURITY.md
SECURITY.zh-CN.md
```

## What This Project Is Not

- not a hosted SaaS
- not a general-purpose distributed job system
- not a hardened production supervisor
- not a cross-platform desktop app

## Safety Notes

- Do not commit real workspaces, transcripts, or memory files.
- Do not commit `.black_star/` runtime state.
- Do not publish sensitive targets, tokens, or research artifacts in issues or pull requests.

## Security

See:

- [SECURITY.md](./SECURITY.md)
- [SECURITY.zh-CN.md](./SECURITY.zh-CN.md)

## Open Source Prep Notes

Working notes for preparing this repository for publication are kept in:

- [OPEN_SOURCE_WHITEBOARD_EN.md](./OPEN_SOURCE_WHITEBOARD_EN.md)
- [OPEN_SOURCE_WHITEBOARD_ZH.md](./OPEN_SOURCE_WHITEBOARD_ZH.md)

## License

This project is licensed under the [MIT License](./LICENSE).
