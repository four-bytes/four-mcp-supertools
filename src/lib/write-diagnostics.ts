// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * What the language servers say about the files a tool just wrote, as text to
 * append to its result (#142). The write has happened: nothing here may fail it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ToolContext, ToolResult } from '@opencode-ai/plugin';
import { collectDiagnostics, type Collected, type DocumentCheck } from './lsp-collect';
import type { Diagnostic, LspClient } from './lsp-client';
import { getLspRegistry, type LspRegistry } from './lsp-registry';
import { resolveInProject } from './project-boundary';
import { loadSupertoolsConfig } from './framework/config';

const MAX_PER_FILE = 10;
// A bulk edit must not open the whole project in the servers.
const MAX_FILES = 20;
/** A write waits no longer than this for the servers. */
const WAIT_MS = 2000;

const UNCHECKED: Record<Exclude<DocumentCheck['state'], 'checked' | 'pulled'>, string> = {
  unconfirmed: 'unconfirmed, the server may mean the text before',
  indexing: 'diagnostics still pending, the server is indexing',
  timeout: 'diagnostics still pending',
  unavailable: 'server stopped, not checked',
};

const errors = (list: Diagnostic[]): Diagnostic[] => list.filter((d) => d.severity === 1);

function lines(list: Diagnostic[]): string[] {
  const shown = list
    .slice(0, MAX_PER_FILE)
    .map((d) => `    ${d.range.start.line + 1}:${d.range.start.character + 1} ${d.message}`);
  if (list.length > MAX_PER_FILE) shown.push(`    … ${list.length - MAX_PER_FILE} more`);
  return shown;
}

export function renderDiagnostics(collected: Collected, root: string): string {
  const name = (uri: string): string => relative(root, fileURLToPath(uri));
  const out = ['', 'Diagnostics after the write (errors only):'];
  for (const file of collected.files) {
    const found = errors(file.diagnostics);
    const count = found.length ? `${found.length} error${found.length > 1 ? 's' : ''}` : '';
    if (file.state === 'checked') out.push(`  ${name(file.uri)}: ${count || 'no errors'}`);
    else if (file.state === 'pulled')
      out.push(`  ${name(file.uri)}: ${count || 'no errors in the answer, not confirmed'}`);
    else
      out.push(`  ${name(file.uri)}: ${[count, UNCHECKED[file.state]].filter(Boolean).join(', ')}`);
    out.push(...lines(found));
  }
  if (collected.others.length) {
    out.push('Unchanged files with errors:');
    for (const other of collected.others) {
      out.push(`  ${name(other.uri)}:`, ...lines(other.diagnostics));
    }
    if (collected.othersOmitted) out.push(`  … ${collected.othersOmitted} more files`);
  }
  return out.join('\n');
}

const gone = (uri: string): boolean => uri.startsWith('file:') && !existsSync(fileURLToPath(uri));

/** Files removed by any program since the server was given them would keep their errors. */
function closeRemoved(clients: Set<LspClient>): void {
  for (const client of clients)
    for (const uri of [...(client.openDocuments ?? [])]) if (gone(uri)) client.closeDocument(uri);
}

/**
 * For tools whose result is JSON: adds `diagnostics` when the call has written files.
 */
export async function addDiagnostics(
  result: ToolResult,
  context: Partial<ToolContext> | undefined,
  registry?: Pick<LspRegistry, 'resolveServer'>
): Promise<ToolResult> {
  if (typeof result === 'string') return result;
  try {
    const payload = JSON.parse(result.output) as {
      applied?: boolean;
      dryRun?: boolean;
      files?: Array<{ path: string }>;
    };
    if (payload.applied !== true || payload.dryRun === true || !payload.files) return result;
    const paths = payload.files.map((file) => file.path);
    const diagnostics = (await diagnosticsAfterWrite(paths, context, registry)).trim();
    if (!diagnostics) return result;
    return { ...result, output: JSON.stringify({ ...payload, diagnostics }, null, 2) };
  } catch {
    return result;
  }
}

/**
 * '' when there is nothing to say: no project, the `lsp` module excluded, or no
 * installed server for any of the files.
 */
export async function diagnosticsAfterWrite(
  paths: string[],
  context: Partial<ToolContext> | undefined,
  registry: Pick<LspRegistry, 'resolveServer'> = getLspRegistry()
): Promise<string> {
  const root = context?.directory;
  if (!root || context.abort?.aborted) return '';
  try {
    const config = loadSupertoolsConfig(root);
    if (config.ok && config.config.modules.exclude.includes('lsp')) return '';

    const written = [...new Set(paths)];
    const changed = written.slice(0, MAX_FILES).flatMap((path) => {
      const inside = resolveInProject(root, path);
      const server = inside ? registry.resolveServer(inside, { configRoot: root }) : null;
      if (!inside || !server) return [];
      const text = readFileSync(inside, 'utf-8');
      return [{ uri: pathToFileURL(inside).href, text, ...server }];
    });
    if (!changed.length) return '';
    closeRemoved(new Set(changed.map((one) => one.client)));
    const collected = await collectDiagnostics(changed, {
      signal: context.abort,
      timeoutMs: WAIT_MS,
      takePull: true,
    });
    if (context.abort?.aborted) return '';
    collected.others = collected.others.filter((other) => !gone(other.uri));
    const omitted = written.length - MAX_FILES;
    const rest = omitted > 0 ? `\n  … ${omitted} more written files not checked` : '';
    return `\n${renderDiagnostics(collected, root)}${rest}`;
  } catch {
    return '';
  }
}
