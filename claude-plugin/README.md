# four-supertools

> Claude Code plugin that exposes the `four-mcp-supertools` quality-gate server —
> `gate_run`, `gate_verify`, `lint_file`, `run_tests` — and its code navigation tools, from a
> bundled self-contained server.

[![license](https://img.shields.io/badge/license-Apache%202.0-blue)](../LICENSE)
[![status](https://img.shields.io/badge/status-v0.22.3-yellow)](#status)
[![runtime](https://img.shields.io/badge/runtime-bun-orange)](https://bun.sh)

## Status

**v0.22.3.** The Claude Code plugin was introduced in v0.21.0: a manifest, one
`.mcp.json` server entry and the server it launches. Since then: v0.21.1 gate
detection fixes, v0.22.0 per-step gate logs, v0.22.1 `.supertools.json` reload on
stat changes, v0.22.2 review follow-ups, v0.22.3 plugin script changes. `server/` is a committed copy of the
`four-mcp-supertools` build: `mcp.js`, the two tree-sitter wasm files and
`server/BUNDLE.json` recording `package`, `version` (`0.22.3`), `commit`,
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
| `run_tests` | run the one test file given in `test_file` (required; Bun, PHPUnit, Jest, Vitest, Go, Cargo, Deno) and return a pass/fail summary with failure details |
| `symbol_lookup` | a function, type or method by name: definition, signature, all uses, implementations |
| `lsp_references`, `lsp_hover` | uses of and information about the symbol at a position |
| `file_outline` | the symbols of one file |
| `lsp_diagnostics`, `lsp_code_action` | the language server's findings and fixes |

The navigation tools use the language servers installed on the machine (`gopls`,
`intelephense`, `typescript-language-server`, `deno`, …). The plugin ships none of them and no
`typescript`: a TypeScript project needs its own installed.

`.supertools.json` is revalidated via `stat` (`mtimeMs` + `size`) on calls that
read the config, such as `gate_run`; creating, editing or deleting it takes effect
on the next such call without reconnecting. An edit that preserves both `mtimeMs`
and `size` is not detected. Module selection is fixed at server startup and needs
a restart.

## Permissions

**These tools run project commands just like Bash.** `gate_run` executes the
project's gate steps (for example `bun install --frozen-lockfile`, `bun run lint`,
`bun run typecheck`, `bun test`, or whatever `gate.steps` defines in
`.supertools.json`) and writes `.git/four-gate.json` inside the project.
`lint_file` and `run_tests` invoke linters and test commands. An MCP tool call is
not covered by Claude Code's `Edit`/`Write` permission category, so review the
tools before use in untrusted projects: a repository can define scripts in
`package.json` or `.supertools.json` that the gate runs. The navigation tools start
language servers on the project; `lsp_code_action` with `mode: "apply"` writes project
files and can run commands of the language server.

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
bun ${CLAUDE_PLUGIN_ROOT}/server/mcp.js --root "${CLAUDE_PROJECT_DIR}" --groups gate,lsp
```

- **`--groups gate,lsp`** — the gate tools and the code navigation tools, nothing else.
- **No `timeout`** — `.mcp.json` sets no per-server timeout override. Claude Code
  still enforces its 30-minute idle limit on MCP tool calls (see
  [time limits on MCP tool calls](https://code.claude.com/docs/en/mcp.md#time-limits-on-mcp-tool-calls)).
- **`--root` is mandatory** — it is the project directory whose gate steps and
  files the tools operate on.

## Updating the bundled server

Run from the repository root (`four-mcp-supertools`):

```bash
bun scripts/sync-claude-plugin.ts     # builds, copies into claude-plugin/server and writes BUNDLE.json
bun run check:claude-plugin           # local gate
bun scripts/check-claude-plugin.ts --selftest
```

`sync-claude-plugin.ts [checkout]` runs `bun run build` in the checkout (default:
this repo root), stages `dist/mcp.js` plus its runtime files
(`web-tree-sitter.wasm`, `tree-sitter-php.wasm`, and recursively any relative
chunk imports) and `BUNDLE.json` in a temp directory, then swaps
`claude-plugin/server/` by renaming the old directory to a backup and moving the
staging directory into place, restoring the backup on swap failure (backup and
restore, not an atomic swap) so stale files from an older build disappear and a
failed sync leaves the existing bundle untouched. It requires a git checkout
with a HEAD commit (no `commit: null`).

`BUNDLE.json` `commit` is the source HEAD the build ran from (the working tree
may be dirty). Order: bump versions → run sync (records the current HEAD) →
commit code + bundle. `BUNDLE.commit` is therefore usually the parent commit, not
the commit containing the bundle.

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

`check-claude-plugin.ts` needs nothing outside this repository. The gate
verifies:

- **Static:** the manifest (`four-supertools`, semver version equal to
  `package.json`, Apache-2.0, author "Four Bytes"), `.mcp.json` exactly one
  `four-supertools` server with the launch line above (args exactly the
  expected entries, `--groups gate,lsp` included), no absolute path, no `timeout`, no `env`;
  `BUNDLE.json` fields, safe file names, 64-hex sha256 per file, matching hashes,
  the three bundle files are listed and no unlisted file in `server/`.
- **Freshness:** runs `bun run build` and requires every bundled file to match the
  freshly built `dist/<file>` — a stale bundle is red.
- **`--list-tools`:** runs the bundled server with `--list-tools` and compares
  the names to `tests/fixtures/claude-plugin-tools.txt`.
- **Live 1:** launches the real `${…}`-substituted `.mcp.json` command over stdio
  and requires `initialize` + `tools/list`
  to return server `four-mcp-supertools` and exactly the ten gate and navigation tools.
- **Live 2:** calls `gate_verify` against an empty temporary git repo and requires
  a non-error result starting with `missing`.
- **`--selftest`:** copies the repo four times into a
  temp dir and requires the gate to fail on a tampered `server/mcp.js`
  (`bundle hash mismatch`), an absolute `args[0]` (`args[0] is`), a
  `--groups auto` launch (`args are exactly`) and an extra `--root` launch
  (`args are exactly`).

The check belongs to the release flow, not to the repository gate: between two
releases the committed bundle is older than the sources. See `RELEASE.md`.

## License

Apache-2.0 — see [../LICENSE](../LICENSE). Copyright (c) 2025-2026 Four Bytes.
