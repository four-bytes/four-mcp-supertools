// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLspDiagnosticsTool } from '../src/tools/lsp-diagnostics';
import { resetLspRegistry } from '../src/lib/lsp-registry';

const lspDiagnosticsTool = createLspDiagnosticsTool();

// ────────────────────────────────────────────────────────────────
// Mock LSP server — push diagnostics on didOpen, pull on demand
// ────────────────────────────────────────────────────────────────

const MOCK_SERVER = `
const { stdin, stdout } = process;
const PULL = __PULL__;
let buffer = '';
stdin.setEncoding('utf-8');
stdin.on('data', (chunk) => { buffer += chunk; parseBuffer(); });

function parseBuffer() {
  while (buffer.length > 0) {
    const match = buffer.match(/^Content-Length: (\\d+)\\r\\n\\r\\n/);
    if (!match || match.index === undefined) {
      const next = buffer.search(/Content-Length:/);
      if (next > 0) { buffer = buffer.slice(next); continue; }
      break;
    }
    const len = parseInt(match[1], 10);
    const headerEnd = match.index + match[0].length;
    if (buffer.length < headerEnd + len) break;
    const content = buffer.slice(headerEnd, headerEnd + len);
    buffer = buffer.slice(headerEnd + len);
    try { handleMessage(JSON.parse(content)); } catch (_err) { /* test cleanup */ }
  }
}

function send(msg) {
  const json = JSON.stringify(msg);
  stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}

function handleMessage(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: __CAPS__ } });
  } else if (msg.method === 'textDocument/didOpen') {
    const uri = msg.params.textDocument.uri;
    if (__LATE__) {
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: uri, diagnostics: __EARLY__ } });
    }
    if (__BUSY__) {
      send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'index', value: { kind: 'begin', title: 'indexing' } } });
    }
    if (__SILENT__) return;
    setTimeout(function () {
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: uri, diagnostics: __ITEMS__ },
      });
    }, __LATE__ ? 200 : 5);
  } else if (msg.method === 'textDocument/diagnostic') {
    if (!PULL) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'full', items: __ITEMS__ } });
    }
  } else if (msg.method === 'workspace/diagnostic') {
    send({ jsonrpc: '2.0', id: msg.id, result: { items: __WORKSPACE__ } });
  } else if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
  } else if (msg.method === 'exit') {
    process.exit(0);
  }
}
`;

const ITEMS = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    severity: 1,
    code: 'E0001',
    source: 'mock',
    message: 'first error',
  },
  {
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
    severity: 2,
    message: 'a warning',
  },
  {
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } },
    severity: 3,
    message: 'an info',
  },
  {
    range: { start: { line: 3, character: 1 }, end: { line: 3, character: 6 } },
    severity: 4,
    message: 'a hint',
  },
  {
    range: { start: { line: 4, character: 0 }, end: { line: 4, character: 3 } },
    severity: 1,
    code: 99,
    message: 'second error',
  },
];

const PULL_CAPS = {
  diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: true },
};

interface MockOptions {
  capabilities: unknown;
  items: unknown[];
  workspace?: unknown[];
  /** An empty list first, the items later. */
  late?: boolean;
  early?: unknown[];
  busy?: boolean;
  silent?: boolean;
}

function buildScript(options: MockOptions): string {
  const caps = options.capabilities as Record<string, unknown> | null | undefined;
  const pull = Boolean(caps?.diagnosticProvider);
  return MOCK_SERVER.replaceAll('__PULL__', String(pull))
    .replaceAll('__LATE__', String(Boolean(options.late)))
    .replaceAll('__SILENT__', String(Boolean(options.silent)))
    .replaceAll('__EARLY__', JSON.stringify(options.early ?? []))
    .replaceAll('__BUSY__', String(Boolean(options.busy)))
    .replaceAll('__CAPS__', JSON.stringify(options.capabilities))
    .replaceAll('__ITEMS__', JSON.stringify(options.items))
    .replaceAll('__WORKSPACE__', JSON.stringify(options.workspace ?? []));
}

async function registerMock(options: MockOptions): Promise<void> {
  resetLspRegistry();
  const { getLspRegistry } = await import('../src/lib/lsp-registry');
  const registry = getLspRegistry();
  registry.register({
    command: ['bun', '-e', buildScript(options)],
    languageId: 'typescript',
    extensions: ['.ts'],
  });
}

function parseResult(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { output: string }).output) as Record<string, unknown>;
}

function mockCtx(dir: string) {
  return {
    sessionID: 'test-session',
    messageID: 'test-message',
    agent: 'test-agent',
    directory: dir,
    worktree: dir,
    abort: new globalThis.AbortController().signal,
    metadata: () => ({}),
    ask: async () => {},
  };
}

describe('lsp_diagnostics tool — push diagnostics', () => {
  let testDir: string;
  let testFile: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `supertools-lsp-diag-${Date.now()}-${Math.random()}`);
    mkdirSync(testDir, { recursive: true });
    testFile = join(testDir, 'sample.ts');
    writeFileSync(testFile, 'const a = 1;\nconst b = 2;\n', 'utf-8');
  });

  afterEach(async () => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      /* test cleanup */
    }
    const { getLspRegistry } = await import('../src/lib/lsp-registry');
    await getLspRegistry().shutdownAll();
    resetLspRegistry();
  });

  it('returns errors by default with counts and 1-based positions', async () => {
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile }, mockCtx(testDir))
    );

    expect(result.available).toBe(true);
    expect(result.scope).toBe('file');
    expect(result.file).toBe(testFile);
    expect(result.count).toBe(2);
    expect(result.errors).toBe(2);
    expect(result.warnings).toBe(0);
    expect(result.truncated).toBe(false);
    const diagnostics = result.diagnostics as Array<Record<string, unknown>>;
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0].line).toBe(1);
    expect(diagnostics[0].character).toBe(1);
    expect(diagnostics[0].severity).toBe('error');
    expect(diagnostics[0].code).toBe('E0001');
    expect(diagnostics[0].source).toBe('mock');
  });

  it('does not take an empty first answer for a clean file (#229)', async () => {
    await registerMock({ capabilities: {}, items: ITEMS, late: true });
    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile }, mockCtx(testDir))
    );
    expect(result.errors).toBe(2);
  });

  it('waits for errors that follow a first list with warnings only (#229)', async () => {
    await registerMock({ capabilities: {}, items: ITEMS, late: true, early: [ITEMS[1]] });
    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile }, mockCtx(testDir))
    );
    expect(result.errors).toBe(2);
  });

  it('does not report a server that is still working as clean (#229)', async () => {
    await registerMock({ capabilities: {}, items: [], busy: true });
    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile, timeout_s: 1 }, mockCtx(testDir))
    );
    expect(result.checked).toBe(false);
    expect(result.hint).not.toContain('No error');
  });

  it('does not report a server that never answers as clean (#229)', async () => {
    await registerMock({ capabilities: {}, items: ITEMS, silent: true });
    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile, timeout_s: 1 }, mockCtx(testDir))
    );
    expect(result.checked).toBe(false);
    expect(result.hint).toContain('not a clean result');
    expect(result.hint).not.toContain('No error');
  });

  it('filters by minimum severity and counts every level', async () => {
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile, severity: 'all' }, mockCtx(testDir))
    );

    expect(result.count).toBe(5);
    expect(result.errors).toBe(2);
    expect(result.warnings).toBe(1);
    expect(result.infos).toBe(1);
    expect(result.hints).toBe(1);
    const severities = (result.diagnostics as Array<{ severity: string }>).map((d) => d.severity);
    expect(severities).toEqual(['error', 'error', 'warning', 'information', 'hint']);
  });

  it('treats warning as a minimum level (errors included)', async () => {
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute(
        { file_path: testFile, severity: 'warning' },
        mockCtx(testDir)
      )
    );

    expect(result.count).toBe(3);
    expect(result.errors).toBe(2);
    expect(result.warnings).toBe(1);
  });

  it('caps the result and reports the remaining count in hint', async () => {
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute(
        { file_path: testFile, severity: 'all', limit: 2 },
        mockCtx(testDir)
      )
    );

    expect(result.count).toBe(2);
    expect(result.truncated).toBe(true);
    // counts always describe the full filtered set
    expect(result.errors).toBe(2);
    expect(result.hints).toBe(1);
    expect(String(result.hint)).toContain('Showing 2 of 5');
  });

  it('accepts numeric severity values', async () => {
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile, severity: '4' }, mockCtx(testDir))
    );

    expect(result.count).toBe(5);
  });
});

describe('lsp_diagnostics tool — pull diagnostics', () => {
  let testDir: string;
  let testFile: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `supertools-lsp-diag-pull-${Date.now()}-${Math.random()}`);
    mkdirSync(join(testDir, 'src'), { recursive: true });
    testFile = join(testDir, 'src', 'a.ts');
    writeFileSync(testFile, 'const a = 1;\n', 'utf-8');
  });

  afterEach(async () => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      /* test cleanup */
    }
    const { getLspRegistry } = await import('../src/lib/lsp-registry');
    await getLspRegistry().shutdownAll();
    resetLspRegistry();
  });

  it('uses textDocument/diagnostic when the server advertises pull support', async () => {
    await registerMock({ capabilities: PULL_CAPS, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: testFile, severity: 'all' }, mockCtx(testDir))
    );

    expect(result.available).toBe(true);
    expect(result.count).toBe(5);
  });

  it('returns workspace diagnostics with relative per-file paths', async () => {
    const workspace = [
      {
        uri: 'file://' + join(testDir, 'src', 'a.ts'),
        version: 1,
        kind: 'full',
        items: [ITEMS[0], ITEMS[2]],
      },
      {
        uri: 'file://' + join(testDir, 'src', 'b.ts'),
        version: 1,
        kind: 'full',
        items: [ITEMS[1]],
      },
    ];
    writeFileSync(join(testDir, 'src', 'b.ts'), 'const b = 2;\n', 'utf-8');
    await registerMock({ capabilities: PULL_CAPS, items: [], workspace });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ workspace: true, severity: 'all' }, mockCtx(testDir))
    );

    expect(result.available).toBe(true);
    expect(result.scope).toBe('workspace');
    expect(result.count).toBe(3);
    const diagnostics = result.diagnostics as Array<{ file: string; severity: string }>;
    expect(diagnostics.map((d) => d.file)).toContain('./src/a.ts');
    expect(diagnostics.map((d) => d.file)).toContain('./src/b.ts');
  });

  it('narrows workspace diagnostics to file_path', async () => {
    const workspace = [
      {
        uri: 'file://' + join(testDir, 'src', 'a.ts'),
        kind: 'full',
        items: [ITEMS[0], ITEMS[2]],
      },
      {
        uri: 'file://' + join(testDir, 'src', 'b.ts'),
        kind: 'full',
        items: [ITEMS[1]],
      },
    ];
    writeFileSync(join(testDir, 'src', 'b.ts'), 'const b = 2;\n', 'utf-8');
    await registerMock({ capabilities: PULL_CAPS, items: [], workspace });

    const result = parseResult(
      await lspDiagnosticsTool.execute(
        { workspace: true, file_path: join(testDir, 'src', 'a.ts'), severity: 'all' },
        mockCtx(testDir)
      )
    );

    expect(result.count).toBe(2);
    const files = (result.diagnostics as Array<{ file: string }>).map((d) => d.file);
    expect(files).toEqual(['./src/a.ts', './src/a.ts']);
  });

  it('leaves out workspace reports for files beyond the project', async () => {
    const report = (path: string) => ({
      uri: 'file://' + path,
      kind: 'full',
      items: [ITEMS[0]],
    });
    const workspace = [
      report(join(testDir, 'src', 'a.ts')),
      report(join(testDir, '..', 'x.ts')),
      { uri: 'untitled:scratch.ts', kind: 'full', items: [ITEMS[0]] },
      report(join(testDir, 'top.ts')),
    ];
    await registerMock({ capabilities: PULL_CAPS, items: [], workspace });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ workspace: true, severity: 'all' }, mockCtx(testDir))
    );

    const files = (result.diagnostics as Array<{ file: string }>).map((d) => d.file);
    expect(files).toEqual(['./src/a.ts', './top.ts']);

    const narrowed = parseResult(
      await lspDiagnosticsTool.execute(
        { workspace: true, directory: join(testDir, 'src'), severity: 'all' },
        mockCtx(testDir)
      )
    );
    expect((narrowed.diagnostics as Array<{ file: string }>).map((d) => d.file)).toEqual([
      './a.ts',
    ]);
  });
});

describe('lsp_diagnostics tool — unavailable paths', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `supertools-lsp-diag-off-${Date.now()}-${Math.random()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(async () => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      /* test cleanup */
    }
    const { getLspRegistry } = await import('../src/lib/lsp-registry');
    await getLspRegistry().shutdownAll();
    resetLspRegistry();
  });

  it('requires file_path unless workspace is true', async () => {
    const result = parseResult(await lspDiagnosticsTool.execute({}, mockCtx(testDir)));
    expect(result.available).toBe(false);
    expect(result.hint).toContain('file_path is required');
  });

  it('returns available=false when no server is configured for the file type', async () => {
    const file = join(testDir, 'notes.xyz');
    writeFileSync(file, 'text', 'utf-8');

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: file }, mockCtx(testDir))
    );

    expect(result.available).toBe(false);
    expect(result.count).toBe(0);
    expect(result.hint).toContain('No LSP server configured');
  });

  it('returns a read error for a missing file', async () => {
    await registerMock({ capabilities: {}, items: [] });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ file_path: join(testDir, 'missing.ts') }, mockCtx(testDir))
    );

    expect(result.available).toBe(false);
    expect(result.hint).toContain('Could not read file');
  });

  it('explains when a workspace has no supported source file', async () => {
    const result = parseResult(
      await lspDiagnosticsTool.execute({ workspace: true }, mockCtx(testDir))
    );

    expect(result.available).toBe(false);
    expect(result.hint).toContain('No supported source file');
  });

  it('falls back to cached diagnostics when workspace pull is unsupported', async () => {
    writeFileSync(join(testDir, 'sample.ts'), 'const a = 1;\n', 'utf-8');
    await registerMock({ capabilities: {}, items: ITEMS });

    const result = parseResult(
      await lspDiagnosticsTool.execute({ workspace: true }, mockCtx(testDir))
    );

    expect(result.available).toBe(true);
    expect(result.count).toBe(0);
    expect(result.hint).toContain('does not provide workspace pull diagnostics');
  });
});

// ────────────────────────────────────────────────────────────────
// Real rust-analyzer — skipped when the server is missing
// ────────────────────────────────────────────────────────────────

// Runnable, not just on PATH: a rustup proxy without the component fails (#162).
const hasRustAnalyzer =
  Bun.spawnSync(['rust-analyzer', '--version'], { stdout: 'ignore', stderr: 'ignore' }).exitCode ===
  0;
const describeRustAnalyzer = hasRustAnalyzer ? describe : describe.skip;

describeRustAnalyzer('lsp_diagnostics tool — real rust-analyzer', () => {
  it('reports a syntax error from a real Cargo project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supertools-ra-diag-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'Cargo.toml'),
      '[package]\nname = "diag-fixture"\nversion = "0.1.0"\nedition = "2021"\n',
      'utf-8'
    );
    const file = join(dir, 'src', 'main.rs');
    writeFileSync(file, 'fn main() {\n    let x = ;\n}\n', 'utf-8');
    resetLspRegistry();

    try {
      const result = parseResult(
        await lspDiagnosticsTool.execute(
          { file_path: file, severity: 'error', timeout_s: 60 },
          mockCtx(dir)
        )
      );
      expect(result.available).toBe(true);
      expect(result.count as number).toBeGreaterThan(0);
      expect(result.errors as number).toBeGreaterThan(0);
    } finally {
      const { getLspRegistry } = await import('../src/lib/lsp-registry');
      await getLspRegistry().shutdownAll();
      resetLspRegistry();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
