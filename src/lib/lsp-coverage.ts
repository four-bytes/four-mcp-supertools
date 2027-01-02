// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * A language server only knows the files it took into the project. A word search
 * over the checkout shows where it may have missed a use.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { currentSignal } from './lsp-abort';
import { projectFilter } from './project-boundary';
import { checkoutFiles, generatedFiles, gitTopLevel, isWithin } from './project-git';

const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 100_000_000;
/** Files that can use a name although the server is not configured for them. */
export const SIBLINGS: Record<string, string[]> = {
  '.ts': ['.cts', '.mts', '.cjs', '.vue', '.svelte', '.astro'],
  '.php': ['.phtml'],
};
const NAME_CHAR = /[\p{L}\p{N}_]/u;

/** The name at `character` (0-based) of a line, also when the position is just behind it. */
export function wordAt(line: string, character: number): string | null {
  let start = character;
  // PHP `$name`: the position may sit on the dollar sign.
  if (line[start] === '$') start++;
  while (start > 0 && NAME_CHAR.test(line[start - 1] ?? '')) start--;
  let end = start;
  while (end < line.length && NAME_CHAR.test(line[end])) end++;
  return end > start && end >= character ? line.slice(start, end) : null;
}

function realFile(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * First line (1-based) that has `word` outside comments, or 0. Only what is
 * surely a comment is left out: a wrong hit costs a look, a wrong miss a bug.
 */
export function firstUse(text: string, whole: RegExp, hashComments: boolean): number {
  let inBlock = false;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    let rest = lines[index].trimStart();
    if (inBlock || rest.startsWith('/*')) {
      const end = rest.indexOf('*/', inBlock ? 0 : 2);
      inBlock = end < 0;
      if (inBlock) continue;
      rest = rest.slice(end + 2).trimStart();
    }
    if (rest.startsWith('//')) continue;
    if (hashComments && rest.startsWith('#') && !rest.startsWith('#[')) continue;
    if (whole.test(rest)) return index + 1;
  }
  return 0;
}

export interface Coverage {
  /** Files with the name but without a reference, with the first such line. */
  unconfirmed: { path: string; line: number }[];
  /** Entries that could not be searched: too large, unreadable, outside, submodules. */
  skipped: string[];
  /** Files marked linguist-generated, which are not searched. */
  generated: number;
}

/**
 * Searches the checkout around `dir` for `word` in files with one of the
 * extensions, leaving out the `covered` paths. Only files in the project of
 * `root` are read. Null when the checkout cannot be listed.
 */
export async function findUnconfirmed(
  root: string,
  dir: string,
  word: string,
  extensions: string[],
  covered: string[]
): Promise<Coverage | null> {
  const own = gitTopLevel(dir);
  if (own === null) return null;
  // A nested checkout (vendored clone) is used by the one around it. Another
  // worktree of the project is not: it holds copies of the same files.
  const around = gitTopLevel(root);
  const tops = around !== null && around !== own && isWithin(around, own) ? [own, around] : [own];
  const searched = new Set(extensions.flatMap((ext) => [ext, ...(SIBLINGS[ext] ?? [])]));
  const inProject = projectFilter(root);
  const files: string[] = [];
  const generated = new Set<string>();
  for (const top of tops) {
    const listed = checkoutFiles(top);
    if (listed === null) return null;
    const candidates = listed.filter((file) => {
      const path = join(top, file);
      return searched.has(extname(path).toLowerCase()) && inProject(resolve(path));
    });
    for (const file of generatedFiles(top, candidates)) generated.add(join(top, file));
    for (const file of listed) files.push(join(top, file));
  }

  const known = new Set(covered.map(realFile));
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'u');

  const result: Coverage = { unconfirmed: [], skipped: [], generated: 0 };
  let total = 0;
  for (const path of files) {
    currentSignal()?.throwIfAborted();
    const extension = extname(path).toLowerCase();
    try {
      const stat = lstatSync(path);
      // A submodule or nested repository is listed as its folder, maybe with a slash.
      const isSearchedCheckout = stat.isDirectory() && tops.includes(resolve(path));
      if (isSearchedCheckout) continue;
      // Outside the project nothing is read, named or counted.
      if (!inProject(resolve(path))) continue;
      if (stat.isDirectory()) result.skipped.push(path);
      if (stat.isDirectory() || !searched.has(extension) || known.has(realFile(path))) continue;
      if (generated.has(path)) {
        result.generated++;
        continue;
      }
      // The list comes from the repository: nothing outside the project is read.
      total += stat.size;
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) result.skipped.push(path);
      else if (total > MAX_TOTAL_BYTES) result.skipped.push(path);
      else {
        const text = await readFile(path, 'utf8');
        if (!text.includes(word)) continue;
        const line = firstUse(text, whole, extension === '.php' || extension === '.py');
        if (line > 0) result.unconfirmed.push({ path, line });
      }
    } catch {
      // Deleted files are still in the index; they use nothing.
      if (lstatSync(path, { throwIfNoEntry: false })) result.skipped.push(path);
    }
  }
  return result;
}
