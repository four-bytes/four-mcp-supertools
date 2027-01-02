// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { spawnTracked } from './children';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { probeSucceeds } from './binary-probe';

export interface RawRustAnalyzerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RustAnalyzerRunOptions {
  cwd: string;
  timeoutMs: number;
}

export type RustAnalyzerRunner = (
  args: string[],
  options: RustAnalyzerRunOptions
) => Promise<RawRustAnalyzerResult>;

export const RUST_ANALYZER_COMMAND = 'rust-analyzer';

/**
 * PATH lookup plus a `--version` probe: a rustup proxy without the component
 * is on PATH but cannot run (#162).
 */
export function rustAnalyzerAvailable(): boolean {
  return (
    Bun.which(RUST_ANALYZER_COMMAND) !== null && probeSucceeds([RUST_ANALYZER_COMMAND, '--version'])
  );
}

export const defaultRustAnalyzerRunner: RustAnalyzerRunner = async (args, options) => {
  const proc = spawnTracked([RUST_ANALYZER_COMMAND, ...args], {
    cwd: options.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    proc.kill();
    killTimer = setTimeout(() => {
      proc.kill(9);
    }, 1000);
  }, options.timeoutMs);

  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
};

function stripErrorPrefix(line: string): string {
  return line.replace(/^Error:\s*/, '').trim();
}

/** First actionable line of rust-analyzer stderr, preferring a panic message. */
export function firstRustDiagnostic(stderr: string): string {
  const lines = stderr.replace(/\r\n/g, '\n').split('\n');

  const panic = lines.find((line) => /thread .* panicked|panicked at/.test(line));
  if (panic) return stripErrorPrefix(panic);

  for (const line of lines) {
    const text = line.trim();
    if (!text || /^Stack backtrace:/i.test(text)) continue;
    if (/^(Error:|error:|can't )/.test(text)) return stripErrorPrefix(text);
  }

  for (const line of lines) {
    const text = line.trim();
    if (!text || /^Stack backtrace:/i.test(text)) continue;
    return stripErrorPrefix(text);
  }

  return `rust-analyzer exited with an error`;
}

export type RustFailureReason =
  | 'invalid-pattern'
  | 'unresolved-pattern'
  | 'no-project'
  | 'internal-error'
  | 'rust-analyzer-failed';

export interface RustAnalyzerFailure {
  error: RustFailureReason;
  message: string;
  exitCode: number;
}

/** Map a non-zero rust-analyzer exit to a stable error category. */
export function mapRustAnalyzerFailure(exitCode: number, stderr: string): RustAnalyzerFailure {
  const message = firstRustDiagnostic(stderr);

  if (exitCode === 101 || /panicked at/.test(stderr)) {
    return { error: 'internal-error', message, exitCode };
  }
  if (/no projects/i.test(stderr)) {
    return { error: 'no-project', message, exitCode };
  }
  if (/failed to resolve path/i.test(stderr)) {
    return { error: 'unresolved-pattern', message, exitCode };
  }
  if (exitCode === 2 || /can't parse|not a valid rust|failed to parse/i.test(stderr)) {
    return { error: 'invalid-pattern', message, exitCode };
  }
  return { error: 'rust-analyzer-failed', message, exitCode };
}

/** Build a `pattern ==>> replacement` rule, or accept a pre-composed one. */
export function buildSsrRule(pattern: string, replacement?: string): string {
  const trimmedPattern = pattern.trim();
  if (trimmedPattern.includes('==>>')) return trimmedPattern;
  if (trimmedPattern === '') {
    throw new Error('pattern is required');
  }
  const trimmedReplacement = replacement?.trim();
  if (!trimmedReplacement) {
    throw new Error(
      'replacement is required for replace mode unless pattern already contains "==>>"'
    );
  }
  return `${trimmedPattern} ==>> ${trimmedReplacement}`;
}

export interface RustSourceFile {
  path: string;
  content: string;
}

const SKIP_DIRS = new Set(['target', 'node_modules', 'vendor']);

/** Snapshot every `.rs` file under `root`, skipping build and dependency folders. */
export function collectRustFiles(
  root: string,
  maxFiles = 50000,
  maxBytes = 64 * 1024 * 1024
): RustSourceFile[] {
  const files: RustSourceFile[] = [];
  let bytes = 0;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        if (files.length >= maxFiles) {
          throw new Error(`More than ${maxFiles} Rust files found under ${root}`);
        }
        const path = join(dir, entry.name);
        const content = readFileSync(path, 'utf-8');
        bytes += Buffer.byteLength(content, 'utf8');
        if (bytes > maxBytes) {
          throw new Error(`Rust source snapshot exceeds ${maxBytes} bytes under ${root}`);
        }
        files.push({ path, content });
      }
    }
  };

  walk(root);
  return files;
}

function toLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Longest common subsequence length of two line arrays (two-row DP). */
function lcsLength(a: string[], b: string[]): number {
  const width = b.length;
  let prev = new Uint32Array(width + 1);
  let curr = new Uint32Array(width + 1);

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= width; j++) {
      if (a[i - 1] === b[j - 1]) curr[j] = prev[j - 1] + 1;
      else curr[j] = Math.max(prev[j], curr[j - 1]);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return prev[width];
}

/**
 * Added/removed line count between two file contents. Common prefix/suffix are
 * trimmed first; a quadratic LCS runs on the middle only when it is small.
 */
export function countLineChanges(
  before: string,
  after: string
): { added: number; removed: number } {
  const a = toLines(before);
  const b = toLines(after);

  let prefix = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix);
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  if (midA.length === 0) return { added: midB.length, removed: 0 };
  if (midB.length === 0) return { added: 0, removed: midA.length };

  const common = midA.length * midB.length > 4_000_000 ? 0 : lcsLength(midA, midB);

  return { added: midB.length - common, removed: midA.length - common };
}

export interface RustFileDiff {
  file: string;
  added: number;
  removed: number;
}

export interface RustDiffSummary {
  files: RustFileDiff[];
  added: number;
  removed: number;
}

/** Per-file diff between two snapshots; paths are relative to `root`. */
export function diffRustSnapshots(
  before: RustSourceFile[],
  after: RustSourceFile[],
  root: string
): RustDiffSummary {
  const beforeMap = new Map(before.map((file) => [file.path, file.content]));
  const afterMap = new Map(after.map((file) => [file.path, file.content]));
  const paths = new Set([...beforeMap.keys(), ...afterMap.keys()]);

  const files: RustFileDiff[] = [];
  let added = 0;
  let removed = 0;

  for (const path of paths) {
    const beforeContent = beforeMap.get(path);
    const afterContent = afterMap.get(path);

    let fileAdded = 0;
    let fileRemoved = 0;

    if (beforeContent === undefined && afterContent !== undefined) {
      fileAdded = toLines(afterContent).length;
    } else if (afterContent === undefined && beforeContent !== undefined) {
      fileRemoved = toLines(beforeContent).length;
    } else if (beforeContent !== undefined && afterContent !== undefined) {
      if (beforeContent === afterContent) continue;
      const changes = countLineChanges(beforeContent, afterContent);
      fileAdded = changes.added;
      fileRemoved = changes.removed;
    } else {
      continue;
    }

    files.push({ file: relative(root, path), added: fileAdded, removed: fileRemoved });
    added += fileAdded;
    removed += fileRemoved;
  }

  files.sort((a, b) => a.file.localeCompare(b.file));
  return { files, added, removed };
}

export interface RestoreResult {
  restored: number;
  deleted: number;
}

/**
 * Undo an in-place SSR run: rewrite changed/removed files, delete files SSR
 * created. Used after a dry run, since `rust-analyzer ssr` has no dry-run flag.
 */
export function restoreRustSnapshot(
  before: RustSourceFile[],
  current: RustSourceFile[]
): RestoreResult {
  const beforeMap = new Map(before.map((file) => [file.path, file.content]));
  const currentMap = new Map(current.map((file) => [file.path, file.content]));

  let restored = 0;
  let deleted = 0;

  for (const [path, content] of beforeMap) {
    const existing = currentMap.get(path);
    if (existing !== content) {
      writeFileSync(path, content);
      restored++;
    }
  }

  for (const path of currentMap.keys()) {
    if (!beforeMap.has(path)) {
      rmSync(path, { force: true });
      deleted++;
    }
  }

  return { restored, deleted };
}

export interface SearchFile {
  path: string;
  content: string;
}

export interface LocatedMatch {
  file: string;
  line: number;
  text: string;
}

export interface LocateResult {
  matches: LocatedMatch[];
  unlocated: number;
}

const MAX_MATCH_TEXT = 120;

function isTokenStart(content: string, offset: number): boolean {
  if (offset === 0) return true;
  // Rust identifiers may contain Unicode letters and digits, not just ASCII.
  return !/[\p{L}\p{N}_]/u.test(content[offset - 1]);
}

function commonPrefixLength(a: string, b: string, aStart: number, bStart: number): number {
  const max = Math.min(a.length - aStart, b.length - bStart);
  let i = 0;
  while (i < max && a[aStart + i] === b[bStart + i]) i++;
  return i;
}

function matchText(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_MATCH_TEXT) return trimmed;
  return `${trimmed.slice(0, MAX_MATCH_TEXT - 3)}...`;
}

/**
 * Map pathless `rust-analyzer search` output back onto file positions. Each
 * output block starts with its first line; the longest common prefix against a
 * candidate file offset decides which occurrence and how much was consumed.
 */
export function locateSearchMatches(
  stdout: string,
  files: SearchFile[],
  limit = 100
): LocateResult {
  const output = stdout.replace(/\r\n/g, '\n');
  const normalised = files.map((file) => ({
    path: file.path,
    content: file.content.replace(/\r\n/g, '\n'),
  }));

  const matches: LocatedMatch[] = [];
  const used = new Set<string>();
  let unlocated = 0;
  let pos = 0;

  while (pos < output.length && matches.length < limit) {
    const newline = output.indexOf('\n', pos);
    const lineEnd = newline === -1 ? output.length : newline;
    const firstLine = output.slice(pos, lineEnd);

    if (firstLine.trim() === '') {
      pos = lineEnd + 1;
      continue;
    }

    let best: { file: string; offset: number; length: number; content: string } | null = null;

    for (const file of normalised) {
      let from = 0;
      for (;;) {
        const offset = file.content.indexOf(firstLine, from);
        if (offset === -1) break;
        from = offset + 1;

        if (!isTokenStart(file.content, offset)) continue;
        const key = `${file.path}:${offset}`;
        if (used.has(key)) continue;

        const length = commonPrefixLength(output, file.content, pos, offset);
        if (!best || length > best.length) {
          best = { file: file.path, offset, length, content: file.content };
        }
      }
    }

    if (!best) {
      unlocated++;
      pos = lineEnd + 1;
      continue;
    }

    used.add(`${best.file}:${best.offset}`);
    const line = best.content.slice(0, best.offset).split('\n').length;
    matches.push({ file: best.file, line, text: matchText(firstLine) });

    // A node's printed text never ends with a newline, so a trailing newline in
    // the common prefix is the separator after this match, not part of it.
    let consumed = best.length;
    if (output[pos + consumed - 1] === '\n') consumed--;
    const nextNewline = output.indexOf('\n', pos + consumed);
    pos = nextNewline === -1 ? output.length : nextNewline + 1;
  }

  return { matches, unlocated };
}
