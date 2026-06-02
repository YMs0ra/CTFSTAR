# Open Source Whiteboard

## Positioning

This project is better described as:

- a local `Codex` task manager
- macOS-first
- a single-machine multi-workspace workflow tool with session memory

It should not be presented as:

- a general cross-platform orchestrator
- a production-grade supervisor

## Core Parts Safe To Publish

- `server.js`
- `task_terminal_bridge.py`
- `public/`
- `package.json`
- `package-lock.json`
- `.gitignore`

## Files You Should Not Push To GitHub

- `.black_star/`
  runtime state, task indexes, session metadata
- `workspaces/`
  real research workspaces, memories, scripts, outputs
- `workspaces.zip`
- `.backup/`
- `node_modules/`
- `__pycache__/`
- `.DS_Store`

Recommended private relocation target:

- `~/Archives/black-star-private/`

## Real Blocking Issues Before Open Sourcing

### 1. Session management is still not clean

- `bridge` and `legacy` session paths still coexist
- auto mode, quick prompts, and frontend send have historically diverged
- process state, session state, and alert state are not a fully unified state machine

### 2. Manager lifecycle is unstable

- `node server.js` still depends on local ad hoc runtime behavior
- there is no formal supervisor for daemonization, restart, or crash recovery

### 3. Platform coupling is strong

- clearly macOS-specific
- depends on `open`
- depends on Terminal / AppleScript / TTY behavior

### 4. Runtime and product logic are too coupled

- `server.js` is too large
- task storage, process recovery, frontend API, and local helper logic are mixed together

### 5. There are no real tests

- current validation is mostly manual regression
- before publishing, at minimum add:
  - basic API smoke tests
  - task recovery tests
  - frontend polling stability tests

## Minimum Pre-Release Cleanup

### A. Code

At minimum:

1. remove all personal workspace and session data
2. expand `.gitignore`
3. split `server.js` into modules
4. explicitly state macOS-only support
5. ship a minimal runnable demo state

### B. Docs

At minimum add:

- `README.md`
- `README.zh-CN.md`
- `SECURITY.md`
- `LICENSE`
- `docs/architecture.md`

### C. Repo Shape

Recommended final structure:

```text
public/
docs/
server.js
task_terminal_bridge.py
package.json
package-lock.json
.gitignore
README.md
README.zh-CN.md
SECURITY.md
LICENSE
```

## README Must Clearly Say

- this is a local tool, not a hosted service
- current support is macOS only
- it requires a locally installed `codex`
- it creates workspaces and session files
- it does not isolate or sanitize your research content

## SECURITY Must Clearly Say

- do not commit `workspaces/`
- do not commit `.black_star/`
- do not post real transcripts, tokens, or target data in issues or PRs

## My Recommendation

Yes, this can be open sourced, but it should not be published as-is.

Before publishing, at least:

1. remove private files
2. add README / README.zh-CN / SECURITY
3. fix the current known session-management rough edges
4. frame the project as an experimental local tool

## Recommended Release Order

1. move private directories out of the repo
2. clean repo contents
3. add docs
4. run a local smoke test
5. initialize the GitHub repo and publish
