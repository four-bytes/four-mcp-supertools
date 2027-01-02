// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * LSP Client — JSON-RPC 2.0 over stdio with Content-Length framing.
 * Foundation for Wave S6 (IDE Integration): hover, references, diagnostics.
 */

import { logDebugEvent } from './debug-logger';
import { stripVTControlCharacters } from 'node:util';
import { abortable, currentSignal } from './lsp-abort';
import { CommandRunner } from './lsp-command';

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspTextDocumentEdit {
  textDocument: { uri: string; version?: number | null };
  edits: LspTextEdit[];
}

/** File-operation entries are rejected by the applier (out of scope for rename). */
export interface LspFileOperation {
  kind: string;
  uri?: string;
  oldUri?: string;
  newUri?: string;
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | LspFileOperation>;
}

export type PrepareRenameResult =
  { range: LspRange; placeholder: string } | { defaultBehavior: true };

export interface HoverResult {
  contents: string;
  range?: LspRange;
}

export type ReferenceResult = Array<{
  uri: string;
  range: LspRange;
}>;

export interface Diagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
  code?: string | number;
}

export interface WorkspaceDiagnosticReport {
  uri: string;
  diagnostics: Diagnostic[];
}

export interface LspCodeActionContext {
  diagnostics?: unknown[];
  only?: string[];
  triggerKind?: number;
}

export interface LspCommand {
  title: string;
  command: string;
  arguments?: unknown[];
}

export interface LspCodeAction {
  title: string;
  kind?: string;
  diagnostics?: unknown[];
  edit?: LspWorkspaceEdit;
  command?: LspCommand;
  isPreferred?: boolean;
  disabled?: { reason: string };
  data?: unknown;
}

/** Normalise a `textDocument/codeAction` result: commands become kind-less actions. */
function normalizeCodeActions(result: unknown): LspCodeAction[] {
  if (!Array.isArray(result)) return [];
  const actions: LspCodeAction[] = [];
  for (const entry of result) {
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as Record<string, unknown>;
    if (typeof value.title !== 'string') continue;

    // A plain Command result carries the method name in `command`.
    if (typeof value.command === 'string') {
      actions.push({
        title: value.title,
        command: {
          title: value.title,
          command: value.command,
          ...(Array.isArray(value.arguments) ? { arguments: value.arguments } : {}),
        },
      });
      continue;
    }

    actions.push({
      title: value.title,
      ...(typeof value.kind === 'string' ? { kind: value.kind } : {}),
      ...(value.edit && typeof value.edit === 'object'
        ? { edit: value.edit as LspWorkspaceEdit }
        : {}),
      ...(value.command && typeof value.command === 'object'
        ? { command: value.command as LspCommand }
        : {}),
      ...(value.isPreferred === true ? { isPreferred: true } : {}),
      ...(value.disabled && typeof value.disabled === 'object'
        ? { disabled: value.disabled as { reason: string } }
        : {}),
      ...(value.data !== undefined ? { data: value.data } : {}),
    });
  }
  return actions;
}

/** Normalise one raw `Diagnostic`; `severity` defaults to 1 (Error) per the spec. */
function normalizeDiagnostic(raw: unknown): Diagnostic | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const range = value.range as LspRange | undefined;
  if (!range?.start || typeof range.start.line !== 'number') return null;
  if (typeof value.message !== 'string') return null;

  const rawSeverity = value.severity;
  const severity: Diagnostic['severity'] =
    rawSeverity === 2 || rawSeverity === 3 || rawSeverity === 4 ? rawSeverity : 1;

  const diagnostic: Diagnostic = { range, severity, message: value.message };
  if (typeof value.source === 'string') diagnostic.source = value.source;
  if (typeof value.code === 'string' || typeof value.code === 'number') {
    diagnostic.code = value.code;
  }
  return diagnostic;
}

function normalizeDiagnostics(raw: unknown): Diagnostic[] {
  if (!Array.isArray(raw)) return [];
  const diagnostics: Diagnostic[] = [];
  for (const entry of raw) {
    const diagnostic = normalizeDiagnostic(entry);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  return diagnostics;
}

/**
 * Normalise a `textDocument/diagnostic` result: `{ kind: "full", items }`,
 * a bare array, or `null` for unsupported/`unchanged` reports.
 */
function normalizeDiagnosticReport(raw: unknown): Diagnostic[] | null {
  if (Array.isArray(raw)) return normalizeDiagnostics(raw);
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === 'unchanged') return null;
  if ('items' in value) return normalizeDiagnostics(value.items);
  return null;
}

/** How long an unanswered command keeps the next one waiting. */
const COMMAND_ANSWER_MS = 60_000;

/** Shutdown stays well inside the host's ~3 s exit budget (#214). */
const SHUTDOWN_REQUEST_TIMEOUT_MS = 400;
const SHUTDOWN_EXIT_GRACE_MS = 800;
const SHUTDOWN_TERM_GRACE_MS = 200;
const SHUTDOWN_KILL_GRACE_MS = 200;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

// ────────────────────────────────────────────────────────────────
// LspClient
// ────────────────────────────────────────────────────────────────

/** A process ended by a signal has no exit code. */
function hasExited(proc: ReturnType<typeof Bun.spawn>): boolean {
  return proc.exitCode !== null || (proc.signalCode ?? null) !== null;
}

export class LspClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number | string, PendingRequest>();
  private diagnosticsCache = new Map<string, Diagnostic[]>();
  private commands = new CommandRunner();
  private diagnosticsRevision = new Map<string, number>();
  private diagnosticsWaiters = new Map<string, Set<() => void>>();
  private serverCapabilities: Record<string, unknown> | null = null;
  private buffer = '';
  private readLoopRunning = false;
  private shutdownRequested = false;
  private _initPromise: Promise<unknown> | null = null;
  openDocuments = new Set<string>();
  /** What the server was last given, per URI. */
  private documents = new Map<string, { version: number; text: string }>();
  /** The document version the cached diagnostics belong to. */
  private diagnosticsVersion = new Map<string, number>();
  /** Versions keep counting after a close, so an old answer never looks new. */
  private lastVersion = new Map<string, number>();
  private closed = new Set<string>();
  /** Whether anything was published since the text was last sent. */
  private heard = new Set<string>();
  /** Answers without a version that may still belong to an earlier text. */
  private overdue = new Map<string, number>();
  /** A publish held back as possibly old: shown when nothing else comes, never as checked. */
  private held = new Map<string, Diagnostic[]>();
  private progress = new Set<number | string>();
  private handshakeFailed = false;
  private startError = '';
  private stderrTail = '';
  private stderrReader: { cancel(): Promise<void> } | null = null;
  private stderrRead: Promise<void> = Promise.resolve();
  private initializationOptions: Record<string, unknown> | undefined;
  /** When the handshake ended, and whether the server has reported any work since. */
  private readyAt = 0;
  private reportedWork = false;
  private openedAt = 0;
  /** Work that never ended: later calls do not wait for it in full again. */
  private stalled = false;

  /** Spawn the LSP server process. */
  spawn(
    serverCommand: string[],
    opts?: {
      env?: Record<string, string>;
      rootUri?: string;
      initializationOptions?: Record<string, unknown>;
    }
  ): void {
    if (this.proc) {
      logDebugEvent('lsp.spawn.skip', { reason: 'already-spawned' });
      return;
    }

    try {
      this.proc = Bun.spawn(serverCommand, {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: opts?.env,
      });

      this.readLoopRunning = false;
      this.shutdownRequested = false;
      this.handshakeFailed = false;
      this.startError = '';
      this.stderrTail = '';
      this.stderrRead = this.keepStderr(this.proc.stderr as ReadableStream<Uint8Array>);
      logDebugEvent('lsp.spawn.ok', { command: serverCommand[0], pid: this.proc.pid });
      this.serverCapabilities = null;
      this.initializationOptions = opts?.initializationOptions;
      this.reportedWork = false;
      this.stalled = false;
      this.progress.clear();

      // Begin async LSP handshake (initialize + initialized) — non-blocking
      this._startInit(opts?.rootUri);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('lsp.spawn.error', { command: serverCommand[0], error: msg });
      this.startError = msg;
      this.proc = null;
    }
  }

  /** Drains stderr, so the server never blocks on it, and keeps its last words. */
  private async keepStderr(stream: ReadableStream<Uint8Array> | undefined): Promise<void> {
    if (!stream) return;
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    this.stderrReader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        this.stderrTail = (this.stderrTail + decoder.decode(value, { stream: true })).slice(-2000);
      }
    } catch {
      // The process is gone.
    }
  }

  /**
   * Why the server did not start, in one line. What the server printed is quoted
   * as such and cut down: a checkout can influence it.
   */
  get startFailure(): string {
    const lines = stripVTControlCharacters(this.stderrTail)
      .replace(/[^\P{Cc}\n]/gu, ' ')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const said = lines.findLast((line) => /error|cannot|not found|failed|no such/i.test(line));
    const quoted = (said ?? lines.at(-1))?.slice(0, 200);
    return [this.startError || 'no handshake', quoted && `server output: "${quoted}"`]
      .filter(Boolean)
      .join('; ');
  }

  /** Waits for the handshake; null when the server is usable, else why not. */
  async failure(): Promise<string | null> {
    await this._ensureInitialized();
    if (await this.started()) return null;
    await Promise.race([this.stderrRead, Bun.sleep(200)]);
    return this.startFailure;
  }

  /**
   * Start the LSP handshake asynchronously (initialize + initialized notification).
   * Idempotent — only the first call initiates the handshake.
   */
  private _startInit(rootUri = ''): Promise<unknown> {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const result = await this.initialize(rootUri, 30000);
      this.initialized();
      this.readyAt = Date.now();
      return result;
    })();
    return this._initPromise;
  }

  /** Await this before sending requests to guarantee the LSP handshake is done. */
  private async _ensureInitialized(): Promise<void> {
    // The handshake is shared: an aborted caller stops waiting, it goes on.
    if (this._initPromise) await abortable(this._initPromise, currentSignal());
  }

  /**
   * False when the handshake failed, so the server is of no use. A server that
   * is shut down while starting does not count.
   */
  started(): Promise<boolean> {
    return (this._initPromise ?? Promise.resolve()).then(
      () => !this.handshakeFailed,
      () => this.shutdownRequested
    );
  }

  /** Only what the server advertises is asked for; nothing is known before the handshake. */
  private requireCapability(provider: string, what: string): void {
    if (this.serverCapabilities && !this.serverCapabilities[provider])
      throw new Error(`The language server does not support ${what}.`);
  }

  /** `options.flag` of an advertised provider; true while capabilities are unknown. */
  private offers(provider: string, flag: string): boolean {
    if (!this.serverCapabilities) return true;
    const value = this.serverCapabilities[provider] as Record<string, unknown> | undefined;
    return Boolean(value?.[flag]);
  }

  /** Public handshake barrier — capabilities are populated once this resolves. */
  async waitUntilReady(): Promise<void> {
    await this._ensureInitialized();
  }

  /**
   * Send initialize request. Must be called after spawn.
   * Returns the server capabilities.
   */
  async initialize(rootUri: string, timeout = 30000): Promise<unknown> {
    if (!this.proc) {
      logDebugEvent('lsp.initialize.skip', { reason: 'no-process' });
      return {};
    }

    this.startReadLoop();

    const params = {
      processId: process.pid,
      rootUri,
      initializationOptions: this.initializationOptions,
      capabilities: {
        window: { workDoneProgress: true },
        workspace: {
          applyEdit: true,
          workspaceEdit: { documentChanges: true },
        },
        textDocument: {
          hover: { contentFormat: ['markdown', 'plaintext'] },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          implementation: { linkSupport: false },
          publishDiagnostics: { versionSupport: true },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: {
                valueSet: [
                  '',
                  'quickfix',
                  'refactor',
                  'refactor.extract',
                  'refactor.inline',
                  'refactor.rewrite',
                  'source',
                  'source.organizeImports',
                  'source.fixAll',
                ],
              },
            },
            dataSupport: true,
            resolveSupport: { properties: ['edit'] },
            isPreferredSupport: true,
            disabledSupport: true,
          },
        },
      },
    };

    try {
      const result = await this.request<unknown>('initialize', params, timeout);
      if (result && typeof result === 'object') {
        const capabilities = (result as Record<string, unknown>).capabilities;
        if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
          this.serverCapabilities = capabilities as Record<string, unknown>;
        }
      }
      logDebugEvent('lsp.initialize.ok', { rootUri });
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('lsp.initialize.error', { rootUri, error: msg });
      this.handshakeFailed = !this.shutdownRequested;
      this.startError = msg;
      return {};
    }
  }

  /** Send initialized notification (must follow initialize). */
  initialized(): void {
    this.notify('initialized', {});
    logDebugEvent('lsp.initialized', {});
  }

  /**
   * Give the server the current text of a document: didOpen the first time,
   * didChange with the next version when the text differs. Returns the version
   * that answers have to belong to.
   */
  async openDocument(uri: string, text: string, languageId: string): Promise<number> {
    // Ensure LSP handshake is complete before sending didOpen
    await this._ensureInitialized();
    const known = this.documents.get(uri);
    if (known?.text === text) return known.version;
    const version = (this.lastVersion.get(uri) ?? 0) + 1;
    // Nothing heard about the text before: its answer may still be on the way.
    // Nor after a close, which many servers answer with an empty list.
    // Counted: several texts sent in a row may each still be answered.
    if (version > 1 && (this.closed.has(uri) || !this.heard.has(uri)))
      this.overdue.set(uri, (this.overdue.get(uri) ?? 0) + 1);
    this.held.delete(uri);
    this.heard.delete(uri);
    this.closed.delete(uri);
    this.lastVersion.set(uri, version);
    this.documents.set(uri, { version, text });
    this.diagnosticsVersion.delete(uri);
    if (known) {
      this.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    } else {
      this.openDocuments.add(uri);
      this.openedAt = Date.now();
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version, text },
      });
    }
    logDebugEvent(known ? 'lsp.didChange' : 'lsp.didOpen', { uri, languageId, version });
    return version;
  }

  /** Forget a document that was deleted or moved. */
  closeDocument(uri: string): void {
    if (!this.documents.delete(uri)) return;
    this.openDocuments.delete(uri);
    this.closed.add(uri);
    this.diagnosticsCache.delete(uri);
    this.diagnosticsVersion.delete(uri);
    this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  /** The version last handed to the server, 0 when the document is not open. */
  documentVersion(uri: string): number {
    return this.documents.get(uri)?.version ?? 0;
  }

  /** What was held back for the current text: it may be the only answer the server gives. */
  heldDiagnostics(uri: string): Diagnostic[] {
    return this.held.get(uri) ?? [];
  }

  /** Pushed diagnostics for the current version, null while there are none. */
  currentDiagnostics(uri: string): Diagnostic[] | null {
    if (this.diagnosticsVersion.get(uri) !== this.documentVersion(uri)) return null;
    return this.getDiagnostics(uri);
  }

  /** URIs the server has published diagnostics for. */
  diagnosedUris(): string[] {
    return [...this.diagnosticsCache.keys()];
  }

  /** True while the server reports work in progress, such as indexing. */
  get busy(): boolean {
    return this.progress.size > 0;
  }

  /**
   * Wait until the server has no work in progress, such as loading the project.
   * A server that just started or got a new document gets a moment to announce
   * that work. False when it is still busy after `max` ms, or gone.
   */
  async settle(max = 60000, grace = 1000): Promise<boolean> {
    await this._ensureInitialized();
    const deadline = Date.now() + (this.stalled ? Math.min(max, 2000) : max);
    const announceBy = Math.max(this.reportedWork ? 0 : this.readyAt + grace, this.openedAt + 300);
    while (this.isRunning && (this.busy || Date.now() < announceBy)) {
      if (Date.now() >= deadline) {
        this.stalled = true;
        return false;
      }
      await abortable(Bun.sleep(50), currentSignal());
    }
    return this.isRunning;
  }

  // ── LSP API Methods ────────────────────────────────────────

  /**
   * Request hover information at a position.
   * Returns empty result on timeout/error.
   */
  async hover(
    uri: string,
    line: number,
    character: number,
    timeout = 10000
  ): Promise<HoverResult | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();
    this.requireCapability('hoverProvider', 'hover');

    try {
      const result = await this.request<{ contents: unknown; range?: LspRange }>(
        'textDocument/hover',
        { textDocument: { uri }, position: { line, character } },
        timeout
      );

      if (!result) return null;

      let contents = '';
      if (typeof result.contents === 'string') {
        contents = result.contents;
      } else if (
        result.contents &&
        typeof result.contents === 'object' &&
        'value' in (result.contents as Record<string, unknown>)
      ) {
        contents = String((result.contents as Record<string, unknown>).value);
      } else if (result.contents) {
        contents = String(result.contents);
      }

      return { contents, range: result.range };
    } catch {
      return null;
    }
  }

  /**
   * Request references at a position. Throws on timeout or error: an empty list
   * would read as "not used anywhere".
   */
  async references(
    uri: string,
    line: number,
    character: number,
    timeout = 30000
  ): Promise<ReferenceResult> {
    if (!this.proc) throw new Error('LSP server not running');
    await this._ensureInitialized();
    this.requireCapability('referencesProvider', 'finding references');

    const result = await this.request<Array<{ uri: string; range: LspRange }>>(
      'textDocument/references',
      {
        textDocument: { uri },
        position: { line, character },
        context: { includeDeclaration: true },
      },
      timeout
    );
    return result ?? [];
  }

  /** Implementations of the symbol at a position; null when the server cannot tell. */
  async implementations(
    uri: string,
    line: number,
    character: number,
    timeout = 20000
  ): Promise<ReferenceResult | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();
    if (!this.serverCapabilities?.['implementationProvider']) return null;

    try {
      const result = await this.request<ReferenceResult | ReferenceResult[number] | null>(
        'textDocument/implementation',
        { textDocument: { uri }, position: { line, character } },
        timeout
      );
      if (!result) return [];
      return Array.isArray(result) ? result : [result];
    } catch {
      return null;
    }
  }

  /**
   * Ask the server whether a symbol can be renamed at a position.
   * Returns null only for a real null/error response. `{ defaultBehavior: true }`
   * means the server allows the rename and the client may use its default
   * behaviour; it is not "cannot rename".
   */
  async prepareRename(
    uri: string,
    line: number,
    character: number,
    timeout = 10000
  ): Promise<PrepareRenameResult | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();
    this.requireCapability('renameProvider', 'rename');
    if (!this.offers('renameProvider', 'prepareProvider')) return { defaultBehavior: true };

    try {
      const result = await this.request<unknown>(
        'textDocument/prepareRename',
        { textDocument: { uri }, position: { line, character } },
        timeout
      );

      if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
      const value = result as Record<string, unknown>;

      // `{ defaultBehavior: true }` allows the rename without a server range.
      if ('defaultBehavior' in value) return { defaultBehavior: true };

      if ('range' in value && value.range && typeof value.range === 'object') {
        return {
          range: value.range as LspRange,
          placeholder: typeof value.placeholder === 'string' ? value.placeholder : '',
        };
      }

      // A bare Range is also a valid response.
      if ('start' in value && 'end' in value) {
        return { range: result as LspRange, placeholder: '' };
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Request a single rename and return the server's WorkspaceEdit.
   * Unlike hover/references, errors are NOT swallowed: a rename failure is the
   * caller's answer and must be distinguishable from "cannot rename here".
   * Returns null only for an empty/null result.
   */
  async rename(
    uri: string,
    line: number,
    character: number,
    newName: string,
    timeout = 10000
  ): Promise<LspWorkspaceEdit | null> {
    if (!this.proc) {
      throw new Error('LSP server not running');
    }
    await this._ensureInitialized();
    this.requireCapability('renameProvider', 'rename');

    const result = await this.request<LspWorkspaceEdit | null>(
      'textDocument/rename',
      { textDocument: { uri }, position: { line, character }, newName },
      timeout
    );

    return result ?? null;
  }

  /**
   * Request code actions for a range. Returns an empty array on timeout/error.
   * Both literal `CodeAction`s and plain `Command`s are normalised.
   */
  async codeAction(
    uri: string,
    range: LspRange,
    context: LspCodeActionContext = {},
    timeout = 10000
  ): Promise<LspCodeAction[]> {
    if (!this.proc) return [];
    await this._ensureInitialized();
    this.requireCapability('codeActionProvider', 'code actions');

    try {
      const result = await this.request<unknown>(
        'textDocument/codeAction',
        {
          textDocument: { uri },
          range,
          context: {
            diagnostics: context.diagnostics ?? [],
            ...(context.only ? { only: context.only } : {}),
            triggerKind: context.triggerKind ?? 1,
          },
        },
        timeout
      );
      return normalizeCodeActions(result);
    } catch {
      return [];
    }
  }

  /**
   * Resolve a code action's deferred payload (typically its `edit`).
   * Returns null when the server cannot resolve it.
   */
  async resolveCodeAction(action: LspCodeAction, timeout = 10000): Promise<LspCodeAction | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();
    if (!this.offers('codeActionProvider', 'resolveProvider')) return null;

    try {
      const result = await this.request<unknown>('codeAction/resolve', action, timeout);
      return normalizeCodeActions([result])[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Execute a server command and return the edits it pushed through
   * `workspace/applyEdit`. Errors are NOT swallowed: the caller must know
   * whether the action ran.
   */
  async executeCommand(
    command: string,
    args?: unknown[],
    timeout = 10000
  ): Promise<LspWorkspaceEdit[]> {
    if (!this.proc) throw new Error('LSP server not running');
    await this._ensureInitialized();
    this.requireCapability('executeCommandProvider', 'commands');
    return this.commands.run(
      () => {
        const id = this.nextId;
        const response = this.request<unknown>(
          'workspace/executeCommand',
          { command, arguments: args ?? [] },
          Math.max(timeout, COMMAND_ANSWER_MS)
        );
        return { response, cancel: () => this.notify('$/cancelRequest', { id }) };
      },
      currentSignal(),
      timeout
    );
  }

  /**
   * Get diagnostics for a URI from the cache (populated by publishDiagnostics).
   */
  getDiagnostics(uri: string): Diagnostic[] {
    return this.diagnosticsCache.get(uri) ?? [];
  }

  /** Number of `publishDiagnostics` notifications received for a URI. */
  getDiagnosticsRevision(uri: string): number {
    return this.diagnosticsRevision.get(uri) ?? 0;
  }

  /** Server capabilities from the initialize response (null before the handshake). */
  get capabilities(): Record<string, unknown> | null {
    return this.serverCapabilities;
  }

  /**
   * Wait for the next `publishDiagnostics` notification for a URI (push
   * diagnostics). Resolves immediately when the cache already advanced past
   * `since`, otherwise with the cache at timeout.
   */
  waitForDiagnostics(uri: string, timeout = 10000, since = 0): Promise<Diagnostic[]> {
    if (!this.proc || this.getDiagnosticsRevision(uri) > since) {
      return Promise.resolve(this.currentDiagnostics(uri) ?? this.heldDiagnostics(uri));
    }

    return new Promise<Diagnostic[]>((resolvePromise) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        const waiters = this.diagnosticsWaiters.get(uri);
        if (waiters) {
          waiters.delete(finish);
          if (waiters.size === 0) this.diagnosticsWaiters.delete(uri);
        }
        // Never what was said about an earlier text.
        resolvePromise(this.currentDiagnostics(uri) ?? this.heldDiagnostics(uri));
      };

      timer = setTimeout(finish, timeout);
      (timer as { unref?: () => void }).unref?.();

      let waiters = this.diagnosticsWaiters.get(uri);
      if (!waiters) {
        waiters = new Set();
        this.diagnosticsWaiters.set(uri, waiters);
      }
      waiters.add(finish);
    });
  }

  /**
   * Pull diagnostics (`textDocument/diagnostic`, LSP 3.17).
   * Returns null when the server does not support pull diagnostics or errors.
   */
  async documentDiagnostic(uri: string, timeout = 15000): Promise<Diagnostic[] | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();

    try {
      const result = await this.request<unknown>(
        'textDocument/diagnostic',
        { textDocument: { uri } },
        timeout
      );
      return normalizeDiagnosticReport(result);
    } catch {
      return null;
    }
  }

  /**
   * Pull workspace diagnostics (`workspace/diagnostic`, LSP 3.17).
   * Returns null when unsupported; `unchanged` reports are skipped.
   */
  async workspaceDiagnostics(timeout = 20000): Promise<WorkspaceDiagnosticReport[] | null> {
    if (!this.proc) return null;
    await this._ensureInitialized();

    try {
      const result = await this.request<unknown>(
        'workspace/diagnostic',
        { previousResultIds: [] },
        timeout
      );
      if (!result || typeof result !== 'object') return null;
      const items = (result as Record<string, unknown>).items;
      if (!Array.isArray(items)) return null;

      const reports: WorkspaceDiagnosticReport[] = [];
      for (const entry of items) {
        if (!entry || typeof entry !== 'object') continue;
        const value = entry as Record<string, unknown>;
        if (typeof value.uri !== 'string') continue;
        if (value.kind === 'unchanged') continue;
        reports.push({ uri: value.uri, diagnostics: normalizeDiagnostics(value.items) });
      }
      return reports;
    } catch {
      return null;
    }
  }

  /**
   * Request document symbols.
   * Returns empty array on timeout/error.
   */
  async documentSymbol(uri: string, timeout = 10000): Promise<unknown[]> {
    if (!this.proc) return [];
    await this._ensureInitialized();
    this.requireCapability('documentSymbolProvider', 'document symbols');

    try {
      return await this.documentSymbolOrThrow(uri, timeout);
    } catch {
      return [];
    }
  }

  /** Like `documentSymbol`, for a caller to whom "no answer" is not "nothing declared". */
  async documentSymbolOrThrow(uri: string, timeout = 10000): Promise<unknown[]> {
    if (!this.proc) throw new Error('LSP server not running');
    await this._ensureInitialized();
    this.requireCapability('documentSymbolProvider', 'document symbols');

    const result = await this.request<unknown[]>(
      'textDocument/documentSymbol',
      { textDocument: { uri } },
      timeout
    );
    return result ?? [];
  }

  // ── Shutdown ───────────────────────────────────────────────

  /** Wait up to `ms` for `proc` to exit; already gone counts as exited. */
  private async waitForExit(proc: ReturnType<typeof Bun.spawn>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        proc.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      // The process may already be gone.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Graceful shutdown: shutdown request → exit notification → wait → signal → kill. */
  async shutdown(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;

    this.shutdownRequested = true;

    try {
      await this.request<null>('shutdown', null, SHUTDOWN_REQUEST_TIMEOUT_MS);
    } catch {
      // Shutdown may fail or time out, continue with exit
    }

    this.notify('exit', null);
    await this.waitForExit(proc, SHUTDOWN_EXIT_GRACE_MS);

    if (!hasExited(proc)) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Process may already be dead
      }
      await this.waitForExit(proc, SHUTDOWN_TERM_GRACE_MS);
    }
    if (!hasExited(proc)) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Process may already be dead
      }
      await this.waitForExit(proc, SHUTDOWN_KILL_GRACE_MS);
    }

    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('LSP client shutting down'));
    }
    this.pending.clear();
    // A child of the server may still hold the pipe open.
    void this.stderrReader?.cancel().catch(() => {});
    this.proc = null;
    this._initPromise = null;
    logDebugEvent('lsp.shutdown', {});
    this.serverCapabilities = null;
  }

  /** Check if the client has an active process. */
  get isRunning(): boolean {
    return this.proc !== null && !this.proc.killed && !hasExited(this.proc);
  }

  // ── JSON-RPC Communication ─────────────────────────────────

  /**
   * Send a JSON-RPC 2.0 request and wait for the matching response.
   */
  private request<T>(method: string, params: unknown, timeout: number): Promise<T> {
    // Start and stop are shared; a command is stopped by its runner.
    const unbound = ['initialize', 'shutdown', 'workspace/executeCommand'].includes(method);
    const signal = unbound ? undefined : currentSignal();
    if (signal?.aborted) return Promise.reject(signal.reason as Error);

    let cancel = (): void => {};
    const response = new Promise<T>((resolve, reject) => {
      if (!this.proc || this.proc.killed) {
        reject(new Error('LSP server not running'));
        return;
      }

      const id = this.nextId++;
      const message: JsonRpcMessage = {
        jsonrpc: '2.0',
        id,
        method,
        params,
      };

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request timeout: ${method} (id=${id})`));
      }, timeout);

      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });

      try {
        this.sendMessage(message);
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pending.delete(id);
        const msg = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to send request: ${msg}`));
      }

      cancel = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        this.notify('$/cancelRequest', { id });
      };
    });
    return abortable(response, signal, () => cancel());
  }

  /**
   * Send a JSON-RPC 2.0 notification (no response expected).
   */
  private notify(method: string, params: unknown): void {
    if (!this.proc || this.proc.killed) return;

    const message: JsonRpcMessage = {
      jsonrpc: '2.0',
      method,
      params,
    };

    try {
      this.sendMessage(message);
    } catch {
      // Notifications are fire-and-forget
    }
  }

  /**
   * Write a JSON-RPC message to stdin with Content-Length framing.
   */
  private sendMessage(message: JsonRpcMessage): void {
    if (!this.proc?.stdin) return;

    const json = JSON.stringify(message);
    const content = `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.proc.stdin as any).write(content);
  }

  // ── Read Loop ──────────────────────────────────────────────

  /**
   * Start the stdout read loop. Idempotent — only starts once.
   */
  private startReadLoop(): void {
    if (this.readLoopRunning) return;
    if (!this.proc?.stdout) return;

    this.readLoopRunning = true;
    this.readLoop().catch((err: unknown) => {
      logDebugEvent('lsp.readloop.error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Continuously read stdout and parse Content-Length-delimited JSON messages.
   */
  private async readLoop(): Promise<void> {
    if (!this.proc?.stdout) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reader = (this.proc.stdout as any).getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        this.buffer += new TextDecoder().decode(value);

        // Parse all complete messages in the buffer
        this.parseBuffer();
      }
    } catch (err: unknown) {
      if (!this.shutdownRequested) {
        logDebugEvent('lsp.readloop.exception', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      reader.releaseLock();
      // Fail in-flight requests fast instead of waiting for their timeouts.
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('LSP server exited'));
      }
      this.pending.clear();
      // Clear lifecycle state so isRunning reflects reality
      this.proc = null;
      this._initPromise = null;
      this.serverCapabilities = null;
    }
  }

  /**
   * Parse complete JSON-RPC messages from the buffer.
   * Messages are framed by Content-Length headers.
   */
  private parseBuffer(): void {
    while (this.buffer.length > 0) {
      // Match Content-Length header line only
      const headerMatch = this.buffer.match(/^Content-Length: (\d+)\r\n/);
      if (!headerMatch) {
        // No Content-Length header yet — skip any non-header bytes at the start
        const nextHeader = this.buffer.search(/Content-Length:/);
        if (nextHeader > 0) {
          this.buffer = this.buffer.slice(nextHeader);
          continue;
        }
        break;
      }

      const contentLength = parseInt(headerMatch[1], 10);

      // Find end of headers (double CRLF)
      const bodyStart = this.buffer.indexOf('\r\n\r\n');
      if (bodyStart === -1) break;

      // Check if we have the full content
      if (this.buffer.length < bodyStart + 4 + contentLength) {
        break;
      }

      const content = this.buffer.slice(bodyStart + 4, bodyStart + 4 + contentLength);
      this.buffer = this.buffer.slice(bodyStart + 4 + contentLength);

      try {
        const message: JsonRpcMessage = JSON.parse(content);
        this.dispatchMessage(message);
      } catch {
        logDebugEvent('lsp.parse.error', { content: content.slice(0, 200) });
        // Continue — skip malformed messages
      }
    }
  }

  /**
   * Dispatch a parsed JSON-RPC message to the appropriate handler.
   */
  private dispatchMessage(message: JsonRpcMessage): void {
    // Handle responses (result or error with matching id)
    if (message.id !== undefined && message.id !== null) {
      if ('result' in message || 'error' in message) {
        const pending = this.pending.get(message.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(message.id);

          if (message.error) {
            pending.reject(new Error(`LSP error ${message.error.code}: ${message.error.message}`));
          } else {
            pending.resolve(message.result);
          }
        }
        return;
      }
    }

    // Handle server-initiated requests
    if (message.method && message.id !== undefined && message.id !== null) {
      logDebugEvent('lsp.server-request', { method: message.method });
      // Code actions executed as commands edit files through `workspace/applyEdit`.
      if (message.method === 'workspace/applyEdit') {
        const params = message.params as { edit?: LspWorkspaceEdit } | undefined;
        const applied = params?.edit ? this.commands.accept(params.edit) : false;
        try {
          this.sendMessage({
            jsonrpc: '2.0',
            id: message.id,
            result: { applied },
          });
        } catch {
          // Best effort
        }
        return;
      }

      if (message.method === 'window/workDoneProgress/create') {
        this.sendMessage({ jsonrpc: '2.0', id: message.id, result: null });
        return;
      }

      if (this.proc) {
        const errorResponse: JsonRpcMessage = {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        };
        try {
          this.sendMessage(errorResponse);
        } catch {
          // Best effort
        }
      }
      return;
    }

    // Handle notifications
    if (message.method) {
      this.handleNotification(message.method, message.params);
    }
  }

  /**
   * Handle incoming notifications from the server.
   */
  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case '$/progress': {
        const p = params as { token?: number | string; value?: { kind?: string } };
        if (p?.token === undefined) break;
        if (p.value?.kind === 'begin') {
          this.progress.add(p.token);
          this.reportedWork = true;
        }
        if (p.value?.kind === 'end') this.progress.delete(p.token);
        if (this.progress.size === 0) this.stalled = false;
        break;
      }
      case 'textDocument/publishDiagnostics': {
        const p = params as {
          uri: string;
          version?: number;
          diagnostics: Array<{
            range: LspRange;
            severity?: 1 | 2 | 3 | 4;
            message: string;
            source?: string;
          }>;
        };
        if (p?.uri) {
          const current = this.documentVersion(p.uri);
          // A late answer about another text must not replace the current one,
          // nor bring a closed document back.
          if (this.closed.has(p.uri)) break;
          if (typeof p.version === 'number') {
            if (current && p.version !== current) break;
          } else if (this.overdue.has(p.uri)) {
            const left = this.overdue.get(p.uri)! - 1;
            if (left > 0) this.overdue.set(p.uri, left);
            else this.overdue.delete(p.uri);
            this.held.set(p.uri, normalizeDiagnostics(p.diagnostics));
            break;
          }
          if (typeof p.version === 'number') this.overdue.delete(p.uri);
          this.held.delete(p.uri);
          this.heard.add(p.uri);
          this.diagnosticsVersion.set(p.uri, current);
          this.diagnosticsCache.set(p.uri, normalizeDiagnostics(p.diagnostics));
          this.diagnosticsRevision.set(p.uri, this.getDiagnosticsRevision(p.uri) + 1);
          const waiters = this.diagnosticsWaiters.get(p.uri);
          if (waiters) {
            for (const notify of [...waiters]) notify();
          }
        }
        break;
      }
      case 'window/logMessage': {
        const p = params as { type: number; message: string };
        logDebugEvent('lsp.logMessage', { type: p?.type, message: p?.message });
        break;
      }
      case 'window/showMessage': {
        const p = params as { type: number; message: string };
        logDebugEvent('lsp.showMessage', { type: p?.type, message: p?.message });
        break;
      }
      default:
        // Unknown notification — silently ignore
        break;
    }
  }
}
