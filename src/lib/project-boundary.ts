// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Keeps the LSP tools inside the project: every file they open or write is
 * checked here by its real location, so links count as their target.
 *
 * The project is the context directory, the checkout around it, that
 * repository's worktrees and the folders the user lists in their own config.
 */

import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gitTopLevel, isWithin, verifiedWorktrees } from './project-git';

const MAX_LINK_HOPS = 40;

/**
 * Real location of a path that may not exist yet: the existing part is resolved,
 * the missing rest is appended. Null when it cannot be determined.
 */
function realLocation(path: string, hops = 0): string | null {
  try {
    return realpathSync(path);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }

  const parent = dirname(path);
  if (parent === path) return null;
  const realParent = realLocation(parent, hops);
  if (realParent === null) return null;
  const candidate = join(realParent, basename(path));

  // A link whose target is missing still decides where a write would land.
  let target: string;
  try {
    target = readlinkSync(candidate);
  } catch {
    return candidate;
  }
  if (hops >= MAX_LINK_HOPS) return null;
  return realLocation(resolve(realParent, target), hops + 1);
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

/** True when `path` (absolute) really lies in the project of context directory `root`. */
export function isInProject(root: string, path: string): boolean {
  const context = realLocation(resolve(root));
  const target = realLocation(path);
  if (context === null || target === null) return false;
  if (isWithin(context, target)) return true;

  const top = gitTopLevel(context);
  const inside = (dir: string): boolean => isWithin(dir, target);
  if (top !== null && inside(top)) return true;
  if (userFolders(top ?? context).some(inside)) return true;
  // Asked last: the only step that starts a process.
  return top !== null && verifiedWorktrees(top).some(inside);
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
