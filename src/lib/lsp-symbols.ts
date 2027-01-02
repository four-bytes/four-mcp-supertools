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
import { checkoutFiles, generatedFiles, gitTopLevel } from './project-git';

const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 100_000_000;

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
    // gopls writes methods as `(*Type).Method`
    .replace(/^\(\*?([^)[]+)[^)]*\)(?=\.)/, '$1')
    .replace(/\(\)$/, '')
    .split(/::|->|\\|\.|#/)
    .filter(Boolean);
  const name = parts.pop()?.replace(/^\$/, '');
  const container = parts.pop()?.replace(/^\$/, '') ?? null;
  const plain = (word: string): boolean => /^[\p{L}\p{N}_]+$/u.test(word);
  if (!name || !plain(name) || (container !== null && !plain(container))) return null;
  return { name, container };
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

/**
 * Whether a declaration is the one meant by `container`: its enclosing type, or
 * the namespace or package its file declares (servers do not nest under those).
 */
export function inContainer(found: Declaration, lines: string[], container: string): boolean {
  if (lastPart(found.container) === container) return true;
  // A namespace stands for what is in it directly, not for the members of its types.
  if (['method', 'property', 'field', 'constructor', 'enum member'].includes(found.kind)) {
    return false;
  }
  const namespace = new RegExp(
    `^\\s*(?:namespace|package|module)\\s+(?:[\\w.\\\\:]*[.\\\\:])?${container}\\s*(?:[;{]|$)`,
    'u'
  );
  return lines.some((line) => namespace.test(line));
}

/** The declarations called `name` among a server's document symbols. */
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
    if (start && lastPart(bare) === query.name) {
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
  /** Files marked linguist-generated that mention the name: asked only when no other declares it. */
  fallback: string[];
  skipped: number;
  /** Files marked linguist-generated that are too large to search. */
  generated: number;
}

/** The name as a whole word, not as part of a longer one. */
const wholeWord = (name: string, flags = 'u'): RegExp =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])`, flags);

export const MAX_MENTIONS = 100;

export interface Mention {
  path: string;
  /** 0-based, as the language server counts. */
  line: number;
  character: number;
}

/**
 * A line that holds nothing but comment. `#[…]` is a PHP attribute and `#x = …`
 * a private field; code may follow a closing `*\/`.
 */
const isComment = (line: string): boolean =>
  /^\s*(?:\/\/|#(?![[\p{L}_])|#\s|(?:\/\*|\*)(?!.*\*\/\s*\S))/u.test(line);

/**
 * Where the name is written in these files, comments left out: what there is to
 * show when no declaration is in the checkout. With a container, the lines that
 * name it too come first.
 */
export async function findMentions(paths: string[], query: Query): Promise<Mention[]> {
  const found: (Mention & { qualified: boolean })[] = [];
  const container = query.container === null ? null : wholeWord(query.container);
  for (const path of paths) {
    currentSignal()?.throwIfAborted();
    const text = await readFile(path, 'utf8');
    text.split('\n').forEach((line, index) => {
      if (isComment(line)) return;
      for (const hit of line.matchAll(wholeWord(query.name, 'gu'))) {
        const qualified = container?.test(line) ?? false;
        found.push({ path, line: index, character: hit.index, qualified });
      }
    });
  }
  // Lines naming the container too come first; the others may be the same symbol.
  return found
    .sort((x, y) => Number(y.qualified) - Number(x.qualified))
    .slice(0, MAX_MENTIONS + 1)
    .map(({ path, line, character }) => ({ path, line, character }));
}

/** Files under `scope` (a file or folder) that mention the name. Null outside git. */
export async function findCandidates(
  root: string,
  scope: string,
  name: string,
  extensions: string[]
): Promise<Candidates | null> {
  const isFile = lstatSync(scope, { throwIfNoEntry: false })?.isFile() ?? false;
  if (isFile) return { likely: [scope], other: [], fallback: [], skipped: 0, generated: 0 };
  const top = gitTopLevel(scope);
  const listed = top === null ? null : checkoutFiles(top);
  if (top === null || listed === null) return null;

  const inProject = projectFilter(root);
  const searched = new Set(extensions);
  const whole = wholeWord(name);
  const declares = new RegExp(
    `\\b(?:func|function|class|interface|trait|type|struct|enum|const|let|var|namespace|def|fn)\\b[^=\\n]*(?<![\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_])` +
      `|(?:^|[{;,(])\\s*(?:(?:public|private|protected|static|readonly|async|export|abstract|override|get|set)\\s+)*\\$?${name}\\s*[(<:=?!,]` +
      // Go struct fields and grouped declarations
      `|^\\s*(?:\\w+,\\s*)*${name}(?:,\\s*\\w+)*\\s+[\\w*\\[]`,
    'mu'
  );

  const result: Candidates = { likely: [], other: [], fallback: [], skipped: 0, generated: 0 };
  const within = (path: string): boolean => path === scope || path.startsWith(scope + sep);
  if (scope !== top && !listed.some((file) => within(resolve(top, file)))) result.skipped++;
  const generated = generatedFiles(
    top,
    listed.filter((file) => {
      const path = resolve(top, file);
      return within(path) && inProject(path) && searched.has(extname(path).toLowerCase());
    })
  );
  let total = 0;
  for (const file of listed) {
    currentSignal()?.throwIfAborted();
    const path = join(top, file);
    if (!within(resolve(path))) continue;
    if (!inProject(resolve(path))) continue;
    try {
      const stat = lstatSync(path);
      // A submodule or nested repository: what it declares was not searched.
      if (stat.isDirectory()) {
        result.skipped++;
        continue;
      }
      if (!searched.has(extname(path).toLowerCase())) continue;
      total += stat.size;
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
        if (generated.has(file)) result.generated++;
        else result.skipped++;
        continue;
      }
      const text = await readFile(path, 'utf8');
      if (!text.includes(name) || !whole.test(text)) continue;
      if (generated.has(file)) result.fallback.push(path);
      else (declares.test(text) ? result.likely : result.other).push(path);
    } catch {
      // Deleted files are still in the index.
      if (lstatSync(path, { throwIfNoEntry: false })) result.skipped++;
    }
  }
  return result;
}
