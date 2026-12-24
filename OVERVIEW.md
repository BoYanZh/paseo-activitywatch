# ActivityWatch Watcher

Reports interactive Paseo agent activity to a local ActivityWatch server as `app.editor.activity` events so the Editor dashboard panels populate with Paseo projects, touched files, and detected languages.

## How it works

Each interactive turn starts clean without carrying over the previous turn's file. When the turn finishes (`agent.turn.after`), the plugin resolves the Paseo project name for the workspace, inspects that turn's timeline for touched files (`edit`, `write`, `read`, structured file-path tool calls, and common shell read/write or `git diff --stat` patterns used by providers such as Codex), detects the language from the file extension or a bounded scan of the workspace directory, and posts one event for the turn duration. Turns with no detected file are skipped so workspace titles do not appear in Top Editor Files. Overlapping parallel turns are trimmed against the latest recorded end time to avoid double-counting.

Events are written to a dedicated bucket named `aw-watcher-paseo_<hostname>` with event type `app.editor.activity`.

## Setup

- Requires a running ActivityWatch server reachable at `http://127.0.0.1:5600` (override with the `ACTIVITYWATCH_URL` environment variable).
- Requires Paseo `>=0.22.3`.
- Works on Windows, macOS, and Linux.

## Data and limits

- Reads workspace/project metadata and the latest turn timeline on `agent.turn.after` from the local Paseo daemon, and scans workspace directory entries (bounded depth and file count) when no touched file is available for the turn.
- Sends `{ file, project, language }` event payloads only to the configured local ActivityWatch endpoint.
- Skips background helper agents (`background: true`).
