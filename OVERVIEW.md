# ActivityWatch Watcher

Reports interactive Paseo agent activity to a local ActivityWatch server as `app.editor.activity` heartbeats so the Editor dashboard panels populate with Paseo projects, active files, and detected languages.

## How it works

When an interactive agent turn runs, the plugin resolves the Paseo project name for the workspace, inspects the turn timeline for touched files (`edit`, `write`, `read`, and structured file-path tool calls), and detects the language from the file extension or a bounded scan of the workspace directory. While one or more interactive turns are active, it sends one heartbeat every 20 seconds (45-second pulsetime) for the most recently active agent to avoid double-counting parallel turns.

Heartbeats are written to a dedicated bucket named `aw-watcher-paseo_<hostname>` with event type `app.editor.activity`.

## Setup

- Requires a running ActivityWatch server reachable at `http://127.0.0.1:5600` (override with the `ACTIVITYWATCH_URL` environment variable).
- Requires Paseo `>=0.22.3`.
- Works on Windows, macOS, and Linux.

## Data and limits

- Reads workspace/project metadata and the latest turn timeline on `agent.turn.after` from the local Paseo daemon, and scans workspace directory entries (bounded depth and file count) when no touched file is available yet.
- Sends `{ file, project, language }` event payloads only to the configured local ActivityWatch endpoint.
- Skips background helper agents (`background: true`).
