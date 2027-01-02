// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/** All uses of one symbol, and whether that list can be trusted to be whole. */

import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { currentSignal } from './lsp-abort';
import type { LspClient } from './lsp-client';
import { findUnconfirmed } from './lsp-coverage';
import { projectFilter } from './project-boundary';

const MAX_UNCONFIRMED = 20;

export function uriToPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.slice(7);
  }
}

export function toRelativePath(path: string, baseDir: string): string {
  const rel = relative(baseDir, path);
  if (rel.startsWith('..') || rel === '') return path;
  return './' + rel;
}

export interface GatherRequest {
  client: LspClient;
  /** An open document and a 0-based position in it. */
  uri: string;
  line: number;
  character: number;
  /** The name at that position, for the search that checks completeness. */
  word: string | null;
  root: string;
  baseDir: string;
  dir: string;
  extensions: string[];
  limit: number;
  /** Generated files already left out of the search for the declaration. */
  generated?: number;
}

/** One line for generated files that were left out of the search. */
export const GENERATED_HINT =
  'Generated files were not searched (marked linguist-generated in .gitattributes).';

export interface Gathered {
  references: { file: string; line: number; character: number }[];
  truncated: boolean;
  /** True only when the server was ready and no other file mentions the name. */
  complete: boolean;
  /** `file:line` of files that contain the name but no reference from the server. */
  unconfirmed?: string[];
  hint?: string;
}

export async function gatherReferences(
  request: GatherRequest
): Promise<Gathered | { failed: string }> {
  const { client, root, baseDir, word, limit } = request;
  const alreadyGenerated = request.generated ?? 0;

  // A server that is still loading the project knows only part of it.
  const settled = await client.settle();

  let raw;
  try {
    raw = await client.references(request.uri, request.line, request.character);
  } catch (err: unknown) {
    currentSignal()?.throwIfAborted();
    return { failed: err instanceof Error ? err.message : String(err) };
  }

  // The server may know files beyond the project; those are counted, not named.
  const inProject = projectFilter(root);
  const found = raw.filter((loc) => inProject(uriToPath(loc.uri)));
  const outside = raw.length - found.length;
  const truncated = found.length > limit;

  const coverage = word
    ? await findUnconfirmed(
        root,
        request.dir,
        word,
        request.extensions,
        found.map((loc) => uriToPath(loc.uri))
      )
    : null;

  const result: Gathered = {
    references: found.slice(0, limit).map((loc) => ({
      file: toRelativePath(uriToPath(loc.uri), baseDir),
      line: loc.range.start.line + 1,
      character: loc.range.start.character + 1,
    })),
    truncated,
    complete:
      settled &&
      !truncated &&
      outside === 0 &&
      coverage !== null &&
      coverage.unconfirmed.length === 0 &&
      coverage.skipped.length === 0,
  };

  const hints: string[] = [];
  const generated = alreadyGenerated + (coverage?.generated ?? 0);
  if (generated > 0) hints.push(GENERATED_HINT);
  if (truncated) {
    hints.push(
      `Only showing ${limit} of ${found.length} references. …and ${found.length - limit} more.`
    );
  }
  if (outside > 0) hints.push(`${outside} references outside the project are not listed.`);
  if (!settled) hints.push('The server was still loading the project; ask again.');
  if (coverage === null) {
    hints.push('Completeness not checked (no name at this position, or not a git checkout).');
  } else {
    const { unconfirmed, skipped } = coverage;
    const named = (path: string): string =>
      toRelativePath(uriToPath(pathToFileURL(path).href), baseDir);
    if (unconfirmed.length > 0) {
      result.unconfirmed = unconfirmed
        .slice(0, MAX_UNCONFIRMED)
        .map(({ path, line }) => `${named(path)}:${line}`);
      hints.push(
        `"${word}" also occurs in ${unconfirmed.length} file(s) without a reference from the server; check them (comments, strings or another symbol of that name are possible).`
      );
    }
    if (skipped.length > 0) {
      hints.push(
        `${skipped.length} entries were not searched (large, unreadable, outside or a submodule): ${skipped.slice(0, 5).map(named).join(', ')}.`
      );
    }
  }
  if (hints.length > 0) result.hint = hints.join(' ');
  return result;
}
