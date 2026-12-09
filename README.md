# dsh-joplin-import-export

npm package: `@fgfg163/dsh-joplin-import-export` (registry.npmjs.org).

Export and import Joplin note bodies as local Markdown files, for DeepSeek Harness.

Two tools only:

| Tool | Behavior |
|---|---|
| `joplin_export_note(note_id, out_dir?)` | `GET /notes/:id?fields=id,body` → write `<dir>/<note_id>.md`. `dir` defaults to `<workspace>/.joplin`; pass `out_dir` to override. Read-only against Joplin. |
| `joplin_import_note(note_id?, file?, user_confirmed)` | Read `<dir>/<note_id>.md` → `PUT /notes/:id` with the full body (overwrite). Only the body is replaced; title and notebook are untouched. |

## Why

`dsh-joplin`'s `joplin_update_note` replaces the whole body, which forces the full
text through model context on every edit — long notes risk transcription drift /
character corruption and burn tokens. This plugin keeps the body entirely on disk:
export → precise local edit → import. The model only handles file paths.

## Configuration

Reuses the same config file as `dsh-joplin`: `$DSH_HOME/joplin.json`
(re-read on every tool call; edits take effect immediately). Fields:

- `baseUrl` (default `http://127.0.0.1:41184`, env `JOPLIN_BASE_URL`)
- `token` (env `JOPLIN_TOKEN`)
- `timeoutMs` (default 20000, env `JOPLIN_TIMEOUT_MS`)
- `allowUpdate` (default **false**, env `JOPLIN_ALLOW_UPDATE`) — gates `joplin_import_note`

Import additionally requires `user_confirmed: true` from the caller, and only when
the user explicitly asked for that overwrite in the current turn.

## Safety notes (battle-tested, inherited from dsh-joplin)

- Request bodies are ASCII-escaped (`asciiSafeJson`): Joplin 3.7.18's clipper corrupts
  large raw-UTF-8 bodies (~1 U+FFFD per 16KB). `Content-Type: application/json; charset=utf-8`.
- Token goes in the query parameter only (the clipper ignores the `Authorization` header).
- Every import re-reads the note and compares byte-for-byte; mismatch is a hard error.
- Workspace detection for the default `.joplin` dir is best-effort
  (`exec.workingDirectory/cwd` → env vars → `process.cwd()`); tools always return the
  absolute path actually written/read.

## Install (local plugin)

Place under `$DSH_HOME/plugins/dsh-joplin-import-export/` and mount with an absolute-path
insert line in the home-level `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-joplin-import-export
      name: E:\dsh-home\plugins\dsh-joplin-import-export\index.js
```

Restart the DSH host after mounting (new modules are not hot-loaded).

## Zero dependencies

Node >= 20, built-in modules only (`node:http` / `node:fs` / `node:path`).