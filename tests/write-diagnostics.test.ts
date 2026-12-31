// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #142 part 2 — writing tools report what the language server says afterwards.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LspClient } from '../src/lib/lsp-client';
import {
  addDiagnostics,
  diagnosticsAfterWrite,
  renderDiagnostics,
} from '../src/lib/write-diagnostics';

const root = mkdtempSync(join(tmpdir(), 'write-diag-'));
const file = join(root, 'a.ts');
writeFileSync(file, 'x', 'utf-8');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const error = (message: string) => ({
  range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
  severity: 1 as const,
  message,
});

const client = {
  isRunning: true,
  busy: false,
  capabilities: {},
  openDocument: async () => 1,
  documentVersion: () => 1,
  currentDiagnostics: () => [error('broken')],
  heldDiagnostics: () => [],
  diagnosedUris: () => [],
} as unknown as LspClient;

const registry = (found: boolean) => ({
  resolveServer: () => (found ? { client, languageId: 'typescript' } : null),
});

describe('diagnosticsAfterWrite', () => {
  test('lists the errors of a written file', async () => {
    const text = await diagnosticsAfterWrite([file], { directory: root }, registry(true));
    expect(text).toContain('a.ts: 1 error\n    2:3 broken');
  });

  test('says nothing without a server, a project or after an abort', async () => {
    const aborted = AbortSignal.abort();
    expect(await diagnosticsAfterWrite([file], { directory: root }, registry(false))).toBe('');
    expect(await diagnosticsAfterWrite([file], {}, registry(true))).toBe('');
    expect(
      await diagnosticsAfterWrite([file], { directory: root, abort: aborted }, registry(true))
    ).toBe('');
  });

  test('keeps files outside the project away from the servers', async () => {
    const outside = join(tmpdir(), 'elsewhere.ts');
    expect(await diagnosticsAfterWrite([outside], { directory: root }, registry(true))).toBe('');
  });

  test('never reads an unchecked file as clean', () => {
    const uri = `file://${file}`;
    const text = renderDiagnostics(
      { files: [{ uri, state: 'indexing', diagnostics: [] }], others: [], othersOmitted: 0 },
      root
    );
    expect(text).toContain('a.ts: diagnostics still pending, the server is indexing');
    expect(text).not.toContain('no errors');
  });

  const asked = (pull: () => Promise<unknown>) => {
    const silent = {
      ...client,
      capabilities: { diagnosticProvider: {} },
      currentDiagnostics: () => undefined,
      documentDiagnostic: pull,
    } as unknown as LspClient;
    return { resolveServer: () => ({ client: silent, languageId: 'typescript' }) };
  };
  const timed = async (pull: () => Promise<unknown>) => {
    const started = performance.now();
    const text = await diagnosticsAfterWrite([file], { directory: root }, asked(pull));
    return { text, ms: performance.now() - started };
  };

  test('goes on as soon as a pull server has answered', async () => {
    const { text, ms } = await timed(async () => []);
    expect(text).toContain('a.ts: no errors in the answer, not confirmed');
    expect(ms).toBeLessThan(1000);
  });

  test('waits two seconds for a silent server and calls it pending', async () => {
    const { text, ms } = await timed(() => new Promise(() => {}));
    expect(text).toContain('a.ts: diagnostics still pending');
    expect(ms).toBeGreaterThanOrEqual(1950);
    expect(ms).toBeLessThan(3000);
  });

  test('adds them to a JSON result only when something was written', async () => {
    const result = (applied: boolean) => ({
      output: JSON.stringify({ applied, files: [{ path: file }] }),
    });
    const add = async (applied: boolean) => {
      const out = await addDiagnostics(result(applied), { directory: root }, registry(true));
      return JSON.parse((out as { output: string }).output) as { diagnostics?: string };
    };
    expect((await add(true)).diagnostics).toContain('a.ts: 1 error');
    expect((await add(false)).diagnostics).toBeUndefined();
  });

  test('closes a document whose file is gone and does not report it', async () => {
    const lost = `file://${join(root, 'lost.ts')}`;
    const closed: string[] = [];
    const stale = {
      ...client,
      openDocuments: new Set([lost]),
      closeDocument: (uri: string) => closed.push(uri),
      diagnosedUris: () => [lost],
      getDiagnostics: () => [error('old')],
    } as unknown as LspClient;
    const text = await diagnosticsAfterWrite(
      [file],
      { directory: root },
      {
        resolveServer: () => ({ client: stale, languageId: 'typescript' }),
      }
    );
    expect(closed).toEqual([lost]);
    expect(text).not.toContain('lost.ts');
  });
});
