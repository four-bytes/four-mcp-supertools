#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2025-2026 Four Bytes
# ---------------------------------------------------------------------------
# live-check-152.sh — offline smoke check for the dual V1/V2 entrypoints.
#
# What it checks (built dist only, no network):
#   - default export id "four-opencode-supertools" with `setup` + `server`;
#   - V1 `server()` tool-map names;
#   - V2 `setup()` registers the exact same names and returns a cleanup;
#   - every V2 tool input is an object schema without the `$schema` marker.
#
# Strictly offline: this script never installs dependencies. If node_modules is
# missing it prints instructions and exits 1.
# ---------------------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="$ROOT/dist/four-opencode-supertools.js"

# Single source of truth for the expected tool count of the scenario below
# (core + search + lsp + php). Bump it here when the scenario's modules gain a
# tool — nothing else in this script pins a number.
EXPECTED_TOOL_COUNT=21

if [ ! -d "$ROOT/node_modules" ]; then
  cat >&2 <<'MSG'
ERROR: node_modules is missing.
This check is strictly offline and never installs dependencies.
Run this first, then rerun the check:

    bun install
    bash scripts/live-check-152.sh
MSG
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# A minimal PHP project (composer.json only) makes the documented
# EXPECTED_TOOL_COUNT default deterministic: core + search + lsp + php.
PROJECT="$TMP_DIR/project"
mkdir -p "$PROJECT"
printf '{"require":{}}\n' > "$PROJECT/composer.json"

CHECK="$TMP_DIR/v2-check.ts"
cat > "$CHECK" <<'BUN'
const fail = (message: string): never => {
  console.error(`FAIL: ${message}`);
  process.exit(1);
};
const assert = (condition: unknown, message: string): void => {
  if (!condition) fail(message);
};

const dist = process.env.SUPERTOOLS_DIST;
assert(dist, 'SUPERTOOLS_DIST is set');

const expected = Number(process.env.EXPECTED_TOOL_COUNT);
assert(Number.isInteger(expected) && expected > 0, 'EXPECTED_TOOL_COUNT is a positive integer');

const mod = await import(dist);
const plugin = mod.default;
assert(plugin && typeof plugin === 'object', 'default export is an object');
assert(plugin.id === 'four-opencode-supertools', `default export id (got ${plugin.id})`);
assert(typeof plugin.setup === 'function', 'default export.setup is a function');
assert(typeof plugin.server === 'function', 'default export.server is a function');

const cwd = process.cwd();

const v1 = await plugin.server({ client: {}, directory: cwd, worktree: cwd });
const v1Names = Object.keys(v1.tool ?? {}).sort();
assert(v1Names.length === expected, `V1 registers ${expected} tools (got ${v1Names.length})`);

const registered: Array<{ name: string; input: Record<string, unknown> }> = [];
const context = {
  options: {},
  location: { directory: cwd, project: { directory: cwd } },
  tool: {
    transform: async (
      callback: (editor: { add: (tool: { name: string; input: Record<string, unknown> }) => void }) => void
    ) => {
      callback({ add: (tool) => registered.push(tool) });
    },
  },
};

const cleanup = await plugin.setup(context);
assert(typeof cleanup === 'function', 'setup returns a cleanup function');

const v2Names = registered.map((tool) => tool.name).sort();
assert(
  JSON.stringify(v2Names) === JSON.stringify(v1Names),
  `V2 names match V1 (V1: ${v1Names.join(', ')} | V2: ${v2Names.join(', ')})`
);
assert(registered.length === expected, `V2 registers ${expected} tools (got ${registered.length})`);

for (const tool of registered) {
  const schema = tool.input;
  assert(schema && typeof schema === 'object', `${tool.name}: input is an object`);
  assert(schema.type === 'object', `${tool.name}: schema type is object`);
  assert(
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
    `${tool.name}: schema has a properties object`
  );
  assert(!Object.prototype.hasOwnProperty.call(schema, '$schema'), `${tool.name}: no $schema marker`);
}

console.log(`V1 tools: ${v1Names.length}`);
console.log(`V2 tools: ${v2Names.length}`);
console.log('OK: V1 + V2 entrypoints behave');

await cleanup();
BUN

cd "$ROOT"
bun run build

# Run from the temp PHP project so the documented default is active.
(
  cd "$PROJECT"
  EXPECTED_TOOL_COUNT="$EXPECTED_TOOL_COUNT" SUPERTOOLS_DIST="file://$DIST" bun "$CHECK"
)

cat <<CHECKLIST

What to look for on OpenCode V1 (manual):
  [ ] the same ${EXPECTED_TOOL_COUNT} tool names are listed (no missing or renamed tool)
  [ ] no console output or stray status noise in the terminal UI
  [ ] TUI is not garbled (no raw escape sequences, no broken layout)
CHECKLIST
