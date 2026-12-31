// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * One PHP class per file, resolved through composer's PSR-4 maps. The reader
 * owns the syntax trees: nodes stay valid until `release()`.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Node, Tree } from 'web-tree-sitter';
import { readComposer } from '../modules/detect';
import { childByType, namedChildren, nodeText, parsePhp, walkNodes } from '../php-parser';
import { shortName } from './model';

export interface ClassFile {
  fqcn: string;
  path: string;
  node: Node;
  source: string;
  uses: Map<string, string>;
  namespace: string;
  /** The file does not parse completely, so members may be missing. */
  broken: boolean;
}

/** Named children without comments, which may stand between any two nodes. */
export function children(node: Node): Node[] {
  return namedChildren(node).filter((child) => child.type !== 'comment');
}

/** Resolves a class name as written in this file. */
export function resolveName(file: ClassFile, written: string): string {
  const name = written.replace(/::class$/, '');
  if (name.startsWith('\\')) return name.slice(1);
  if (name === 'self' || name === 'static') return file.fqcn;
  const [head, ...rest] = name.split('\\');
  const used = file.uses.get(head!);
  if (used) return [used, ...rest].join('\\');
  return file.namespace ? `${file.namespace}\\${name}` : name;
}

function extract(path: string, source: string, tree: Tree): ClassFile | null {
  let namespace = '';
  let found: Node | null = null;
  const uses = new Map<string, string>();

  walkNodes(tree.rootNode, (node) => {
    if (node.type === 'namespace_definition') {
      const name = node.childForFieldName('name');
      if (name) namespace = nodeText(source, name);
    } else if (node.type === 'namespace_use_declaration') {
      const group = childByType(node, 'namespace_use_group');
      const head = childByType(node, 'namespace_name');
      const prefix = group && head ? `${nodeText(source, head)}\\` : '';
      walkNodes(group ?? node, (clause) => {
        if (clause.type !== 'namespace_use_clause') return;
        const alias = clause.childForFieldName('alias');
        const target = children(clause).find((child) => child.id !== alias?.id);
        if (!target) return;
        const fqcn = prefix + nodeText(source, target).replace(/^\\/, '');
        uses.set(alias ? nodeText(source, alias) : shortName(fqcn), fqcn);
      });
    } else if (!found && (node.type === 'class_declaration' || node.type === 'trait_declaration')) {
      found = node;
    }
  });

  const node = found as Node | null;
  const name = node?.childForFieldName('name');
  if (!node || !name) return null;
  const short = nodeText(source, name);
  return {
    fqcn: namespace ? `${namespace}\\${short}` : short,
    path,
    node,
    source,
    uses,
    namespace,
    broken: tree.rootNode.hasError,
  };
}

/** A composer `psr-4` section as `[prefix, directory]` pairs. */
function psr4Entries(map: unknown): [string, string][] {
  const entries = Object.entries((map ?? {}) as Record<string, string | string[]>);
  return entries.flatMap(([prefix, dirs]) =>
    [dirs].flat().map((dir): [string, string] => [prefix, String(dir)])
  );
}

export class PhpClasses {
  /** `[namespace prefix, directory]` of the project's own autoload sections. */
  readonly psr4: [string, string][];
  /** Further maps to look classes up in, such as those of installed packages. */
  private readonly extra: [string, string][] = [];
  /** Files that do not parse completely. */
  readonly broken = new Set<string>();
  private trees: Tree[] = [];

  constructor(readonly root: string) {
    const composer = (readComposer(root) ?? {}) as Record<
      string,
      { 'psr-4'?: Record<string, string | string[]> } | undefined
    >;
    this.psr4 = ['autoload', 'autoload-dev'].flatMap((key) =>
      psr4Entries(composer[key]?.['psr-4'])
    );
  }

  /** Makes the classes of a package below `dir` findable, without listing them as own. */
  addAutoload(dir: string, map: unknown): void {
    for (const [prefix, sub] of psr4Entries(map)) this.extra.push([prefix, resolve(dir, sub)]);
  }

  pathOf(fqcn: string): string | null {
    for (const [prefix, dir] of [...this.psr4, ...this.extra]) {
      if (!fqcn.startsWith(prefix)) continue;
      const rest = `${fqcn.slice(prefix.length).replaceAll('\\', '/')}.php`;
      const file = resolve(this.root, dir, rest);
      if (existsSync(file)) return file;
    }
    return null;
  }

  async read(path: string): Promise<ClassFile | null> {
    const source = await readFile(path, 'utf8');
    const tree = await parsePhp(source);
    this.trees.push(tree);
    if (tree.rootNode.hasError) this.broken.add(path);
    return extract(path, source, tree);
  }

  /** Frees the native trees; no node read so far may be used afterwards. */
  release(): void {
    for (const tree of this.trees.splice(0)) tree.delete();
  }
}
