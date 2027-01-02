// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * The git side of the project limit. A checkout brings its own `.git` data, so
 * nothing read from it is believed until the other side confirms it.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const GIT_TIMEOUT_MS = 5000;

/** True when `path` is `dir` or lies below it; both real, compared part by part. */
export function isWithin(dir: string, path: string): boolean {
  const target = path.split(sep).filter(Boolean);
  return dir
    .split(sep)
    .filter(Boolean)
    .every((part, index) => target[index] === part);
}

function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** git's pointer files hold one path; anything else (a pipe would block) is not read. */
const MAX_POINTER_BYTES = 8192;

function firstLine(file: string): string | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return null;
    return readFileSync(file, 'utf8').split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

/** Target of a `.git` file (`gitdir: …`), or null when `dir/.git` is not one. */
function gitFileTarget(dir: string): string | null {
  const dotGit = join(dir, '.git');
  try {
    if (!lstatSync(dotGit).isFile()) return null;
  } catch {
    return null;
  }
  const match = /^gitdir: (.+)$/.exec(firstLine(dotGit) ?? '');
  return match ? real(resolve(dir, match[1])) : null;
}

/** Someone else's repository higher up must not set the limit. */
function isOwn(path: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  try {
    return statSync(path).uid === uid;
  } catch {
    return false;
  }
}

/**
 * Top level of the checkout containing `dir`, found on disk. git is not asked:
 * `core.worktree` and `GIT_DIR` would let the repository or the environment
 * name any folder.
 */
export function gitTopLevel(dir: string): string | null {
  for (let current = dir; ; current = dirname(current)) {
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) {
      const gitDir = gitFileTarget(current) ?? dotGit;
      const valid = existsSync(join(gitDir, 'HEAD')) && isOwn(current) && isOwn(dotGit);
      return valid ? current : null;
    }
    if (current === dirname(current)) return null;
  }
}

/** Common dir of a linked worktree, only when both sides name each other. */
function linkedCommonDir(dir: string): string | null {
  const gitDir = gitFileTarget(dir);
  if (!gitDir || basename(dirname(gitDir)) !== 'worktrees') return null;
  const common = dirname(dirname(gitDir));

  const back = firstLine(join(gitDir, 'gitdir'));
  const shared = firstLine(join(gitDir, 'commondir'));
  if (!back || !shared) return null;
  if (real(resolve(gitDir, back)) !== real(join(dir, '.git'))) return null;
  return real(resolve(gitDir, shared)) === common ? common : null;
}

/** Common dir of a main checkout: a real `.git` folder, not a link to one. */
function mainCommonDir(dir: string): string | null {
  const dotGit = join(dir, '.git');
  try {
    if (!lstatSync(dotGit).isDirectory()) return null;
  } catch {
    return null;
  }
  return real(dotGit);
}

/** True when `dir` lies in any checkout of the repository with this common dir. */
function isCheckoutOf(commonDir: string, dir: string): boolean {
  const top = gitTopLevel(dir);
  return top !== null && (linkedCommonDir(top) ?? mainCommonDir(top)) === commonDir;
}

/**
 * Runs git with nothing inherited from the environment or the user's and system
 * configuration, and no `git` taken from the project itself. Null when it fails.
 */
function runGit(
  commonDir: string,
  top: string,
  cwd: string,
  args: string[],
  input?: string
): string | null {
  const path = (process.env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => {
      const location = isAbsolute(entry) ? real(entry) : null;
      return location !== null && !isWithin(top, location) && !isCheckoutOf(commonDir, location);
    })
    .join(delimiter);
  const git = Bun.which('git', { PATH: path });
  if (!git) return null;

  const result = Bun.spawnSync(
    [
      git,
      '--no-pager',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.attributesFile=/dev/null',
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: path,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        // No transport at all, also for a git without the variable above.
        GIT_ALLOW_PROTOCOL: 'none',
      },
      ...(input === undefined ? {} : { stdin: Buffer.from(input) }),
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: GIT_TIMEOUT_MS,
    }
  );
  return result.exitCode === 0 ? result.stdout.toString() : null;
}

function listWorktrees(commonDir: string, top: string): string[] {
  const args = [`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain'];
  return (runGit(commonDir, top, dirname(commonDir), args) ?? '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

/**
 * Tracked and new, not ignored files of the checkout `top`, relative to it; null
 * when they cannot be listed.
 */
export function checkoutFiles(top: string): string[] | null {
  const common = linkedCommonDir(top) ?? mainCommonDir(top);
  if (!common) return null;
  const gitDir = gitFileTarget(top) ?? join(top, '.git');
  const args = [
    `--git-dir=${gitDir}`,
    `--work-tree=${top}`,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ];
  const listed = runGit(common, top, top, args);
  return listed === null ? null : listed.split('\0').filter(Boolean);
}

/**
 * Which of `paths` (relative to `top`) are marked `linguist-generated` in the
 * repository's `.gitattributes`. Empty when git cannot answer.
 */
export function generatedFiles(top: string, paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  const common = linkedCommonDir(top) ?? mainCommonDir(top);
  if (!common) return new Set();
  const gitDir = gitFileTarget(top) ?? join(top, '.git');
  const args = [
    `--git-dir=${gitDir}`,
    `--work-tree=${top}`,
    'check-attr',
    '-z',
    '--stdin',
    'linguist-generated',
  ];
  const listed = runGit(common, top, top, args, paths.join('\0') + '\0');
  if (listed === null) return new Set();
  const generated = new Set<string>();
  const parts = listed.split('\0');
  for (let index = 0; index + 2 < parts.length; index += 3) {
    const value = parts[index + 2];
    // Only a clear yes: any other value keeps the file in the search.
    if (value === 'set' || value?.toLowerCase() === 'true') {
      generated.add(parts[index]);
    }
  }
  return generated;
}

/** Checkouts of the same repository as `top` that confirm they belong to it. */
export function verifiedWorktrees(top: string): string[] {
  const common = linkedCommonDir(top) ?? mainCommonDir(top);
  if (!common) return [];

  return listWorktrees(common, top).flatMap((listed) => {
    const dir = real(listed);
    if (!dir) return [];
    const belongs = linkedCommonDir(dir) === common || mainCommonDir(dir) === common;
    return belongs ? [dir] : [];
  });
}
