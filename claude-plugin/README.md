# four-supertools

> Claude Code plugin that exposes the `four-mcp-supertools` quality-gate server —
> `gate_run`, `gate_verify`, `lint_file`, `run_tests` — from a bundled self-contained server.

[![license](https://img.shields.io/badge/license-Apache%202.0-blue)](../LICENSE)
[![status](https://img.shields.io/badge/status-v0.22.1-yellow)](#status)
[![runtime](https://img.shields.io/badge/runtime-bun-orange)](https://bun.sh)

## Status

**v0.22.1 — initial Claude Code plugin.** A manifest, one `.mcp.json` server entry
and the server it launches. `server/` is a committed copy of the
`four-mcp-supertools` build: `mcp.js`, the two tree-sitter wasm files and
`server/BUNDLE.json` recording `package`, `version` (`0.22.1`), `commit`,
`builtAt` and a SHA-256 per bundled file. The plugin manifest's `version` equals
`package.json`'s version.

Claude Code marketplace sources of type `git-subdir` perform a sparse checkout of
this folder and run no build step, so the server bundle is committed. `.mcp.json`
refers to it through `${CLAUDE_PLUGIN_ROOT}`, so the plugin works from any
checkout path and needs no sibling checkout on the machine.

`server/` is a copy, never an edit target — see
[Updating the bundled server](#updating-the-bundled-server).

## What it does

Registers one MCP server named `four-supertools`. Claude Code namespaces a server
that comes from a plugin as `mcp__plugin_<plugin>_<server>__<tool>`, so every tool
reaches the client as
**`mcp__plugin_four-supertools_four-supertools__<tool>`** — e.g.
`mcp__plugin_four-supertools_four-supertools__gate_run`. The names below are the
bare tool names.

| Tool | Use |
|---|---|
| `gate_run` | run the project's full local gate once, stop at the first failure and write `.git/four-gate.json` |
| `gate_verify` | recompute the working-tree fingerprint without running the gate; reports `fresh-green`, `fresh-red`, `stale` or `missing` |
| `lint_file` | run the auto-detected linter on one file (ESLint, tsc, Deno, PHPStan/pint, golangci-lint, cargo clippy, Ruff) and return errors/warnings |
| `run_tests` | run one test file or the project suite (Bun, PHPUnit, Jest, Vitest, Go, Cargo, Deno) and return failures only |

`.supertools.json` is revalidated on every call via `stat` (`mtimeMs` + `size`), so
creating, editing or deleting it takes effect on the next tool call without
reconnecting. Module selection is fixed at server startup and needs a restart.

## Permissions

**These tools run project commands just like Bash.** `gate_run` executes the
project's gate steps (for example `bun install --frozen-lockfile`, `bun run lint`,
`bun run typecheck`, `bun test`, or whatever `gate.steps` defines in
`.supertools.json`) and writes `.git/four-gate.json` inside the project.
`lint_file` and `run_tests` invoke linters and test commands. An MCP tool call is
not covered by Claude Code's `Edit`/`Write` permission category, so review the
tools before use in untrusted projects: a repository can define scripts in
`package.json` or `.supertools.json` that the gate runs.

## Requirements

**`bun` on `PATH`** (tested with 1.3.14). No compiled binary is shipped and nothing
has to be built: the server bundle ships in this folder.

## Install

Through the four-bytes marketplace, as the plugin `four-supertools@four-bytes`:

```bash
# in Claude Code — marketplace `four-bytes` already added
/plugin install four-supertools@four-bytes
```

For local development, point Claude Code directly at this folder:

```bash
claude --plugin-dir /path/to/four-mcp-supertools/claude-plugin
```

A refreshed server bundle is not picked up until the client reconnects
(`/reload-plugins` or a restart).

## Launch line

The server is launched as:

```
bun ${CLAUDE_PLUGIN_ROOT}/server/mcp.js --root "${CLAUDE_PROJECT_DIR}"
```

- **No `--groups`** — the MCP server defaults to the `gate` group and serves
  exactly the four tools above.
- **No `timeout`** — `.mcp.json` sets no per-server timeout, so a long gate run is
  not cut off by the client.
- **`--root` is mandatory** — it is the project directory whose gate steps and
  files the tools operate on.

## Updating the bundled server

Run from the repository root (`four-mcp-supertools`):

```bash
bun scripts/sync-claude-plugin.ts     # builds, copies into claude-plugin/server and writes BUNDLE.json
bun run check:claude-plugin           # local gate
bun scripts/check-claude-plugin.ts --selftest
```

`sync-claude-plugin.ts` runs `bun run build` in the checkout (default: the repo
root), copies `dist/mcp.js` plus its runtime files (`web-tree-sitter.wasm`,
`tree-sitter-php.wasm`, and recursively any relative chunk imports) into
`claude-plugin/server/`, removes stale copied files, and writes
`server/BUNDLE.json` with the copied bytes' SHA-256 per file.

**Never edit a file under `claude-plugin/server/` by hand** — the next sync
overwrites it and the gate rejects the changed hash. Fixes belong in `src/`; then
re-run the sync. Bump the version in `package.json` and
`claude-plugin/.claude-plugin/plugin.json` together (the check requires them to
match).

## The local gate

```bash
bun run check:claude-plugin              # the gate
bun scripts/check-claude-plugin.ts --selftest   # the gate's own negative tests
```

The gate verifies:

- **Static:** the manifest (`four-supertools`, semver version equal to
  `package.json`, Apache-2.0, author "Four Bytes"), `.mcp.json` exactly one
  `four-supertools` server with the launch line above, no absolute path, no
  `--groups`, no `timeout`; `BUNDLE.json` fields, safe file names, 64-hex sha256
  per file, matching hashes and no unlisted file in `server/`.
- **Freshness:** runs `bun run build` and requires every bundled file to match the
  freshly built `dist/<file>` — a stale bundle is red.
- **Live 1:** launches the real `${…}`-substituted `.mcp.json` command over stdio
  and requires `initialize` + `tools/list` to return server `four-mcp-supertools`
  and exactly `gate_run`, `gate_verify`, `lint_file`, `run_tests`.
- **Live 2:** calls `gate_verify` against an empty temporary git repo and requires
  a non-error result starting with `missing`.
- **`--selftest`:** copies the repo three times into a temp dir and requires the
  gate to fail on a tampered `server/mcp.js` (`bundle hash mismatch`), an absolute
  `args[0]` (`args[0] is`), and a `--groups auto` launch (`--groups`).

The repository's own gate (`.supertools.json` in the repo root) includes
`bun run check:claude-plugin` as the `claude-plugin` step, so a stale bundle
blocks the repo gate.

## License

Apache-2.0 — see [../LICENSE](../LICENSE). Copyright (c) 2025-2026 Four Bytes.
