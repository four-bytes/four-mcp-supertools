#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Refresh the bundled MCP server of the Claude Code plugin (#190).
//
//   bun scripts/sync-claude-plugin.ts [checkout]
//
// Builds the checkout (default: this repo root) with `bun run build`, copies
// dist/mcp.js and every runtime file it needs (wasm, relative chunk imports) to
// claude-plugin/server/ and records the copied files in
// claude-plugin/server/BUNDLE.json with a SHA-256 per file. The marketplace
// uses git-subdir with a sparse checkout and no build step, so the bundle is
// committed. This script is the only supported way to change it; never edit a
// bundle file by hand.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PLUGIN_DIR = join(ROOT, 'claude-plugin');
const SERVER_DIR = join(PLUGIN_DIR, 'server');
const MANIFEST = join(SERVER_DIR, 'BUNDLE.json');

const arg = process.argv[2];
const checkout = resolve(ROOT, arg ?? '.');

function fail(message: string): never {
  console.error(`sync-claude-plugin: ${message}`);
  process.exit(1);
}

function isSafeName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..')
  );
}

if (!existsSync(join(checkout, 'package.json'))) {
  fail(`no package.json in ${checkout} — is that a four-mcp-supertools checkout?`);
}

const pkg = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')) as {
  name?: unknown;
  version?: unknown;
};
if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
  fail(`${checkout}/package.json has no string "name"/"version"`);
}

const build = Bun.spawnSync(['bun', 'run', 'build'], {
  cwd: checkout,
  stdout: 'pipe',
  stderr: 'pipe',
});
if (build.exitCode !== 0) {
  const output = `${build.stdout.toString()}${build.stderr.toString()}`.trim();
  fail(
    `\`bun run build\` in ${checkout} failed (exit ${build.exitCode ?? 'signal'})` +
      (output ? `:\n${output}` : ''),
  );
}

const distDir = join(checkout, 'dist');
const mcpSource = join(distDir, 'mcp.js');
if (!existsSync(mcpSource)) {
  fail(`${mcpSource} is missing after \`bun run build\``);
}

// mcp.js plus the runtime files it needs next to itself. web-tree-sitter and
// tree-sitter-php load their wasm via import.meta.url; relative chunk imports
// are followed recursively in case a future build splits the server.
const queue: string[] = [];
const sources = new Map<string, string>();

function enqueue(name: string, sourcePath: string): void {
  if (!isSafeName(name)) {
    fail(`refusing unsafe bundle filename ${JSON.stringify(name)}`);
  }
  const existing = sources.get(name);
  if (existing !== undefined) {
    if (existing !== sourcePath) {
      fail(`bundle filename collision for ${name}: ${existing} vs ${sourcePath}`);
    }
    return;
  }
  if (!existsSync(sourcePath)) {
    fail(`runtime file ${sourcePath} is missing after \`bun run build\``);
  }
  if (!statSync(sourcePath).isFile()) {
    fail(`runtime file ${sourcePath} is not a regular file`);
  }
  sources.set(name, sourcePath);
  queue.push(name);
}

for (const name of ['mcp.js', 'web-tree-sitter.wasm', 'tree-sitter-php.wasm']) {
  enqueue(name, join(distDir, name));
}

const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](\.\/[^"']+)["']/g;

for (let index = 0; index < queue.length; index++) {
  const name = queue[index]!;
  if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue;
  const sourcePath = sources.get(name)!;
  const content = readFileSync(sourcePath, 'utf8');
  for (const match of content.matchAll(RELATIVE_IMPORT)) {
    const specifier = match[1]!;
    const target = resolve(dirname(sourcePath), specifier);
    if (dirname(target) !== distDir) {
      fail(
        `relative import ${JSON.stringify(specifier)} in ${name} points outside ${distDir} — ` +
          'the bundle must stay flat',
      );
    }
    enqueue(basename(target), target);
  }
}

// Short sha of the checkout HEAD at sync time. Optional: a tarball or shallow
// copy without .git still syncs, the record then carries commit: null.
const git = Bun.spawnSync(['git', '-C', checkout, 'rev-parse', '--short', 'HEAD'], {
  stdout: 'pipe',
  stderr: 'ignore',
});
const commit = git.exitCode === 0 ? git.stdout.toString().trim() || null : null;

// Replace claude-plugin/server/ contents so stale files from an older build
// (for example a removed chunk or wasm file) never linger.
rmSync(SERVER_DIR, { recursive: true, force: true });
mkdirSync(SERVER_DIR, { recursive: true });

const files: Record<string, { sha256: string }> = {};
const summary: Array<{ name: string; bytes: number; sha256: string }> = [];

for (const name of [...sources.keys()].sort()) {
  const sourcePath = sources.get(name)!;
  const targetPath = join(SERVER_DIR, name);
  copyFileSync(sourcePath, targetPath);
  const bytes = readFileSync(targetPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  files[name] = { sha256 };
  summary.push({ name, bytes: bytes.length, sha256 });
}

const builtAt = new Date(statSync(mcpSource).mtimeMs).toISOString();
const manifest = {
  package: pkg.name,
  version: pkg.version,
  commit,
  builtAt,
  files,
};
writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`sync-claude-plugin: ${pkg.name} ${pkg.version}${commit ? ` @ ${commit}` : ''}`);
console.log(`  write  claude-plugin/server/BUNDLE.json (builtAt ${builtAt})`);
for (const entry of summary) {
  console.log(`  copy   claude-plugin/server/${entry.name} (${entry.bytes} bytes, sha256 ${entry.sha256})`);
}
console.log(`  files  ${summary.length}`);
