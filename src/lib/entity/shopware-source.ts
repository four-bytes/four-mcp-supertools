// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Where Shopware DAL sources are and what their names mean (#96): definitions,
 * extensions, installed plugin packages and the constants they use. Everything
 * here reads text; nothing is parsed or run.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConsoleRunner } from '../framework/console';
import { listPlugins } from '../shopware/plugins';
import { PhpClasses } from './php-class';
import { shortName } from './model';

export interface DalOptions {
  root: string;
  consolePath?: string | null;
  runner?: ConsoleRunner;
}

/** A definition as found by reading the text; it is only parsed when asked for. */
export interface Definition {
  class: string;
  entity: string;
  path: string;
}

export interface Extension {
  path: string;
  origin: string;
  /** `null` when the console could not say whether the plugin is active. */
  active: boolean | null;
}

interface Package {
  name: string;
  dir: string;
}

const readJson = (path: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
};

type ComposerPackage = {
  type?: string;
  'install-path'?: string;
  autoload?: { 'psr-4'?: unknown };
  extra?: Record<string, string>;
};

/** Plugin packages installed by composer; every installed package becomes findable. */
function installedPlugins(classes: PhpClasses): Package[] {
  const composer = join(classes.root, 'vendor', 'composer');
  const installed = readJson(join(composer, 'installed.json'));
  const packages = (installed?.packages ?? []) as ComposerPackage[];
  const plugins: Package[] = [];
  for (const entry of packages) {
    if (!entry['install-path']) continue;
    const dir = resolve(composer, entry['install-path']);
    classes.addAutoload(dir, entry.autoload?.['psr-4']);
    const main = entry.extra?.['shopware-plugin-class'] ?? entry.extra?.['shopware-bundle-name'];
    if (/^shopware-(platform-plugin|bundle)$/.test(entry.type ?? '') && main) {
      plugins.push({ name: shortName(main), dir });
    }
  }
  return plugins;
}

/**
 * Sets up class lookup for the project and returns its composer plugins. A
 * package that also lies in custom/ is left out: that copy is the one worked on.
 */
export function openProject(classes: PhpClasses): Package[] {
  const local = new Set<string>();
  for (const base of ['custom/plugins', 'custom/static-plugins']) {
    const dir = join(classes.root, base);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      // The directory scans skip links, so a linked plugin is only read as a package.
      if (lstatSync(join(dir, name)).isDirectory()) local.add(name);
      const autoload = readJson(join(dir, name, 'composer.json'))?.autoload;
      classes.addAutoload(join(dir, name), (autoload as { 'psr-4'?: unknown })?.['psr-4']);
    }
  }
  return installedPlugins(classes).filter((plugin) => !local.has(plugin.name));
}

export function phpFiles(dir: string, wanted: (name: string) => boolean, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['vendor', 'node_modules', 'tests', 'Test'].includes(entry.name))
        phpFiles(full, wanted, out);
    } else if (entry.name.endsWith('.php') && wanted(entry.name)) {
      out.push(full);
    }
  }
}

const namespaceOf = (source: string): string =>
  /^namespace\s+([^;\s]+)\s*;/m.exec(source)?.[1] ?? '';

/** Resolves a class name against the `use` lines of a file's text. */
export function resolveInSource(source: string, written: string): string {
  if (written.startsWith('\\')) return written.slice(1);
  const namespace = namespaceOf(source);
  const qualify = (name: string): string => (namespace ? `${namespace}\\${name}` : name);
  if (written === 'self' || written === 'static') {
    return qualify(/^(?:final\s+|abstract\s+)?class\s+(\w+)/m.exec(source)?.[1] ?? written);
  }
  const [head, ...rest] = written.split('\\');
  for (const [, prefix, group, single, alias] of source.matchAll(
    /^use\s+(?:([\w\\]+)\\\{([^}]+)\}|([\w\\]+)(?:\s+as\s+(\w+))?)\s*;/gm
  )) {
    const imports: [string, string | undefined][] = group
      ? group.split(',').map((part) => {
          const [name, as] = part.trim().split(/\s+as\s+/);
          return [`${prefix}\\${name}`, as];
        })
      : [[single!, alias]];
    const hit = imports.find(([name, as]) => (as ?? shortName(name)) === head);
    if (hit) return [hit[0], ...rest].join('\\');
  }
  return qualify(written);
}

/**
 * The string an expression stands for: a literal, a class constant (followed
 * into its file) or a concatenation of both. `null` when that cannot be told.
 */
export function stringValue(
  classes: PhpClasses,
  source: string,
  expression: string,
  depth = 0
): string | null {
  const terms = expression.trim().match(/'[^']*'|"[^"]*"|[\\\w]+::\w+|\.|\S+/g) ?? [];
  if (!terms.length || depth > 5) return null;
  if (terms.length > 1) {
    if (terms.length % 2 === 0 || terms.some((term, i) => (i % 2 === 1) !== (term === '.')))
      return null;
    const parts = terms
      .filter((term) => term !== '.')
      .map((term) => stringValue(classes, source, term, depth + 1));
    return parts.includes(null) ? null : parts.join('');
  }

  const term = terms[0]!;
  if (/^(['"]).*\1$/s.test(term)) return term.slice(1, -1);
  const constant = /^([\\\w]+)::(\w+)$/.exec(term);
  if (!constant || constant[2] === 'class') return null;
  const [, owner, name] = constant;
  let holder = source;
  if (owner !== 'self' && owner !== 'static') {
    const path = classes.pathOf(resolveInSource(source, owner!));
    if (!path) return null;
    holder = readFileSync(path, 'utf8');
  }
  const found = new RegExp(`const\\s+(?:\\??string\\s+)?${name}\\s*=\\s*([^;]+);`).exec(holder);
  return found ? stringValue(classes, holder, found[1]!, depth + 1) : null;
}

/** What `getEntityName()` of a definition returns. */
export function entityName(classes: PhpClasses, source: string): string | null {
  const written = /function\s+getEntityName\s*\([^)]*\)[^{]*\{\s*return\s+([^;]+);/.exec(
    source
  )?.[1];
  return written ? stringValue(classes, source, written) : null;
}

/** Every entity definition of the project, its plugins and the Shopware core. */
export function findDefinitions(classes: PhpClasses): Definition[] {
  const packages = openProject(classes).map((plugin) => plugin.dir);
  const own = ['src', 'custom/plugins', 'custom/static-plugins', 'vendor/shopware'];
  const files: string[] = [];
  const isDefinition = (name: string): boolean => name.endsWith('Definition.php');
  for (const dir of [...own.map((sub) => join(classes.root, sub)), ...packages]) {
    phpFiles(dir, isDefinition, files);
  }

  const out: Definition[] = [];
  // A plugin can lie in custom/ and again, or linked, in vendor/: one class, the project's copy first.
  const seen = new Set<string>();
  for (const path of files) {
    const source = readFileSync(path, 'utf8');
    if (!source.includes('function defineFields')) continue;
    const name = /^(?:final\s+)?class\s+(\w+)/m.exec(source)?.[1];
    const entity = entityName(classes, source);
    const found = name ? resolveInSource(source, name) : null;
    if (!found || !entity || seen.has(found)) continue;
    seen.add(found);
    out.push({ class: found, entity, path });
  }
  return out.sort((a, b) => a.class.localeCompare(b.class));
}

const EXTENDS = /extends\s+\\?[\w\\]*EntityExtension\b/;

/** Extension files of the core, the project and every plugin, with their state. */
export async function findExtensions(
  classes: PhpClasses,
  options: DalOptions
): Promise<{ extensions: Extension[]; notes: string[] }> {
  const packages = openProject(classes);
  const result = await listPlugins(options);
  // A text table from the console has no paths; directories and packages fill them in.
  const scanned = await listPlugins({ root: options.root });
  const dirs = new Map<string, string>(packages.map((entry) => [entry.name, entry.dir]));
  for (const plugin of scanned.plugins) if (plugin.path) dirs.set(plugin.name, plugin.path);
  const state = (name: string): boolean | null => {
    const listed = result.plugins.find((plugin) => plugin.name === name);
    return result.source === 'runtime' ? (listed?.active ?? null) : null;
  };

  const notes: string[] = [];
  for (const plugin of result.plugins) {
    if (plugin.path) dirs.set(plugin.name, plugin.path);
    else if (!dirs.has(plugin.name) && plugin.active)
      notes.push(`no directory found for ${plugin.name}: extensions of it are missing`);
  }

  const places: [string, string, boolean | null, (name: string) => boolean][] = [
    // The core has thousands of files; its extensions are named as such.
    [join(options.root, 'vendor/shopware'), 'shopware', true, (n) => n.endsWith('Extension.php')],
    [join(options.root, 'src'), 'project', true, () => true],
    ...[...dirs].map(([name, dir]): [string, string, boolean | null, () => boolean] => [
      dir,
      name,
      state(name),
      () => true,
    ]),
  ];
  const extensions = new Map<string, Extension>();
  for (const [dir, origin, active, wanted] of places) {
    const files: string[] = [];
    phpFiles(dir, wanted, files);
    for (const path of files) {
      if (!EXTENDS.test(readFileSync(path, 'utf8'))) continue;
      // The same file can be reached directly and through a link: keep the first.
      const real = realpathSync(path);
      if (!extensions.has(real)) extensions.set(real, { path, origin, active });
    }
  }
  return { extensions: [...extensions.values()], notes };
}
