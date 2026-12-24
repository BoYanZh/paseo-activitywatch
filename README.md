# ActivityWatch Watcher

A lightweight server-only Paseo plugin that sends `app.editor.activity` events to a local [ActivityWatch](https://activitywatch.net/) server so the **Editor** dashboard panels populate with Paseo projects, active files, and detected languages.

## How it works

- Creates a dedicated bucket `aw-watcher-paseo_<hostname>` with event type `app.editor.activity` so ActivityWatch's **Top Editor Files / Projects / Languages** panels pick it up alongside editor watchers such as `aw-watcher-vscode`.
- Does not carry over the previous turn's file into a new turn. When a turn finishes (`agent.turn.after`), it posts one event spanning that turn's duration, trimming any overlap with already-recorded parallel turns to avoid double-counting.
- Resolves `project` from Paseo's project metadata (`projectCustomName || projectDisplayName`), falling back to the directory name when a workspace has no project.
- Extracts touched files from the completed turn timeline (`edit`, `write`, `read`, structured file-path tool calls, and common shell read/write or `git diff --stat` patterns used by providers such as Codex), normalizing paths relative to the workspace root. Turns without a detected file are skipped instead of writing workspace titles into `file`.
- Detects `language` from the touched file extension, or falls back to a bounded scan of the workspace directory (cached for 5 minutes).
- Skips background helper agents (`background: true`).

## Install

```bash
paseo plugin install github:BoYanZh/paseo-activitywatch
```

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `ACTIVITYWATCH_URL` | `http://127.0.0.1:5600` | Base URL of the local ActivityWatch server |

## Requirements

- Paseo `>=0.22.3`
- Running ActivityWatch server reachable at `ACTIVITYWATCH_URL`
- Works on Windows, macOS, and Linux

## Development

```bash
npm install
npm run typecheck
```
