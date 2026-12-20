#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Build script — three entry points (#186):
 *
 *  - `dist/four-opencode-supertools.js` — the opencode plugin (`./server`).
 *    Same target/format/splitting as the previous inline `bun build`.
 *  - `dist/mcp.js` — the stdio MCP server (`./mcp`), self-contained single file.
 *  - `dist/cli.js` — the CLI (`./cli`), self-contained single file.
 */

import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = join(import.meta.dir, '..');
const outdir = join(repoRoot, 'dist');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

interface BuildEntry {
  readonly label: string;
  readonly entrypoint: string;
  readonly executable?: boolean;
  readonly splitting?: boolean;
}

const entries: BuildEntry[] = [
  { label: 'plugin', entrypoint: 'src/four-opencode-supertools.ts', splitting: true },
  { label: 'mcp', entrypoint: 'src/mcp.ts', executable: true },
  { label: 'cli', entrypoint: 'src/cli.ts', executable: true },
];

for (const entry of entries) {
  const result = await Bun.build({
    entrypoints: [join(repoRoot, entry.entrypoint)],
    outdir,
    target: 'bun',
    format: 'esm',
    splitting: entry.splitting ?? false,
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    console.error(`build failed: ${entry.entrypoint}`);
    process.exit(1);
  }

  if (entry.executable) {
    const outPath = join(outdir, `${entry.label}.js`);
    const content = readFileSync(outPath, 'utf8');
    if (!content.startsWith('#!')) {
      writeFileSync(outPath, `#!/usr/bin/env bun\n${content}`, 'utf8');
    }
    chmodSync(outPath, 0o755);
  }

  for (const output of result.outputs) {
    console.log(`${entry.label}: ${output.path.replace(`${repoRoot}/`, '')}`);
  }
}

const wasmCopies: Array<readonly [string, string]> = [
  ['node_modules/web-tree-sitter/web-tree-sitter.wasm', 'web-tree-sitter.wasm'],
  ['node_modules/tree-sitter-php/tree-sitter-php.wasm', 'tree-sitter-php.wasm'],
];

for (const [source, name] of wasmCopies) {
  copyFileSync(join(repoRoot, source), join(outdir, name));
  console.log(`wasm: dist/${name}`);
}
