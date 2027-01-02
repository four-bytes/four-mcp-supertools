// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * A module repository is often checked out without its framework. The server then
 * reports every framework type as undefined, which buries the real errors (#218).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Diagnostic } from './lsp-client';
import { isWithin } from './project-git';

interface Composer {
  require?: Record<string, string>;
  'require-dev'?: Record<string, string>;
  autoload?: Record<string, Record<string, unknown>>;
  'autoload-dev'?: Record<string, Record<string, unknown>>;
  config?: { 'vendor-dir'?: string };
}

/** Only these are ever left out: what a module is written against, by package vendor. */
const NAMESPACES: Record<string, string[]> = {
  shopware: ['Shopware\\'],
  magento: ['Magento\\'],
  symfony: ['Symfony\\'],
  laravel: ['Illuminate\\', 'Laravel\\'],
  illuminate: ['Illuminate\\'],
  doctrine: ['Doctrine\\'],
  twig: ['Twig\\'],
  psr: ['Psr\\'],
};
/** These bring the others along, which a module then uses without requiring them. */
const PLATFORMS = ['shopware', 'magento', 'laravel'];
const FOUNDATION = ['symfony', 'doctrine', 'twig', 'psr'];

export interface Unresolved {
  /** Required framework packages that are not installed. */
  missing: string[];
  /** Their namespaces. */
  foreign: string[];
  /** Namespaces of the package itself: what is undefined there is a real error. */
  own: string[];
}

function read(path: string): Composer | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Composer | null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** From the nearest composer.json of `file`; null when its framework is there or none is needed. */
export function unresolvedPackages(file: string, root: string): Unresolved | null {
  const above: string[] = [];
  for (let dir = dirname(file); isWithin(root, dir); dir = dirname(dir)) {
    above.push(dir);
    if (dir === dirname(dir)) break;
  }
  const own = above.find((dir) => existsSync(join(dir, 'composer.json')));
  const composer = own && read(join(own, 'composer.json'));
  if (!composer) return null;

  // Installed here or further up, as in a monorepo.
  const vendors = above.map((dir) =>
    resolve(dir, (dir === own && composer.config?.['vendor-dir']) || 'vendor')
  );
  const installed = (name: string): boolean => vendors.some((dir) => existsSync(join(dir, name)));

  const required = Object.keys({ ...composer.require, ...composer['require-dev'] });
  const missing = required.filter((name) => {
    const vendor = name.split('/')[0];
    // `laravel/framework` provides `illuminate/*`.
    if (vendor === 'illuminate' && installed('laravel')) return false;
    // A virtual package never has a folder of its own.
    if (!name.includes('/') || name.endsWith('-implementation')) return false;
    // Only `laravel/framework` is the platform; the others there are tools.
    if (vendor === 'laravel' && name !== 'laravel/framework') return false;
    return vendor in NAMESPACES && !installed(vendor);
  });
  if (missing.length === 0) return null;

  const wanted = new Set(missing.map((name) => name.split('/')[0]));
  if (PLATFORMS.some((platform) => wanted.has(platform))) {
    FOUNDATION.filter((vendor) => !installed(vendor)).forEach((vendor) => wanted.add(vendor));
  }
  return {
    missing,
    // Components installed on their own keep their messages.
    foreign: [...wanted]
      .flatMap((vendor) => NAMESPACES[vendor])
      .filter((namespace) => !(namespace === 'Illuminate\\' && installed('illuminate'))),
    own: [composer.autoload, composer['autoload-dev']]
      .flatMap((section) => [section?.['psr-4'], section?.['psr-0']])
      .flatMap((map) => Object.keys(map ?? {}))
      .filter(Boolean),
  };
}

/** An undefined type of a framework that is not installed. */
export function fromMissingPackage(diagnostic: Diagnostic, unresolved: Unresolved): boolean {
  if (String(diagnostic.code) !== 'P1009') return false;
  const type = /^Undefined type '\\?([^']+)'/.exec(diagnostic.message)?.[1];
  if (!type || unresolved.own.some((prefix) => type.startsWith(prefix))) return false;
  return unresolved.foreign.some((namespace) => type.startsWith(namespace));
}
