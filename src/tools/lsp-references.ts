// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { logDebugEvent } from '../lib/debug-logger';
import { stoppable } from '../lib/lsp-abort';
import { outsideProjectHint, projectFilter, resolveInProject } from '../lib/project-boundary';
import { findUnconfirmed, wordAt } from '../lib/lsp-coverage';
import { dirname, extname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getLspRegistry } from '../lib/lsp-registry.js';

const DEFAULT_MAX_RESULTS = 50;
const MAX_UNCONFIRMED = 20;

interface LspReferencesOutput {
  available: boolean;
  symbol?: string;
  file: string;
  position: { line: number; character: number };
  count: number;
  references: { file: string; line: number; character: number }[];
  truncated: boolean;
  /** True only when the server was ready and no other file mentions the name. */
  complete?: boolean;
  /** `file:line` of files that contain the name but no reference from the server. */
  unconfirmed?: string[];
  hint?: string;
}

function uriToPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.slice(7);
  }
}

function toRelativePath(uri: string, baseDir: string): string {
  const filePath = uriToPath(uri);
  const rel = relative(baseDir, filePath);
  if (rel.startsWith('..') || rel === '') return filePath;
  return './' + rel;
}

const lspReferencesDefinition = tool({
  description:
    'Find all references to a symbol at a position via LSP. `complete: false` means there may be more: check the files in `unconfirmed`.',

  args: {
    file_path: tool.schema.string().describe('Absolute path to file'),
    line: tool.schema
      .number()
      .describe('1-based line number (user-friendly, converted to 0-based for LSP)'),
    character: tool.schema
      .number()
      .optional()
      .default(1)
      .describe('1-based character offset (default: 1)'),
    limit: tool.schema
      .number()
      .optional()
      .default(DEFAULT_MAX_RESULTS)
      .describe('Maximum number of references to return (default: 50)'),
    directory: tool.schema
      .string()
      .optional()
      .describe('Base directory for rendering relative paths (defaults to the project directory).'),
  },

  async execute(args, ctx) {
    const { file_path, line, character = 1, limit = DEFAULT_MAX_RESULTS } = args;
    const validatedMax = Math.max(1, Math.floor(limit)) || DEFAULT_MAX_RESULTS;

    // Convert to 0-based for LSP
    const lspLine = Math.max(0, line - 1);
    const lspChar = Math.max(0, character - 1);

    logDebugEvent('lsp_references.start', { file_path, line, character, lspLine, lspChar });

    const root = ctx.directory ?? process.cwd();
    const requestedDir = (args.directory as string | undefined) ?? root;
    const insideBase = resolveInProject(root, requestedDir);
    // Use the checked form everywhere; the fallback only serves the refusal below.
    const baseDir = insideBase ?? root;
    const absPath = insideBase && resolveInProject(root, file_path, baseDir);
    if (!absPath) {
      const refused = insideBase ? file_path : requestedDir;
      return {
        title: 'LSP References — Outside Project',
        output: JSON.stringify({
          available: false,
          file: file_path,
          position: { line, character },
          count: 0,
          references: [],
          truncated: false,
          hint: outsideProjectHint(refused),
        } satisfies LspReferencesOutput),
        metadata: { file_path, line, character, available: false },
      };
    }

    const registry = getLspRegistry();
    const resolved = registry.resolveServer(absPath, { configRoot: baseDir });

    if (!resolved) {
      const config = registry.findConfig(absPath, baseDir);
      if (!config) {
        return {
          title: 'LSP References — No Server Configured',
          output: JSON.stringify({
            available: false,
            file: file_path,
            position: { line, character },
            count: 0,
            references: [],
            truncated: false,
            hint: `No LSP server configured for this file type. Add a server config for the file extension.`,
          } satisfies LspReferencesOutput),
          metadata: { file_path, line, character, available: false },
        };
      }

      return {
        title: 'LSP References — Server Not Installed',
        output: JSON.stringify({
          available: false,
          file: file_path,
          position: { line, character },
          count: 0,
          references: [],
          truncated: false,
          hint: `LSP server "${config.command[0]}" ${registry.whyUnavailable?.(absPath, baseDir) ?? 'is not installed'}.`,
        } satisfies LspReferencesOutput),
        metadata: { file_path, line, character, available: false },
      };
    }

    const { client, languageId, extensions } = resolved;
    const uri = pathToFileURL(absPath).href;

    // Read file content
    let fileText: string;
    try {
      fileText = await Bun.file(absPath).text();
    } catch {
      return {
        title: 'LSP References — File Read Error',
        output: JSON.stringify({
          available: false,
          file: file_path,
          position: { line, character },
          count: 0,
          references: [],
          truncated: false,
          hint: `Could not read file: ${file_path}`,
        } satisfies LspReferencesOutput),
        metadata: { file_path, line, character, available: false },
      };
    }

    const failure = await client.failure();
    if (failure !== null) {
      return {
        title: 'LSP References — Server Failed',
        output: JSON.stringify({
          available: false,
          file: file_path,
          position: { line, character },
          count: 0,
          references: [],
          truncated: false,
          complete: false,
          hint: `The language server failed to start: ${failure}.`,
        } satisfies LspReferencesOutput),
        metadata: { file_path, line, character, available: false },
      };
    }

    // Ensure document is open (async to wait for LSP handshake)
    await client.openDocument(uri, fileText, languageId);

    // A server that is still loading the project knows only part of it.
    const settled = await client.settle();

    let rawReferences;
    try {
      rawReferences = await client.references(uri, lspLine, lspChar);
    } catch (err: unknown) {
      ctx.abort?.throwIfAborted();
      const reason = err instanceof Error ? err.message : String(err);
      return {
        title: 'LSP References — No Answer',
        output: JSON.stringify({
          available: false,
          file: file_path,
          position: { line, character },
          count: 0,
          references: [],
          truncated: false,
          complete: false,
          hint: `The language server gave no answer (${reason}). This does not mean the symbol is unused.`,
        } satisfies LspReferencesOutput),
        metadata: { file_path, line, character, available: false },
      };
    }
    ctx.abort?.throwIfAborted();

    // The server may know files beyond the project; those are counted, not named.
    const inProject = projectFilter(root);
    const found = rawReferences.filter((loc) => inProject(uriToPath(loc.uri)));
    const outside = rawReferences.length - found.length;
    const truncated = found.length > validatedMax;
    const limited = found.slice(0, validatedMax);

    const references = limited.map((loc) => ({
      file: toRelativePath(loc.uri, baseDir),
      line: loc.range.start.line + 1, // Convert 0-based to 1-based
      character: loc.range.start.character + 1,
    }));

    logDebugEvent('lsp_references.complete', {
      file: file_path,
      position: { line, character },
      total: rawReferences.length,
      returned: references.length,
    });

    const word = wordAt(fileText.split('\n')[lspLine] ?? '', lspChar);
    const coverage = word
      ? await findUnconfirmed(
          root,
          dirname(absPath),
          word,
          extensions ?? [extname(absPath)],
          found.map((loc) => uriToPath(loc.uri))
        )
      : null;

    const output: LspReferencesOutput = {
      available: true,
      file: file_path,
      position: { line, character },
      count: references.length,
      references,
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
    if (truncated) {
      const remaining = found.length - validatedMax;
      hints.push(
        `Only showing ${validatedMax} of ${found.length} references. …and ${remaining} more.`
      );
    }
    if (outside > 0) hints.push(`${outside} references outside the project are not listed.`);
    if (!settled) hints.push('The server was still loading the project; ask again.');
    if (coverage === null) {
      hints.push('Completeness not checked (no name at this position, or not a git checkout).');
    } else {
      const { unconfirmed, skipped } = coverage;
      if (unconfirmed.length > 0) {
        output.unconfirmed = unconfirmed
          .slice(0, MAX_UNCONFIRMED)
          .map(({ path, line }) => `${toRelativePath(pathToFileURL(path).href, baseDir)}:${line}`);
        hints.push(
          `"${word}" also occurs in ${unconfirmed.length} file(s) without a reference from the server; check them (comments, strings or another symbol of that name are possible).`
        );
      }
      if (skipped.length > 0) {
        const names = skipped
          .slice(0, 5)
          .map((path) => toRelativePath(pathToFileURL(path).href, baseDir));
        hints.push(
          `${skipped.length} entries were not searched (large, unreadable, outside or a submodule): ${names.join(', ')}.`
        );
      }
    }
    if (hints.length > 0) output.hint = hints.join(' ');

    return {
      title: 'LSP References',
      output: JSON.stringify(output),
      metadata: {
        file_path,
        line,
        character,
        available: true,
        count: output.count,
        truncated: output.truncated,
      },
    };
  },
});

export const lspReferencesTool = stoppable(lspReferencesDefinition);
