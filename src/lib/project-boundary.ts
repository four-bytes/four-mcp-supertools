// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Keeps the LSP tools inside the project: every file they open or write is
 * checked here by its real location, so links count as their target.
 */

import { readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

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

function parts(path: string): string[] {
  return path.split(sep).filter(Boolean);
}

/** True when `path` (absolute) really lies at or below the project root. */
export function isInProject(root: string, path: string): boolean {
  const realRoot = realLocation(resolve(root));
  const realPath = realLocation(path);
  if (realRoot === null || realPath === null) return false;
  const target = parts(realPath);
  return parts(realRoot).every((part, index) => target[index] === part);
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
