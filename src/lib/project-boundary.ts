// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Keeps the LSP tools inside the project: every file they open or write is
 * checked here by its real location, so links count as their target.
 *
 * The project is the context directory, the checkout around it, that
 * repository's worktrees and the folders the user lists in their own config.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gitTopLevel, isWithin, verifiedWorktrees } from './project-git';

/**
 * Real location of a path that may not exist yet: the existing part is resolved,
 * the missing rest is appended. Null when it cannot be determined, which
 * includes every link that does not resolve: it would decide where a write lands.
 */
function realLocation(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }

  const parent = dirname(path);
  if (parent === path) return null;
  const realParent = realLocation(parent);
  if (realParent === null) return null;
  const candidate = join(realParent, basename(path));

  try {
    if (lstatSync(candidate).isSymbolicLink()) return null;
  } catch {
    // Nothing there yet.
  }
  return candidate;
}

/**
 * `lsp.allowedFolders` of the user's config. Never read from a file that lies in
 * the project; a home directory that is itself the project is the exception.
 */
function userFolders(project: string): string[] {
  const home = process.env.HOME || homedir();
  const configHome = process.env.XDG_CONFIG_HOME;
  const file = realLocation(
    join(
      configHome && isAbsolute(configHome) ? configHome : join(home, '.config'),
      'four-mcp-supertools',
      'config.json'
    )
  );
  const realHome = realLocation(home);
  const projectHoldsHome = realHome !== null && isWithin(project, realHome);
  if (file === null || (!projectHoldsHome && isWithin(project, file))) return [];

  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(file, 'utf8'))?.lsp?.allowedFolders;
  } catch {
    return [];
  }
  if (!Array.isArray(listed)) return [];

  return listed.flatMap((entry) => {
    if (typeof entry !== 'string') return [];
    const path = entry.startsWith('~/') ? join(home, entry.slice(2)) : entry;
    const location = isAbsolute(path) ? realLocation(path) : null;
    return location === null ? [] : [location];
  });
}

/**
 * The checkout around the context directory, unless it holds the home directory
 * (a dotfiles repository, or one at `/`): that would open everything, so git
 * then widens nothing.
 */
function usableTop(context: string): string | null {
  const top = gitTopLevel(context);
  const home = realLocation(process.env.HOME || homedir());
  return top !== null && home !== null && isWithin(top, home) ? null : top;
}

/** True when `path` really lies at or below `dir`. */
export function isBelow(dir: string, path: string): boolean {
  const realDir = realLocation(resolve(dir));
  const target = realLocation(path);
  return realDir !== null && target !== null && isWithin(realDir, target);
}

/**
 * Test for "lies in the project of context directory `root`". Build one per tool
 * call when many paths have to be judged: the worktree list is then read once.
 */
export function projectFilter(root: string): (path: string) => boolean {
  const context = realLocation(resolve(root));
  if (context === null) return () => false;

  let top: string | null | undefined;
  let listed: string[] | undefined;
  let worktrees: string[] | undefined;

  return (path) => {
    // Callers open the path as given, so only the checked, normal form counts.
    if (resolve(path) !== path) return false;
    const target = realLocation(path);
    if (target === null) return false;
    const inside = (dir: string): boolean => isWithin(dir, target);
    if (inside(context)) return true;

    if (top === undefined) top = usableTop(context);
    if (top !== null && inside(top)) return true;
    listed ??= userFolders(top ?? context);
    if (listed.some(inside)) return true;
    // Asked last: the only step that starts a process.
    worktrees ??= top === null ? [] : verifiedWorktrees(top);
    return worktrees.some(inside);
  };
}

/** True when `path` (absolute) really lies in the project of context directory `root`. */
export function isInProject(root: string, path: string): boolean {
  return projectFilter(root)(path);
}

/**
 * Absolute form of `input` (relative to `base`, default the root), or null when
 * it leaves the project. Callers must open exactly the returned path: it is the
 * one that was checked.
 */
export function resolveInProject(root: string, input: string, base: string = root): string | null {
  const path = resolve(base, input);
  return isInProject(root, path) ? path : null;
}

export function outsideProjectHint(path: string): string {
  return `Path is outside the project: ${path}`;
}
