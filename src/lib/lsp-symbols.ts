// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Finds declarations by name: a word search over the checkout picks the files,
 * the language server's document symbols say what is declared there. Unlike
 * `workspace/symbol` this needs no index, so it holds right after a cold start.
 */

import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { currentSignal } from './lsp-abort';
import { projectFilter } from './project-boundary';
import { checkoutFiles, gitTopLevel } from './project-git';

const MAX_FILE_BYTES = 1_000_000;

const KINDS = [
  'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field',
  'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number',
  'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator',
  'type parameter',
]; // prettier-ignore

export interface Declaration {
  name: string;
  /** Enclosing class, type or namespace, when there is one. */
  container: string;
  kind: string;
  /** 0-based position of the name. */
  line: number;
  character: number;
}

export interface Query {
  name: string;
  container: string | null;
}

/** `Class::method`, `Class.method` and `\Name\Space\Class` all name one thing. */
export function parseQuery(input: string): Query | null {
  const parts = input
    .trim()
    .replace(/\(\)$/, '')
    .split(/::|->|\\|\.|#/)
    .filter(Boolean);
  const name = parts.pop()?.replace(/^\$/, '');
  if (!name || !/^[\p{L}\p{N}_]+$/u.test(name)) return null;
  return { name, container: parts.pop() ?? null };
}

interface RawSymbol {
  name?: string;
  kind?: number;
  containerName?: string;
  range?: { start: { line: number; character: number } };
  selectionRange?: { start: { line: number; character: number } };
  location?: { range: { start: { line: number; character: number } } };
  children?: RawSymbol[];
}

const lastPart = (name: string): string => name.split(/\\|\.|::/).pop() ?? name;

/** The declarations called `query.name` among a server's document symbols. */
export function matchSymbols(symbols: unknown[], lines: string[], query: Query): Declaration[] {
  const found: Declaration[] = [];
  const visit = (symbol: RawSymbol, parent: string): void => {
    let name = symbol.name ?? '';
    let container = symbol.containerName ?? parent;
    // gopls names methods `(*Type).Method`.
    const receiver = /^\(\*?([^)[]+)[^)]*\)\.(.+)$/.exec(name);
    if (receiver) [, container, name] = receiver;
    const start = (symbol.selectionRange ?? symbol.range ?? symbol.location?.range)?.start;
    const bare = name.replace(/^\$/, '');
    if (
      start &&
      lastPart(bare) === query.name &&
      (query.container === null || lastPart(container) === query.container)
    ) {
      // Without a selection range the position is that of the whole declaration.
      let { line, character } = start;
      for (let index = line; index < Math.min(line + 20, lines.length); index++) {
        const at = lines[index].indexOf(query.name, index === line ? character : 0);
        if (at >= 0) {
          [line, character] = [index, at];
          break;
        }
      }
      found.push({
        name: query.name,
        container,
        kind: KINDS[(symbol.kind ?? 0) - 1] ?? 'symbol',
        line,
        character,
      });
    }
    // A file's or module's name is no container an agent would write.
    for (const child of symbol.children ?? []) visit(child, bare);
  };
  for (const symbol of symbols) visit(symbol as RawSymbol, '');
  return found;
}

export interface Candidates {
  /** Files that mention the name, likely declarations first. */
  likely: string[];
  other: string[];
  skipped: number;
}

/** Files under `scope` (a file or folder) that mention the name. Null outside git. */
export async function findCandidates(
  root: string,
  scope: string,
  name: string,
  extensions: string[]
): Promise<Candidates | null> {
  const isFile = lstatSync(scope, { throwIfNoEntry: false })?.isFile() ?? false;
  if (isFile) return { likely: [scope], other: [], skipped: 0 };
  const top = gitTopLevel(scope);
  const listed = top === null ? null : checkoutFiles(top);
  if (top === null || listed === null) return null;

  const inProject = projectFilter(root);
  const searched = new Set(extensions);
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])`, 'u');
  const declares = new RegExp(
    `\\b(?:func|function|class|interface|trait|type|struct|enum|const|let|var|namespace|def|fn)\\b[^=\\n]*(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])` +
      `|^\\s*(?:(?:public|private|protected|static|readonly|async|export|abstract|override|get|set)\\s+)*\\$?${name}\\s*[(<:=?!]`,
    'mu'
  );

  const result: Candidates = { likely: [], other: [], skipped: 0 };
  for (const file of listed) {
    currentSignal()?.throwIfAborted();
    const path = join(top, file);
    if (!searched.has(extname(path).toLowerCase())) continue;
    if (resolve(path) !== scope && !resolve(path).startsWith(scope + sep)) continue;
    if (!inProject(resolve(path))) continue;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        result.skipped++;
        continue;
      }
      const text = await readFile(path, 'utf8');
      if (!text.includes(name) || !whole.test(text)) continue;
      (declares.test(text) ? result.likely : result.other).push(path);
    } catch {
      // Deleted files are still in the index.
      if (lstatSync(path, { throwIfNoEntry: false })) result.skipped++;
    }
  }
  return result;
}
