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
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PLUGIN_DIR = join(ROOT, 'claude-plugin');
const SERVER_DIR = join(PLUGIN_DIR, 'server');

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

// Short sha of the source HEAD the build ran from (working tree may be dirty).
// Required: the check rejects commit: null, so a checkout without .git or without
// a HEAD commit fails the sync (exit 1) instead of writing a null commit.
// Ordering: bump versions -> run sync (records the current HEAD) -> commit code
// + bundle; BUNDLE.commit is therefore usually the parent commit, not the
// commit containing the bundle.
const git = Bun.spawnSync(['git', '-C', checkout, 'rev-parse', '--short', 'HEAD'], {
  stdout: 'pipe',
  stderr: 'ignore',
});
const commit = git.exitCode === 0 ? git.stdout.toString().trim() : '';
if (commit.length === 0) {
  fail(
    `cannot resolve git HEAD in ${checkout} — the Claude plugin bundle requires a git checkout with a HEAD commit`,
  );
}

// Stage the complete new bundle next to claude-plugin/server/ (same filesystem)
// before touching the committed bundle, so stale files from an older build (for
// example a removed chunk or wasm file) disappear only after staging succeeds.
const builtAt = new Date(statSync(mcpSource).mtimeMs).toISOString();
const stagingDir = mkdtempSync(join(PLUGIN_DIR, '.server-staging-'));
const files: Record<string, { sha256: string }> = {};
const summary: Array<{ name: string; bytes: number; sha256: string }> = [];

try {
  for (const name of [...sources.keys()].sort()) {
    const sourcePath = sources.get(name)!;
    const targetPath = join(stagingDir, name);
    copyFileSync(sourcePath, targetPath);
    const bytes = readFileSync(targetPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    files[name] = { sha256 };
    summary.push({ name, bytes: bytes.length, sha256 });
  }

  const manifest = {
    package: pkg.name,
    version: pkg.version,
    commit,
    builtAt,
    files,
  };
  writeFileSync(join(stagingDir, 'BUNDLE.json'), `${JSON.stringify(manifest, null, 2)}\n`);
} catch (error) {
  rmSync(stagingDir, { recursive: true, force: true });
  fail(
    `staging claude-plugin/server failed (existing bundle untouched): ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

// Swap the staged directory into place, keeping the old one as a backup until
// the rename succeeds; a failed swap restores the backup.
const backupDir = join(PLUGIN_DIR, `.server-backup-${process.pid}-${Date.now()}`);
let backedUp = false;
try {
  if (existsSync(SERVER_DIR)) {
    renameSync(SERVER_DIR, backupDir);
    backedUp = true;
  }
  renameSync(stagingDir, SERVER_DIR);
} catch (error) {
  let restored = !backedUp;
  if (backedUp) {
    try {
      if (!existsSync(SERVER_DIR)) {
        renameSync(backupDir, SERVER_DIR);
        restored = true;
      }
    } catch {
      // Keep the backup in place for manual recovery.
    }
  }
  if (!backedUp || restored) rmSync(stagingDir, { recursive: true, force: true });
  fail(
    `could not replace claude-plugin/server${
      backedUp && !restored ? ` (old bundle kept at ${backupDir})` : ''
    }: ${error instanceof Error ? error.message : String(error)}`,
  );
}

if (backedUp) {
  try {
    rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    fail(
      `new bundle is in place but removing the backup ${backupDir} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

console.log(`sync-claude-plugin: ${pkg.name} ${pkg.version}${commit ? ` @ ${commit}` : ''}`);
console.log(`  write  claude-plugin/server/BUNDLE.json (builtAt ${builtAt})`);
for (const entry of summary) {
  console.log(`  copy   claude-plugin/server/${entry.name} (${entry.bytes} bytes, sha256 ${entry.sha256})`);
}
console.log(`  files  ${summary.length}`);
