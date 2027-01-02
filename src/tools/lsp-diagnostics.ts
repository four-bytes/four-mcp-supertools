// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { readdirSync, type Dirent } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RegistryLogger } from '../lib/modules/registry';
import { abortable, stoppable } from '../lib/lsp-abort';
import {
  isBelow,
  outsideProjectHint,
  projectFilter,
  resolveInProject,
} from '../lib/project-boundary';
import {
  fromMissingPackage,
  unresolvedPackages,
  type Unresolved,
} from '../lib/php-missing-packages';
import type { Diagnostic, LspClient, WorkspaceDiagnosticReport } from '../lib/lsp-client';
import { getLspRegistry, type LspRegistry, type ServerConfig } from '../lib/lsp-registry.js';

const DEFAULT_MAX_RESULTS = 100;
const MAX_RESULTS_LIMIT = 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
const PUSH_AFTER_PULL_MS = 500;
const PULL_RETRY_MS = 250;
/** How long an empty pushed answer has to stand: findings may follow it. */
const EMPTY_SETTLE_MS = 1000;
const WORKSPACE_SCAN_DEPTH = 3;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'target',
  'vendor',
  'dist',
  'build',
  'out',
  '.venv',
  '__pycache__',
]);

const SEVERITY_LABELS: Record<1 | 2 | 3 | 4, string> = {
  1: 'error',
  2: 'warning',
  3: 'information',
  4: 'hint',
};

export interface LspDiagnosticsItem {
  /** Only present in workspace mode. */
  file?: string;
  line: number;
  character: number;
  severity: string;
  message: string;
  source?: string;
  code?: string;
}

export interface LspDiagnosticsOutput {
  available: boolean;
  scope: 'file' | 'workspace';
  server?: string;
  file: string;
  count: number;
  errors: number;
  warnings: number;
  infos: number;
  hints: number;
  diagnostics: LspDiagnosticsItem[];
  truncated: boolean;
  /** false: the server gave no full answer, so an empty list says nothing. */
  checked?: false;
  hint?: string;
}

interface RawEntry {
  file: string;
  diagnostic: Diagnostic;
}

/**
 * Map a severity name or numeric LSP level onto the minimum level to include.
 * `error` = errors only, `warning` = errors + warnings, `information` =
 * errors + warnings + information, `hint` (or `all`) = everything.
 */
export function parseSeverityFilter(input: string | undefined): 1 | 2 | 3 | 4 {
  const value = (input ?? 'error').trim().toLowerCase();
  switch (value) {
    case 'error':
    case 'errors':
    case '1':
      return 1;
    case 'warning':
    case 'warnings':
    case 'warn':
    case '2':
      return 2;
    case 'information':
    case 'info':
    case 'infos':
    case '3':
      return 3;
    case 'hint':
    case 'hints':
    case '4':
    case 'all':
      return 4;
    default:
      return 1;
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function uriToPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.slice(7);
  }
}

function toRelativePath(uriOrPath: string, baseDir: string): string {
  const filePath = uriToPath(uriOrPath);
  const rel = relative(baseDir, filePath);
  if (rel.startsWith('..') || rel === '') return filePath;
  return './' + rel;
}

function capabilityRecord(client: LspClient): Record<string, unknown> | null {
  const caps = client.capabilities;
  if (!caps || typeof caps !== 'object') return null;
  return caps;
}

function supportsWorkspacePull(client: LspClient): boolean {
  const provider = capabilityRecord(client)?.diagnosticProvider;
  if (!provider || typeof provider !== 'object') return false;
  return (provider as Record<string, unknown>).workspaceDiagnostics === true;
}

function hasPullDiagnostics(client: LspClient): boolean {
  const provider = capabilityRecord(client)?.diagnosticProvider;
  return provider !== undefined && provider !== null && provider !== false;
}

function serverName(config: ServerConfig): string {
  return config.id ?? config.command[0] ?? 'unknown';
}

/** Shallow, deterministic scan for the first file a configured server handles. */
function findProbeFile(baseDir: string, registry: LspRegistry): string | null {
  const extensions = new Set(registry.getConfigs().flatMap((config) => config.extensions));
  const queue: Array<{ dir: string; depth: number }> = [{ dir: baseDir, depth: 0 }];

  for (let index = 0; index < queue.length; index++) {
    const { dir, depth } = queue[index];
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (
          depth < WORKSPACE_SCAN_DEPTH &&
          !entry.name.startsWith('.') &&
          !SKIP_DIRS.has(entry.name)
        ) {
          queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const extension = entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase();
      if (!extensions.has(extension)) continue;

      const file = join(dir, entry.name);
      if (registry.findConfig(file, baseDir)) return file;
    }
  }

  return null;
}

function emptyOutput(
  scope: 'file' | 'workspace',
  file: string,
  hint: string
): { title: string; output: string; metadata: Record<string, unknown> } {
  const output: LspDiagnosticsOutput = {
    available: false,
    scope,
    file,
    count: 0,
    errors: 0,
    warnings: 0,
    infos: 0,
    hints: 0,
    diagnostics: [],
    truncated: false,
    hint,
  };
  return {
    title: 'LSP Diagnostics — Unavailable',
    output: JSON.stringify(output),
    metadata: { scope, file, available: false, count: 0, truncated: false },
  };
}

/**
 * The file a workspace report may be shown for, or null. A server rooted above
 * the project reports beyond it, and messages can quote those files.
 */
function reportFilter(root: string, baseDir: string): (uri: string) => string | null {
  const inProject = projectFilter(root);
  return (uri) => {
    if (!uri.startsWith('file:')) return null;
    let file: string;
    try {
      file = fileURLToPath(uri);
    } catch {
      return null;
    }
    return inProject(file) && isBelow(baseDir, file) ? file : null;
  };
}

function collectWorkspaceReports(
  client: LspClient,
  shown: (uri: string) => string | null
): RawEntry[] {
  const entries: RawEntry[] = [];
  for (const uri of client.openDocuments) {
    const file = shown(uri);
    if (file === null) continue;
    for (const diagnostic of client.getDiagnostics(uri)) {
      entries.push({ file, diagnostic });
    }
  }
  return entries;
}

/**
 * Some servers publish an empty or partial list first and the findings a moment
 * later (intelephense). Only after that, and once they are idle, does a list
 * without a relevant finding stand.
 */
async function lateDiagnostics(
  client: LspClient,
  uri: string,
  first: Diagnostic[],
  relevant: (diagnostic: Diagnostic) => boolean,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Diagnostic[]> {
  const until = Date.now() + Math.min(EMPTY_SETTLE_MS, timeoutMs);
  const limit = Date.now() + timeoutMs;
  let latest = first;
  while (!signal?.aborted && (Date.now() < until || (client.busy && Date.now() < limit))) {
    latest = client.currentDiagnostics(uri) ?? latest;
    if (latest.some(relevant)) break;
    await Bun.sleep(50);
  }
  return latest;
}

export function createLspDiagnosticsTool(options: { logger?: RegistryLogger } = {}) {
  const { logger } = options;

  const definition = tool({
    description:
      'Get diagnostics (errors/warnings/information/hints) for a file or the workspace from the running language server (rust-analyzer, tsserver, gopls, …). Returns compact entries: path:line:col severity code message. Filterable by minimum severity, capped by limit, with counts per severity.',

    args: {
      file_path: tool.schema
        .string()
        .optional()
        .describe(
          'File to inspect (absolute or relative to the project directory). Required unless workspace is true; in workspace mode it narrows the result to that file.'
        ),
      workspace: tool.schema
        .boolean()
        .optional()
        .describe(
          'Return diagnostics for the whole workspace instead of one file (default: false)'
        ),
      severity: tool.schema
        .string()
        .optional()
        .describe(
          'Minimum severity to include: error (default), warning, information, hint/all — numeric 1–4 accepted'
        ),
      limit: tool.schema
        .number()
        .optional()
        .describe('Maximum number of diagnostics to return (default: 100, max: 1000)'),
      timeout_s: tool.schema
        .number()
        .optional()
        .describe('Seconds to wait for the language server (default: 10, clamped 1–120)'),
      directory: tool.schema
        .string()
        .optional()
        .describe(
          'Base directory for relative paths and workspace scanning (defaults to the project directory).'
        ),
    },

    async execute(args, ctx) {
      const root = ctx.directory ?? process.cwd();
      const requestedDir = (args.directory as string | undefined) ?? root;
      const insideBase = resolveInProject(root, requestedDir);
      // Use the checked form everywhere; the fallback only serves the refusal below.
      const baseDir = insideBase ?? root;
      const workspace = args.workspace === true;
      const scope: 'file' | 'workspace' = workspace ? 'workspace' : 'file';
      const severityFilter = parseSeverityFilter(args.severity);
      const maxResults = clamp(args.limit ?? DEFAULT_MAX_RESULTS, 1, MAX_RESULTS_LIMIT);
      const timeoutMs =
        clamp(args.timeout_s ?? DEFAULT_TIMEOUT_MS / 1000, 1, MAX_TIMEOUT_MS / 1000) * 1000;

      const fileInput = args.file_path?.trim();
      if (!workspace && !fileInput) {
        return emptyOutput(scope, baseDir, 'file_path is required unless workspace is true.');
      }

      if (!insideBase) {
        return emptyOutput(scope, requestedDir, outsideProjectHint(requestedDir));
      }
      const fileFilter = fileInput ? resolveInProject(root, fileInput, baseDir) : null;
      if (fileInput && !fileFilter) {
        return emptyOutput(scope, fileInput, outsideProjectHint(fileInput));
      }
      const registry = getLspRegistry();

      // ── Resolve the server ────────────────────────────────────
      let probeFile: string;
      if (workspace) {
        const probe = findProbeFile(baseDir, registry);
        if (!probe) {
          return emptyOutput(
            scope,
            baseDir,
            'No supported source file found in the workspace (no configured LSP extension within depth 3).'
          );
        }
        probeFile = probe;
      } else {
        probeFile = fileFilter as string;
      }

      const resolved = registry.resolveServer(probeFile, { configRoot: baseDir });
      if (!resolved) {
        const config = registry.findConfig(probeFile, baseDir);
        if (!config) {
          return emptyOutput(
            scope,
            workspace ? baseDir : probeFile,
            'No LSP server configured for this file type.'
          );
        }
        return emptyOutput(
          scope,
          workspace ? baseDir : probeFile,
          `LSP server "${config.command[0]}" ${registry.whyUnavailable?.(probeFile, baseDir) ?? 'is not installed'} (${config.installHint ?? 'install it to enable diagnostics'}).`
        );
      }

      const config = registry.findConfig(probeFile, baseDir);
      const server = config ? serverName(config) : undefined;
      const { client, languageId } = resolved;
      logger?.('debug', `lsp_diagnostics start scope=${scope} server=${server ?? 'unknown'}`);

      // ── Collect raw diagnostics ───────────────────────────────
      let unconfirmed = false;
      let unanswered = false;
      let entries: RawEntry[];
      let fallbackHint: string | undefined;

      if (workspace) {
        // Capabilities are only known after the handshake; workspace mode never opens a file.
        await client.waitUntilReady();
        let reports: WorkspaceDiagnosticReport[] | null = null;
        if (supportsWorkspacePull(client)) {
          reports = await client.workspaceDiagnostics(timeoutMs);
        }
        ctx.abort?.throwIfAborted();
        const shown = reportFilter(root, baseDir);
        if (reports) {
          entries = reports.flatMap((report) => {
            const file = shown(report.uri);
            return file === null
              ? []
              : report.diagnostics.map((diagnostic) => ({ file, diagnostic }));
          });
        } else {
          entries = collectWorkspaceReports(client, shown);
          // Cached findings are not a check of the workspace.
          unanswered = true;
          const openCount = new Set(entries.map((entry) => entry.file)).size;
          fallbackHint =
            openCount > 0
              ? `Server does not provide workspace pull diagnostics; showing cached diagnostics for ${openCount} open document(s).`
              : 'Server does not provide workspace pull diagnostics. Run lsp_diagnostics on a file first, then retry.';
        }
      } else {
        const absFile = probeFile;
        let fileText: string;
        try {
          fileText = await Bun.file(absFile).text();
        } catch {
          return emptyOutput(scope, absFile, `Could not read file: ${absFile}`);
        }

        const uri = pathToFileURL(absFile).href;
        const revisionBefore = client.getDiagnosticsRevision(uri);

        await client.openDocument(uri, fileText, languageId);

        // Push diagnostics are preferred when the server publishes them
        // (rust-analyzer's rustc/check results arrive that way). Pull is polled
        // because servers may answer an empty report while analysis is still
        // running (rust-analyzer does); the user's timeout is the budget. A null
        // answer is retried: it can be transient while the server indexes.
        const pushed: { value: Diagnostic[] | null } = { value: null };
        const pushWait = client.waitForDiagnostics(uri, timeoutMs, revisionBefore).then((value) => {
          pushed.value = value;
          return value;
        });

        const pullAdvertised = hasPullDiagnostics(client);
        let pulled: Diagnostic[] = [];
        let pullAnswered = false;
        const pullDeadline = Date.now() + timeoutMs;
        while (pullAdvertised && !ctx.abort?.aborted && Date.now() < pullDeadline) {
          if (pushed.value !== null && pushed.value.length > 0) break;
          const result = await client.documentDiagnostic(
            uri,
            Math.max(1000, Math.min(timeoutMs, 5000))
          );
          pullAnswered ||= result !== null;
          if (result !== null && result.length > 0) {
            pulled = result;
            break;
          }
          await Bun.sleep(Math.min(PULL_RETRY_MS, Math.max(0, pullDeadline - Date.now())));
        }

        ctx.abort?.throwIfAborted();
        if (!pushed.value || pushed.value.length === 0) {
          if (pulled.length > 0) {
            // A short grace lets richer pushed results win without stalling.
            await abortable(Promise.race([pushWait, Bun.sleep(PUSH_AFTER_PULL_MS)]), ctx.abort);
          } else {
            // Nothing pulled: the push notification is the remaining source
            // (and the only one for push-only servers). Honors timeout_ms.
            await abortable(pushWait, ctx.abort);
          }
        }

        const pushedResult = pushed.value;
        let diagnostics = pushedResult && pushedResult.length > 0 ? pushedResult : pulled;
        const relevant = (one: Diagnostic): boolean => one.severity <= severityFilter;
        if (!diagnostics.some(relevant) && client.currentDiagnostics(uri) !== null) {
          diagnostics = await lateDiagnostics(
            client,
            uri,
            diagnostics,
            relevant,
            timeoutMs,
            ctx.abort
          );
          ctx.abort?.throwIfAborted();
        }
        unanswered =
          !diagnostics.length && !pullAnswered && client.currentDiagnostics(uri) === null;

        // Held back as possibly about the text before, and nothing newer came.
        unconfirmed =
          diagnostics.length > 0 && client.currentDiagnostics(uri) === null && !pulled.length;
        entries = diagnostics.map((diagnostic) => ({ file: absFile, diagnostic }));
      }

      // ── Filter, sort, cap ─────────────────────────────────────
      const packages = new Map<string, Unresolved | null>();
      const leftOut = new Set<string>();
      let omitted = 0;
      const filtered = entries.filter((entry) => {
        if (entry.diagnostic.severity > severityFilter) return false;
        if (scope === 'workspace' && fileFilter && resolve(entry.file) !== resolve(fileFilter)) {
          return false;
        }
        if (entry.file.endsWith('.php')) {
          const dir = dirname(entry.file);
          if (!packages.has(dir)) packages.set(dir, unresolvedPackages(entry.file, root));
          const unresolved = packages.get(dir);
          if (unresolved && fromMissingPackage(entry.diagnostic, unresolved)) {
            unresolved.missing.forEach((name) => leftOut.add(name));
            omitted++;
            return false;
          }
        }
        return true;
      });

      filtered.sort((a, b) => {
        const bySeverity = a.diagnostic.severity - b.diagnostic.severity;
        if (bySeverity !== 0) return bySeverity;
        const byFile = a.file.localeCompare(b.file);
        if (byFile !== 0) return byFile;
        const byLine = a.diagnostic.range.start.line - b.diagnostic.range.start.line;
        if (byLine !== 0) return byLine;
        const byCharacter = a.diagnostic.range.start.character - b.diagnostic.range.start.character;
        if (byCharacter !== 0) return byCharacter;
        return a.diagnostic.message.localeCompare(b.diagnostic.message);
      });

      let errors = 0;
      let warnings = 0;
      let infos = 0;
      let hints = 0;
      for (const entry of filtered) {
        switch (entry.diagnostic.severity) {
          case 1:
            errors++;
            break;
          case 2:
            warnings++;
            break;
          case 3:
            infos++;
            break;
          default:
            hints++;
            break;
        }
      }

      // Nothing to show from a server that has not finished is not "clean".
      const unchecked = filtered.length === 0 && (unanswered || client.busy);

      const truncated = filtered.length > maxResults;
      const limited = filtered.slice(0, maxResults);

      const diagnostics: LspDiagnosticsItem[] = limited.map(({ file, diagnostic }) => {
        const item: LspDiagnosticsItem = {
          line: diagnostic.range.start.line + 1,
          character: diagnostic.range.start.character + 1,
          severity: SEVERITY_LABELS[diagnostic.severity],
          message: diagnostic.message,
        };
        if (scope === 'workspace') item.file = toRelativePath(file, baseDir);
        if (diagnostic.source) item.source = diagnostic.source;
        if (diagnostic.code !== undefined) item.code = String(diagnostic.code);
        return item;
      });

      const output: LspDiagnosticsOutput = {
        available: true,
        scope,
        ...(server ? { server } : {}),
        file: workspace ? baseDir : probeFile,
        count: diagnostics.length,
        errors,
        warnings,
        infos,
        hints,
        diagnostics,
        truncated,
        ...(unchecked ? { checked: false as const } : {}),
      };

      const hintParts: string[] = [];
      if (unconfirmed)
        hintParts.push('Unconfirmed: the server may be answering about the text before this one.');
      if (fallbackHint) hintParts.push(fallbackHint);
      if (omitted > 0) {
        const names = [...leftOut].slice(0, 5).join(', ');
        hintParts.push(
          `${omitted} undefined-type messages about framework types are left out: not installed: ${names}.`
        );
      }
      if (unchecked)
        hintParts.push(
          'The server did not answer, or was still working. This is not a clean result: ask again or raise timeout_s.'
        );
      if (truncated) {
        hintParts.push(
          `Showing ${diagnostics.length} of ${filtered.length} diagnostics; raise limit for the rest.`
        );
      } else if (filtered.length === 0 && !unchecked) {
        hintParts.push(
          severityFilter === 4
            ? 'No diagnostics.'
            : `No ${SEVERITY_LABELS[severityFilter]} (or more severe) diagnostics.`
        );
      }
      if (hintParts.length > 0) output.hint = hintParts.join(' ');

      logger?.(
        'debug',
        `lsp_diagnostics complete scope=${scope} count=${diagnostics.length} truncated=${truncated}`
      );

      return {
        title: 'LSP Diagnostics',
        output: JSON.stringify(output),
        metadata: {
          scope,
          file: output.file,
          available: true,
          count: output.count,
          errors,
          warnings,
          infos,
          hints,
          truncated,
          ...(unchecked ? { checked: false } : {}),
        },
      };
    },
  });
  return stoppable(definition);
}
