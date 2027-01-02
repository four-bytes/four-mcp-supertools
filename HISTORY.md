# History — four-mcp-supertools

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

- `smart_patch` keeps hunk line order, searches the old side (context and deletions in order) and
  replaces it with the new side; deletions must match exactly, fuzz counts context mismatches over the
  whole old side, and a hunk that cannot be applied leaves the file unchanged (#236).
- `smart_edit` writes `$` patterns (`$$`, `$&`, `$1`, `` $` ``) in the new text literally on an
  exact match instead of expanding them (#235).
- `symbol_lookup` and `lsp_references` leave files marked `linguist-generated` in `.gitattributes`
  out of the completeness check and say once that generated files were not searched; a symbol declared
  only in a generated file is still found (#230).
- `lsp_diagnostics` leaves out undefined types of a PHP framework that is not installed (Shopware,
  Magento, Symfony, Laravel and what they bring), and says how many (#218).
- The Claude Code plugin also ships the code navigation tools (`--groups gate,lsp`) (#219).
- `lsp_diagnostics` no longer calls a file clean on an empty first answer, or when the server did
  not answer (#229).
- `symbol_lookup` lists the mentions in the checkout of a name declared in a dependency, and does
  not call that answer complete (#227).
- `run_tests` runs bun tests again, filtered by test name, and reports failures with their messages (#225).
- Run from a checkout of these tools, the TypeScript server also starts in a project that has no
  `typescript` of its own yet (#223).
- New tool `symbol_lookup`: by name, without a position — signature and doc, uses grouped by file and
  implementations; several declarations are listed to choose from (#217).
- On shutdown the MCP server finishes calls that write before it ends, takes no new ones, and stops the
  commands it started together with their process groups (#214).
- A client that stops reading no longer crashes the server; `lint_file` reports a linter that ran out of
  time instead of "no errors" (#214).
- The MCP server ends when stdin closes or SIGINT, SIGTERM or SIGHUP arrives, shuts down the
  language servers it started and exits within about 3 s even when a call or a server hangs (#214).
- LSP: `deno lsp` serves every file below a `deno.json(c)` in the checkout; a server that failed to
  start is tried again after a minute, and the answer names the reason (#216).
- `lsp_references` no longer reports a partial list as complete: the TypeScript server's syntax-only
  helper is off, the tool waits until the project is loaded, a request without an answer is an error
  instead of "no references", and `complete`/`unconfirmed` name files the server did not cover (#215).
- Tests no longer leave their folders in the temp directory (#211).

- `change_route_path` previews return a `plan`; the new tool `apply_plan` writes exactly that, and
  nothing when a file changed in the meantime (#79).
- `entity_describe` reads Shopware DAL entities, merged with the fields of `EntityExtension`s
  and their origin plugin (#96).
- New tool `entity_describe` (`doctrine` module): one Doctrine entity in compact form, from the
  console or, marked incomplete, from its attributes (#95).
- The plugin bundle check moved from the gate of every change to the release flow (#206).
- `bun install` works without access to non-public repositories: the Claude plugin check and sync scripts are self-contained again (#201).
- The plugin bundle carries only the version of `package.json` (#199).

- MCP server: a call with an argument the tool does not declare is refused before anything runs and
  names the right one (#190). Until now it was dropped and the call ran without it.

### Gate: a stopped step leaves nothing running (#184)

- A step runs in its own process group; on the time limit the whole group is stopped.
- The notice knows the failure markers of cargo, Deno, PHPUnit, Bun, Vitest and Jest, and says
  that nothing had failed only for Go.

### LSP: ask only what a server offers, start a broken one once (#144)

- A request the server does not advertise is refused with "does not support …".
- A server that fails to start is not spawned again until a restart; tools say so.

### Diagnostics: renames, code actions, removed files (#142)

- `rename_symbol` (language-server path) and `lsp_code_action` add a `diagnostics` field to their
  result after writing.
- Before reporting, documents whose file is gone are closed, so their old errors do not linger.

### Diagnostics after writing (#142)

- The write waits at most 2 s for the server. A pull server is read as soon as it answers; without
  an answer the result says the diagnostics are still pending.

- `smart_edit`, `smart_patch`, `batch_edit`, `batch_patch` and `append_file` append the errors of the
  written files, when a language server for them is installed and the `lsp` module is not excluded.
- A held answer is reported as `unconfirmed`, also by `lsp_diagnostics`.

### Incompatible: one name per parameter (#190)

The old names are refused and the refusal names the new one. Released together with the other MCP server.

| Old | New |
|---|---|
| `rename_symbol`, `lsp_code_action`, `extract_method` `filePath` | `file_path` |
| `lsp_references`, `lsp_diagnostics` `max_results` | `limit` |
| `lsp_diagnostics` `timeout_ms` (milliseconds) | `timeout_s` (**seconds**) |


- MCP server: a call with an argument the tool does not declare is refused before anything runs and
  names the right one (#190). Until now it was dropped and the call ran without it.

### Changed
- `rust_ssr`: `mode: replace` is disabled, a dry run could leave files changed; `search` stays and its description says that it runs `cargo check` with the project's build scripts (#188).
- `change_route_path` and `rust_ssr` check their path arguments like the LSP tools do: directories, listed files and the Cargo root must be inside the project (worktrees and `lsp.allowedFolders` included); a relative `directory` resolves against the session directory (#186).
- **Before a release:** a session that works on a second repository is now refused by the LSP tools until that folder is listed in your own `~/.config/four-mcp-supertools/config.json`, for example `{ "lsp": { "allowedFolders": ["~/shared-code"] } }` (#143).
- The LSP tools (`lsp_references`, `lsp_hover`, `lsp_diagnostics`, `lsp_code_action`), `file_outline` and `rename_symbol` work only on files inside the project, judged by their real location: the context directory, the git checkout around it, that repository's verified worktrees (none that holds the home directory) and the folders in `lsp.allowedFolders` of the user-level `~/.config/four-mcp-supertools/config.json` (or under `$XDG_CONFIG_HOME`); workspace edits from a language server that name any other file are refused as a whole (#143).
- Server commands run one at a time per client and `workspace/applyEdit` is accepted only while one runs; a failed, stopped or timed-out command yields no edits (#143).
- Workspace diagnostics list only files of the project below `directory`; links that do not resolve are refused (#143).
- The tool call's `AbortSignal` now reaches LSP requests: a stopped call ends at once and sends `$/cancelRequest`; server start stays shared between callers (#143).
- Dependencies updated (#180): `@modelcontextprotocol/sdk` 1.32.3, `@opencode-ai/plugin` 1.19.6, minimum versions for some transitive packages in `overrides`; plugin bundle rebuilt. `overrides` act on this repository and its committed bundle only; an install of the package resolves its dependencies on its own.
- `@opencode/plugin` is no longer a dependency: its only runtime use was an identity helper. The V2 setup is typed by hand in `src/lib/v2-adapter.ts` and no longer checked against upstream types.
- Where auto-detection runs the Go checks, `gate_run` tests with `go test -race ./...` and runs `go vet ./...` as its own step (#177). It falls back to plain `go test`, and says `no race run`, only when the race probe fails while the same probe without `-race` passes. In a PHP or Deno project the Go checks stay left out and are named as not run.
- The stamp records each step's command and, in `notRun`, what was not checked; `gate_verify` lists both and marks its first line when something was not run or an older `gate_run` wrote the stamp.
- A step stopped at its time limit is reported as `timeout` and names `timeoutMs`, not as a failed test.

### Added
- `audit` is the last gate step of this repository (`bun run audit:gate`): it fails on critical or high advisories, and without a registry report it fails as `audit SKIPPED` instead of passing.
- `collectDiagnostics` (`src/lib/lsp-collect.ts`): hands every changed file to its server before reading any answer and reports each as `checked`, `indexing`, `timeout` or `unavailable`; by default up to five unchanged files with errors are returned, and the result names how many more were left out (#142). Not used by the writing tools yet.

### Fixed
- A document that changed on disk is sent again (`didChange`), so diagnostics no longer describe the text as first opened; an answer that names an older version is ignored; one without a version is held back once for each earlier text still unanswered, and shown as unconfirmed if nothing else comes. Limits: a server without versions that reports in passes can have a late pass taken for the new text, and a pull-only server never confirms a clean file (#142).

## [0.22.3] - 2026-12-21

### Changed
- Claude plugin scripts became thin wrappers around a shared library (#206); reverted by #201.
- Plugin bundle resynced for 0.22.3 (`claude-plugin/server/BUNDLE.json`: version 0.22.3, commit `ec828bf`, new `mcp.js` hash); the `mcp.js` difference is the embedded `package.json` metadata only (version and dependency list), the wasm hashes are unchanged.
- `claude-plugin/.claude-plugin/plugin.json` version 0.22.3; docs updated.

## [0.22.2] - 2026-12-20

### Fixed
- `gate_run` log writes are guarded per step (#194): a failed `mkdir`/`writeFile` no longer aborts the run. The step still runs, its result is recorded and the stamp is written, without a log path; the tool prints `    log not written: <reason>` for a failed step and `logError` is stripped from the stamp.
- `gate_run` log file names no longer collide (#194): steps that sanitize to the same base (for example `a:b` and `a/b`, both `a_b`) get a deterministic `-<8hex>` suffix derived from the original name and occurrence; unique names keep `<base>.log`. Step-name sanitization replaces `:` with `_` (allowed set `A-Za-z0-9._-`).
- CLI `gate run` derives `overall`/`ok` from the anchored `/^overall: (green|red|incomplete)$/m` line (#194), so a failure detail line containing `overall: green` cannot make the CLI exit 0.
- `gate_run` width calculation includes `tests` when the tests-skipped line is printed (#194), keeping status columns aligned with short step names such as `lint`.
- Deno test-file heuristic (#194): directory visits are capped at 500 (each `scan()` call counts) and `.next`, `coverage`, `build`, `.worktrees` join the skipped directories; `Deno.test(` must start a line after optional whitespace (`/^\s*Deno\.test\(/`), so inline strings and comments no longer match.
- `scripts/check-claude-plugin.ts` (#194): `.mcp.json` args must be exactly the launch vector; live stdio sessions wait for the `initialize` reply before sending `notifications/initialized` + `tools/list`/`tools/call`; the unlisted-file check uses `Object.hasOwn`.
- `scripts/sync-claude-plugin.ts` (#194): fails when no git HEAD commit can be resolved (no `commit: null`), and stages the bundle in a temp directory before swapping `claude-plugin/server/` (backup and restore on swap failure) so a staging or swap failure leaves the existing bundle untouched. `BUNDLE.json` `commit` is the source HEAD the build ran from (working tree may be dirty): bump versions → run sync (records current HEAD) → commit code + bundle, so it is usually the parent commit, not the commit containing the bundle.

### Changed
- `scripts/check-claude-plugin.ts --selftest` now has four negative scenarios (tampered bundle, absolute `args[0]`, `--groups auto`, extra `--root`).
- Docs (#194): `run_tests` required `test_file` wording, Claude Code 30-minute MCP tool-call idle limit link, `gate.steps` replaces auto-detection, Vitest/Jest precedence and the updated Deno heuristic, per-step log output (`log not written`, collision suffix, colon sanitization), stamp wording, config revalidation narrowed to calls that read the config and to changes of `mtimeMs`/`size`, `lsp.servers` changes apply when a server is next started, plugin status rewritten for v0.22.2, HISTORY 0.21.1 `Changed` section with migration.

### Added
- Tests for skipped Deno directories and the directory-visit cap, line-anchored Deno detection (negative inline string/comment), colliding log names, log-write failure, CLI anchored `overall`, tests-skipped width alignment, and same-size config reload via `utimesSync` (#194).

## [0.22.1] - 2026-12-20

### Fixed
- `.supertools.json` cache validation (#197): `loadSupertoolsConfig` now stats the config file on every call (`statSync` with `throwIfNoEntry: false`) and caches the result together with the file identity (`missing` or `{ mtimeMs, size }`). The cached result is returned only while the identity is unchanged; creating, editing (`mtimeMs` or `size` change) or deleting the file reloads the config immediately in the same process without `clearConfigCache()`. When the file disappears the result is the defaults with `path: null`. An edit that keeps the same `mtimeMs` and size is not detected. `clearConfigCache()`, the error messages and the `ConfigLoadResult` shape are unchanged. Module selection (`modules.include`/`modules.exclude`) remains fixed at plugin startup because the tool set is built once; changes to `modules` still need a restart, now documented in the code and README.

## [0.22.0] - 2026-12-20

### Added
- `gate_run` per-step full logs (#196): every executed gate step (green and red) writes its complete combined stdout+stderr to `<gitDir>/four-gate/<step>.log`, overwritten on every run. The log directory and path are derived from the resolved git dir (`findGitDir`, the same base as the `four-gate.json` stamp path; in a linked worktree `.git` is a file, so logs land under the real git dir `.git/worktrees/<name>/four-gate/` and the path is the absolute path there, never a relative `.git/four-gate/...` string). `<gitDir>/four-gate` is created recursively; stale `*.log` files from removed steps are deleted at the start of each run. Step names are sanitized to a single safe file name (letters, digits, `.`, `_`, `:`, `-` kept; other characters replaced with `_`). The failure result keeps the existing short tail (`TAIL_LINES` unchanged) and the failure detail does not carry the log path; the `gate_run` tool output adds one line after a failed step's detail lines: `    log: <absolute path> (N lines)` (also when the step has no detail). Green steps produce no extra output line. `N` is the line count of the full output (`''` → 0, CRLF normalized to LF, a single trailing newline adds no line). The stamp `.git/four-gate.json` gains an optional absolute `log` path per executed step (green and red); line counts are stripped before writing, and `gate_verify` and stamp validation are unchanged.

## [0.21.1] - 2026-12-20

### Changed
- `gate_run` test-runner behaviour change (#195): a PHP project without `vendor/bin/phpunit` and a TS project with `tsconfig.json` but without a Bun/Node marker no longer get a fallback tests step. With no test runner detected, no tests step runs: `gate_run` prints `  tests  skipped  (no test runner detected — set .supertools.json gate.steps)`, reports `overall: incomplete` and writes a `red` stamp (`gate_verify` → `fresh-red`); the CLI exits 1. **Migration:** configure explicit `gate.steps` in `.supertools.json` (a non-empty list still replaces auto-detection completely and may be green with any steps).

### Fixed
- `gate_run` test-runner detection (#195): the `bun test` fallback now requires a Bun/Node project marker in the root (`package.json`, `bun.lock`, `bun.lockb`, `bunfig.toml`). The Bun/Node marker is checked before the Deno test-file heuristic and wins (Vitest/Jest detection from `package.json` stays unchanged). Only when no Bun/Node marker exists does the Deno heuristic apply: without `deno.json(c)`, a recursive scan of up to 200 `_test.ts`/`.test.ts` files (skipping `node_modules`, `.git`, `dist`, `vendor`, `target`) looks for `Deno.test(` and picks `deno test`. Audited lint/typecheck detection: every step is marker-driven, so a no-marker project emits no lint/typecheck steps (covered by tests).

## [0.21.0] - 2026-12-20

### Added
- Claude Code plugin `four-supertools` under `claude-plugin/` (#190): `.claude-plugin/plugin.json` (version tracks `package.json`, Apache-2.0, author "Four Bytes") and `.mcp.json` launching `bun ${CLAUDE_PLUGIN_ROOT}/server/mcp.js --root ${CLAUDE_PROJECT_DIR}` with no `--groups` (default `gate` group: `gate_run`, `gate_verify`, `lint_file`, `run_tests`) and no `timeout`. `claude-plugin/README.md` documents purpose, install via the four-bytes marketplace, namespacing, permissions, launch line and updates; main README gains a "Claude Code plugin" section.
- Committed self-contained server bundle in `claude-plugin/server/` (`mcp.js`, `web-tree-sitter.wasm`, `tree-sitter-php.wasm`) plus `BUNDLE.json` with `package`, `version`, `commit`, `builtAt` and a SHA-256 per file, because the marketplace `git-subdir` source only does a sparse checkout and never builds.
- `scripts/sync-claude-plugin.ts` (`bun run sync:claude-plugin [checkout]`): builds the checkout, copies `dist/mcp.js` and its runtime files (including any relative chunk imports), removes stale bundle files and writes `BUNDLE.json`. `scripts/check-claude-plugin.ts` (`bun run check:claude-plugin`) checks manifest, `.mcp.json`, bundle hashes, freshness against a fresh build, live stdio `tools/list` and live `gate_verify` on a temp git repo, with `--selftest` covering tampered bundle, absolute `args[0]` and `--groups auto`.
- Root `.supertools.json` pins explicit gate steps (lockfile, lint, typecheck, claude-plugin, tests) so `gate_run` runs `check:claude-plugin` and fails on a stale bundle; `.gitignore` explicitly keeps the plugin's dot-paths tracked.

## [0.20.1] - 2026-12-20

### Changed
- Repository and npm package renamed to `four-mcp-supertools` (`@four-bytes/four-mcp-supertools`); docs and install path updated to match. The opencode build entry stays `dist/four-opencode-supertools.js` (#188).

## [0.20.0] - 2026-12-20

### Added
- MCP entry `src/mcp.ts` with `src/mcp/{args,adapter,server}.ts`: stdio JSON-RPC server `four-mcp-supertools` built on the SDK's low-level `Server`. `--groups` defaults to `gate` and accepts `auto` (same detection/config as opencode) or a comma-separated module list; unknown groups exit 2. `--root` is mandatory in server mode; `--list-tools` prints one tool name per line; `--help` prints usage. The in-repo adapter shares the tools' `@opencode-ai/plugin` zod instance and serves the existing V2 JSON schemas unchanged. stdout carries protocol only; diagnostics go to stderr.
- CLI `src/cli.ts`: `gate run`, `gate verify`, `lint <file>`, `test [path]`, exit codes 0 pass / 1 failure / 2 usage error, and global `--json` for a single-line JSON result.
- New `gate` module (`gate_run`, `gate_verify`, `lint_file`, `run_tests`) split out of `core`; `core` now registers the 7 editing/meta tools. `registry.ts` exports `KNOWN_MODULE_IDS`, `isKnownModuleId` and `buildGroupToolMap` (exact groups plus `requires`, no core/gate safety net). Auto mode starts with `core`, `gate`, `search`, `lsp`; explicit opencode selections keep `gate` as an always-on companion unless `.supertools.json` `modules.exclude` removes it — existing opencode tool sets are unchanged.
- `scripts/build.ts` builds `dist/four-opencode-supertools.js` (plugin, splitting), `dist/mcp.js` and `dist/cli.js` (self-contained single files, shebang preserved, chmod 0755) and copies the tree-sitter wasm files. `package.json` adds `bin.four-mcp-supertools`, `exports` for `./mcp` and `./cli`, and the build script.
- Dependency `@modelcontextprotocol/sdk` 1.32.2 (exact pin, same as four-opencode-git); no direct zod dependency (one zod instance via `@opencode-ai/plugin`).
- Tests for auto tool-set parity (TypeScript/PHP/Go fixtures), explicit group maps, MCP args/root validation, live stdio initialize/list/call, and CLI JSON/exit-code paths.
- Frozen contract kept: no tool names, argument schemas or output text changes; `.git/four-gate.json` stamp format and `gate_verify` states unchanged; no repo/package/opencode entry rename. Tool count remains 39 and auto tool sets are unchanged.

### Fixed
- `scripts/live-check-152.sh` derives the expected tool count from a single `EXPECTED_TOOL_COUNT` constant instead of pinning 19 in both the V1 and the V2 assertion; the checklist prose interpolates the same constant (#152).

## [0.19.0] - 2026-12-11

### Changed
- `gate_run`: when `bun.lock` exists, the first step is `lockfile` (`bun install --frozen-lockfile`). A lockfile that no longer matches `package.json` turns the gate red before lint; the failure detail names the cause. Gate steps take an optional `hint` that is prepended to the failure detail (#163).

### Fixed
- rust-analyzer counts as available only if `rust-analyzer --version` exits 0, not merely when a binary is on PATH. A rustup proxy without the component made `rust_ssr` and `lsp_diagnostics` run against a stub and return empty results; they now report it as unavailable. New `probe` field on LSP server configs, result cached per process for 60 s (the proxy takes ~1 s to fail). Live tests use the same check and are skipped instead of failing (#162).

## [0.18.0] - 2026-12-09

### Added
- `gate_run`: runs the project's full local gate once in order (lint → static analysis → Symfony `bin/console` gate → tests), stops at the first failing step and writes `.git/four-gate.json` with a working-tree fingerprint, per-step results, overall state, timestamp and tool version (#158).
- `gate_verify`: recomputes the fingerprint without running the gate and reports `fresh-green`, `fresh-red`, `stale` or `missing`; corrupt or absent stamps are `missing` (#158).
- `.supertools.json` `gate.steps` replaces gate auto-detection when non-empty; steps validate name/command and optional cwd/env/timeoutMs (#158).
- Tests for fingerprint changes (edit/stage/untracked), verify states, step order and early stop, gate detection, config parsing and project-local phpstan/pint resolution (#158).

### Changed
- `lint_file` prefers the nearest project-local `vendor/bin/phpstan` (invoked through `php`) and `vendor/bin/pint`, falling back to `phpstan` on `PATH`, and returns a clear install hint when neither exists (#158).
- Tool count 37 → 39; `core` registers `gate_run` and `gate_verify` alongside the editing and meta tools (#158).

## [0.17.0] - 2026-11-28

### Added
- `lsp_diagnostics` in the `lsp` module: errors, warnings, information and hints for one file or the workspace from the project language server. Pulls `textDocument/diagnostic` within the `timeout_ms` budget and falls back to `workspace/diagnostic`, prefers pushed `publishDiagnostics` results when they arrive (rust-analyzer's rustc/check diagnostics are push-only), and adds a short push grace after a non-empty pull. `severity` is a minimum level, `max_results` caps the list, and per-severity counts cover the full filtered set. Returns `available:false` with an install hint when no server is configured or installed (#31).
- `LspClient`: server capabilities from `initialize`, `waitUntilReady`, revision-based `waitForDiagnostics` (push), `documentDiagnostic` and `workspaceDiagnostics` helpers; the diagnostics cache keeps the LSP `code` field (#31).
- Tests: 14 cases — mock push and pull servers, severity filters, truncation and counts, workspace mode plus file filter, unavailable paths (no `file_path`, no server, unreadable file, empty workspace, no workspace pull), and a real rust-analyzer case that skips when the binary is missing (#31).
- Verified read-only against `four-turbo-tui` (`src/lib.rs`) and `four-sixel-lab` (`apps/sixel-lab/src/lib.rs`): rust-analyzer was resolved in both and both files are diagnostics-clean (0 findings) (#31).

### Changed
- Tool count 36 → 37; the `lsp` module registers `lsp_diagnostics` alongside `file_outline`, `lsp_hover`, `lsp_references` and `lsp_code_action` (#31).

## [0.16.0] - 2026-11-28

### Added
- `rust_ssr` in the `rust` module: type-aware structural search/replace via `rust-analyzer search` / `rust-analyzer ssr`, run from the nearest Cargo project. Search maps the CLI's text-only matches back to compact `path:line` references; replace snapshots every `.rs` file, restores it and returns a per-file `+/−` diff summary while `dryRun` is true (the default) and on any failed run. Invalid patterns, unresolved paths, missing Cargo projects and rust-analyzer panics map to structured errors; without the binary the tool returns `available:false` and the tests skip (#88).
- Verified read-only against two real consumers: `four-turbo-tui` (`$a.set_style($b, $c)` → 35 matches) and `four-sixel-lab` (`$a.update($b)` → 37 matches), both with zero unlocated matches (#88).

### Changed
- Tool count 35 → 36; the `rust` module registers `rust_ssr` alongside `rename_symbol` (#88).
- `ModuleToolsContext` forwards the plugin logger to module tool factories, so `rust_ssr` logs through the `_client?.app?.log()` path (#88).

## [0.15.0] - 2026-11-28

### Added
- Independent `imagelab` module with six tools (`img_diff`, `img_sample`, `img_crop_scale`, `img_compose`, `sixel_decode`, `contrast_check`) for pixel-level UI work: golden-snapshot diffs with changed regions, pixel/region sampling and dominant palettes, crop + nearest-neighbour scaling, labelled composites, Sixel→PNG decoding and WCAG contrast checks (#133).
- Pure-TS PNG codec (colour types 0/2/3/4/6, bit depths 1–16, tRNS, CRC verification, no Adam7) and Sixel decoder (bare/DCS streams, RGB/HLS colour definitions, `!` repeats, `$`/`-` band controls) over `node:zlib` — no new dependency; 16M-pixel cap per image/canvas (#133).
- Golden-PNG-snapshot detection (a `snapshot`/`snapshots`/`__snapshot__`/`__snapshots__`/`golden`/`goldens` directory holding a `.png`, or a `*.golden.png`/`*.snap.png`/`*.expected.png` file within depth 3) and per-tool tests plus the `tests/fixtures/imagelab/sample.sixel` fixture (6x12, 2 bands, registers 0 black/1 red/2 green) (#133).

### Changed
- Tool count 29 → 35; auto mode only enables `imagelab` when golden PNG snapshots are detected, explicit `"modules": ["imagelab"]` otherwise (#133).

## [0.14.0] - 2026-11-28

### Added
- New `termlab` module with six terminal-lab tools, auto-detected for Rust/TypeScript/Go projects with a TUI dependency or an `examples/` directory and selectable via `"modules": ["termlab"]` (#119).
- `term_run` drives a headless tmux session (literal text, named keys, SGR mouse steps) and captures changed rows with attribute runs plus an optional per-step checksum; `trace_decode` decodes turbo-tui `TURBO_TUI_TRACE` v1 frames into one compact op line per terminal operation (#119).
- `trace_replay` feeds recorded frames through an independent tmux terminal emulator and compares the rendered screen against the recorded back buffer and modifier masks — divergences are reported as data, colour is never compared; `cell_history` reconstructs the ordered writes per screen cell over a trace without tmux (#119).
- `width_check` reports grapheme display width under unicode-width, wcwidth and an independent tmux emulator model and flags disagreements; `term_checksum` computes the DECRQCRA-style `utf16-sum-mod-65536` checksum over a screen dump or a trace frame and emits/parses the DECRQCRA request and DECCKSR response sequences (#119).
- tmux oracle: `term_run`, `trace_replay` and the `tmux` width model run against a private per-call tmux server (killed after every run) and return `available: false` with a clear hint when tmux is missing (#119).
- Real-fixture verification: `tests/fixtures/termlab/wt-trace-frame1.bin` (183x52, one frame recorded from turbo-tui #68) decodes, checksums (`4b19`) and replays through the tmux oracle with `matched: true` (#119).
- Tests: 12 termlab test files covering the trace format, ops/SGR/mouse encoding, checksum, width models, the tmux seam and real-tmux paths, and the fixture replay (#119).

### Changed
- Tool count 23 → 29; the `termlab` module registers `term_run`, `trace_decode`, `trace_replay`, `cell_history`, `width_check` and `term_checksum` (#119).

## [0.13.1] - 2026-11-28

### Changed
- `src/lib/debug-logger.ts` is now a thin alias to `createJsonlLogger` from `@four-bytes/opencode-plugin-lib`. Debug log schema adopts the lib shape: `ts` is epoch milliseconds (was ISO string) and the event name key is `type` (was `event`). No source or test parses these logs.

## [0.13.0] - 2026-11-28

### Added
- New `sw6_theme` in the `shopware` module: `mode: list` reports the theme hierarchy with parent chains and sales-channel assignments; `mode: resolve` returns the effective view chain plus declared style/script assets (most-specific first, with `exists` flags) for one theme or a sales channel; `mode: compile` runs `theme:compile` (idempotent, no confirm gate) and returns SCSS errors as `path:line[:col] message`, never raw console output (#98).
- `salesChannel` maps to `--only=<id>` for compile and to the bound theme for resolve; an unassigned channel returns an error object with the available channels instead of throwing. `timeoutMs` is clamped to 1000…900000 (#98).
- Tests: `sw6_theme` list/resolve/compile against the Shopware theme fixtures, covering the merged view order and assets, sales-channel mapping, SCSS-error formatting, timeout clamping and non-Shopware/missing-argument paths (#98).

### Changed
- Tool count 22 → 23; the `shopware` module now registers `sw6_theme` (#98).

## [0.12.0] - 2026-11-28

### Added
- New `sw6_plugin` in the `shopware` module: `mode: list` reports plugin state and load order; `mode: overview` lists what one plugin registers — services, scheduled tasks, subscribers, entities, migrations, admin modules and Twig overrides — with `path:line` references and a `sw6_theme` pointer for theme plugins; `mode: lifecycle` plans or runs the Shopware console sequence (#97).
- Lifecycle safety: a run is a dry run unless `confirm: true`, and `uninstall` keeps user data by default (`--keep-user-data`) unless `keepUserData: false`; theme state changes append `theme:compile` (#97).
- Tests: `sw6_plugin` list/overview/lifecycle against the Shopware plugin fixtures, covering dry-run zero console calls, uninstall flags, theme compilation and non-Shopware/missing-argument paths (#97).

### Changed
- Tool count 21 → 22; the `shopware` module now registers `sw6_plugin` (#97).

## [0.11.0] - 2026-11-28

### Added
- New `twig_blocks` in the `symfony` module: shows the full override chain for a block or template — `extends`, `block`, `parent()`, `use`, `embed` and `include` — with compact `path:line` references and never file contents (#91).
- Tolerant pure-TS Twig scanner (`src/lib/twig/scanner.ts`): block open/close with `parentCall`, extends/use/embed/include, unknown-tag reporting, comment and verbatim skipping, CRLF-safe line numbers. Malformed input never throws (#91).
- Loader/template resolver (`src/lib/twig/resolver.ts`): runtime `debug:twig --format=json` loader paths and namespaces, static `config/packages/twig.(yaml|yml)` fallback marked incomplete, `@Bundle` resolution with `templates/bundles/<Bundle>/` overrides before namespace and bounded vendor search, plus cycle-safe extends chains (#91).
- Block chain builder (`src/lib/twig/blocks.ts`): base → derived ordering by extends depth, bundle overrides after their base, bounded template walk and aggregated unknown tags (#91).
- Tests: a Symfony-like Twig fixture (runtime `debug:twig` JSON, static-only fixture, bundle base + override, unknown tag) and 21 new bun-native tests (#91).
- `twig_blocks` auto-detects custom inheritance tags from project Twig extensions (`ExtendsTokenParser` → `extends`, `IncludeTokenParser` → `include`, `EmbedTokenParser` → `embed`, `UseTokenParser` → `use`, `BlockTokenParser` → `block`) and merges them with `.supertools.json` `twig.tags` (config wins), over a bounded `src/` scan (#92).
- New `twig.discovery.vendor` (default `false`) and `twig.discovery.maxFiles` (default `3000`) config keys; unmapped tags carry a mapping hint and metadata reports `customTags`, `configTags` and `discoveryIncomplete`. Discovery is graceful: a missing `src/`, unreadable files or a capped scan never fail the tool (#92).
- Tests: custom-tag discovery fixtures (extension + token parsers, unmapped parent), scanner `tagMap` cases and config-override/tool integration, plus discovery config validation (#92).
- Shopware resolver library (`src/lib/shopware/`): active plugin load order from runtime `plugin:list` (JSON, legacy `--json`, then text table) and static `custom/plugins`, `custom/static-plugins` and `custom/apps` fallback; effective theme inheritance/view chain from `dbal:run-sql` theme rows merged with `theme.json`, parent chains, `@Plugins` expansion over active plugins only, de-duplicated view roots and honest `unresolved`/`incomplete` reporting. Library only — no tool or version change (#93).
- `twig_blocks` Shopware adapter (shopware module active): maps `sw_extends`/`sw_include`/`sw_embed`/`sw_use` onto the built-in Twig inheritance semantics and treats every other `sw_*` tag as known, resolves the storefront → plugin → theme view chain per theme from the Shopware resolver, and adds Shopware-only `theme`/`salesChannel` filters with aggregated chains plus honest `incomplete` and unknown-tag reporting (#94).

### Changed
- Tool count 20 → 21; the `symfony` module now registers `twig_blocks` (#91).

### Fixed
- `bun run build` empties `dist/` before bundling (new `clean` script), so stale content-hashed chunks no longer pile up and ship in the published package (#126).

## [0.10.0] - 2026-11-28

### Added
- New `change_route_path` in the `php` module: rewrites the path argument of `#[Route()]` attributes project-wide, AST-based via tree-sitter-php. Only the first positional argument or a named `path:` argument is touched, single/double quote style is preserved, and an exact value match is required — no other strings, comments, docblocks or arguments change (#121).
- The project scan is explicit and bounded by `maxFiles` (default 500, warns when truncated); an optional explicit `files` list replaces the walk. `preview` reports changes without writing, and each modified file is re-parsed before it is written (#121).

### Changed
- Tool count 19 → 20; the `php` module now registers `change_route_path` (#121).

## [0.9.0] - 2026-11-28

### Added
- New `lsp_code_action` in the `lsp` module: `mode: list` prints one compact line per `textDocument/codeAction` result; `mode: apply` selects by `index`, exact `title` or exact `kind` (#86).
- Deferred actions are completed through `codeAction/resolve`; command-only actions run via `workspace/executeCommand`, and edits the server pushes through `workspace/applyEdit` are collected and applied (#86).
- WorkspaceEdits are applied through the atomic applier from #85; `dryRun` returns files, edit count and a bounded preview without writing; unknown/ambiguous selectors list the available actions and change nothing (#86).
- LSP client advertises code-action literal/resolve/disabled capabilities and `workspace.applyEdit`, and answers server-initiated `workspace/applyEdit` requests (#86).

### Changed
- Tool count 18 → 19; `lsp` module now registers `lsp_code_action` (#86).

## [0.8.0] - 2026-11-28

### Added
- `rename_symbol` dispatches by file extension: `.php` keeps the existing tree-sitter implementation unchanged, while Go, Rust, TypeScript/JavaScript and any other language with a registered LSP server use `textDocument/prepareRename` + `textDocument/rename` and apply the returned `WorkspaceEdit` atomically (#85).
- New `workspace-edit` applier: bottom-up edits, overlap rejection, dry-run preview and all-or-nothing writes with rollback; supports both `changes` and `documentChanges` (#85).
- `rename_symbol` is now registered by the `go`, `rust` and `typescript` modules (gated per target language) in addition to `php` (#85).
- New optional `dry_run` argument for the LSP path; `preview` acts as a dry run there too (#85).

### Changed
- `ModuleDefinition.tools` now receives the resolved active module ids, so a tool can gate its behaviour by language module (#85).
- Tests: 373 (bun-native), including workspace-edit atomicity, cross-file LSP dispatch with injected fake servers, and live gopls/rust-analyzer/tsserver checks that skip when the server is absent (#85).

## [0.7.0] - 2026-11-28

### Added
- New `typescript` module (requires `lsp`), auto-detected via `tsconfig.json`, `package.json` or `deno.json(c)`; `lint_file` and `run_tests` gain TypeScript/Deno support (#107).
- `lint_file`: `typecheck: true` runs `tsc --noEmit -p <nearest tsconfig>` and merges the file's diagnostics with the linter; the `tsc` linter and `deno` lint + check (JSON, ANSI-stripped) are also selectable (#107).
- `run_tests`: `deno test` for Deno projects (failures only, `--filter` support) (#107).

### Changed
- `lint_file` / `run_tests` select Deno for `.ts`/`.js` files in a Deno project before ESLint/Bun; Bun projects keep `bun test` unchanged (#107).

## [0.6.2] - 2026-11-27

### Changed
- The `tsc` and ESLint gates now cover `tests/` as well as `src/`: `tsconfig.json` includes both trees (excluding `tests/fixtures`), and `bun run lint` runs `eslint src/ tests/` (#114).
- Tests were narrowed to the real tool contracts (`ToolResult` object branch, required schema arguments) without changing assertions or expected values (#114).

## [0.6.1] - 2026-11-27

### Fixed
- Wire LSP registry shutdown to the plugin `dispose` hook. `peekLspRegistry()` returns the existing singleton without creating one, so dispose is a no-op when no registry was ever created (#113).

## [0.6.0] - 2026-11-27

### Added
- `symfony_service`: service lookup by id/class/partial/tag with class, arguments, tags, alias and decorator chain; runtime `debug:container --format=json` with static `config/services.*` fallback (`incomplete`) (#90).
- `symfony_events`: event listeners sorted by priority; runtime `debug:event-dispatcher --format=json` with static `kernel.event_listener` tags + `getSubscribedEvents()` fallback (`incomplete`) (#90).
- The `symfony` module (requires `php`) now registers both tools (#90).

## [0.5.0] - 2026-11-27

### Added
- LSP: marker-based server selection including `deno lsp` (#106).
- LSP: per-server project-root resolution for TypeScript/Deno, Go (`go.work` before `go.mod`), PHP and Cargo workspaces (outermost `[workspace]`, `package.workspace` honoured) (#106).
- LSP: `.supertools.json` `lsp.servers` overrides and `lsp.idleTimeoutMs` via the framework config loader (#106).

### Changed
- LSP: client pool keyed by (server, canonical root); idle clients shut down after a configurable timeout via shutdown → exit → kill (#106).
- LSP: tools pass their project directory to the config loader (#106).

## [0.4.7] - 2026-11-27

### Changed
- `lint_file` Rust: run `cargo clippy --all-targets` so tests, benches and examples are linted (#109).
- `lint_file` Rust: normalise clippy diagnostic paths against `cargo metadata` `workspace_root` before the exact-path filter (#109).
- AGENTS.md package version aligned with package.json (#109).
