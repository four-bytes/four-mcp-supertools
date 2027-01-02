// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * A module repository is often checked out without its framework. The server then
 * reports every framework type as undefined, which buries the real errors (#218).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Diagnostic } from './lsp-client';
import { isWithin } from './project-git';

interface Composer {
  require?: Record<string, string>;
  'require-dev'?: Record<string, string>;
  autoload?: Record<string, Record<string, unknown>>;
  'autoload-dev'?: Record<string, Record<string, unknown>>;
}

export interface Unresolved {
  /** Required packages that are not in `vendor/`. */
  missing: string[];
  /** Namespaces of the package itself: what is undefined there is a real error. */
  own: string[];
}

/** From the nearest composer.json of `file`; null when every package is installed. */
export function unresolvedPackages(file: string, root: string): Unresolved | null {
  for (let dir = dirname(file); isWithin(root, dir); dir = dirname(dir)) {
    const path = join(dir, 'composer.json');
    if (!existsSync(path)) {
      if (dir === dirname(dir)) break;
      continue;
    }
    let composer: Composer;
    try {
      composer = JSON.parse(readFileSync(path, 'utf8')) as Composer;
    } catch {
      return null;
    }
    const missing = Object.keys({ ...composer.require, ...composer['require-dev'] }).filter(
      (name) => name.includes('/') && !existsSync(join(dir, 'vendor', name))
    );
    const own = [composer.autoload, composer['autoload-dev']]
      .flatMap((section) => [section?.['psr-4'], section?.['psr-0']])
      .flatMap((map) => Object.keys(map ?? {}))
      .filter(Boolean);
    return missing.length && own.length ? { missing, own } : null;
  }
  return null;
}

/** An undefined type outside the package, while packages are missing. */
export function fromMissingPackage(diagnostic: Diagnostic, unresolved: Unresolved): boolean {
  if (String(diagnostic.code) !== 'P1009') return false;
  const type = /^Undefined type '\\?([^']+)'/.exec(diagnostic.message)?.[1];
  if (!type?.includes('\\')) return false;
  return !unresolved.own.some((prefix) => type.startsWith(prefix));
}
