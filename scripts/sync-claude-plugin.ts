#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Refresh the bundled MCP server of the Claude Code plugin (#190, #206).
//
//   bun scripts/sync-claude-plugin.ts
//
// Thin wrapper around `syncBundle` in `@four-bytes/four-ai-coreset/claude-plugin`:
// builds this repo and writes `claude-plugin/server/` (the lib has no separate
// source/destination) with `dist/mcp.js`, its runtime files (wasm, relative
// chunk imports) and `BUNDLE.json` with a SHA-256 per file. Takes no checkout
// argument; any extra argument is an error (exit 2). Never edit a bundle file by hand.

import { syncBundle } from '@four-bytes/four-ai-coreset/claude-plugin';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);

if (args.length > 0) {
  console.error(
    `Unexpected argument(s): ${args.join(' ')} — sync-claude-plugin.ts has no [checkout] option; it always builds and writes this repo's claude-plugin/`,
  );
  process.exit(2);
}

process.exit(
  syncBundle({
    buildCmd: ['bun', 'run', 'build'],
    files: ['mcp.js', 'web-tree-sitter.wasm', 'tree-sitter-php.wasm'],
    pluginDir: join(ROOT, 'claude-plugin'),
  }),
);
