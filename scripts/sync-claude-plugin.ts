#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Refresh the bundled MCP server of the Claude Code plugin (#190, #206).
//
//   bun scripts/sync-claude-plugin.ts [checkout]
//
// Thin wrapper around `syncBundle` in `@four-bytes/four-ai-coreset/claude-plugin`:
// builds the checkout (default: this repo root), copies `dist/mcp.js` and its
// runtime files (wasm, relative chunk imports) into `<checkout>/claude-plugin/server/`
// and writes `BUNDLE.json` with a SHA-256 per file. Never edit a bundle file by hand.

import { syncBundle } from '@four-bytes/four-ai-coreset/claude-plugin';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const checkout = resolve(ROOT, process.argv[2] ?? '.');

process.exit(
  syncBundle({
    buildCmd: ['bun', 'run', 'build'],
    files: ['mcp.js', 'web-tree-sitter.wasm', 'tree-sitter-php.wasm'],
    pluginDir: join(checkout, 'claude-plugin'),
  }),
);
