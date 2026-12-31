// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #144 — ask only what the server advertises, and start a broken one only once.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LspClient } from '../src/lib/lsp-client';
import { LspRegistry } from '../src/lib/lsp-registry';

const dir = mkdtempSync(join(tmpdir(), 'lsp-caps-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('capability gating', () => {
  test('refuses a request the server does not advertise', async () => {
    const client = new LspClient();
    const state = client as unknown as {
      proc: unknown;
      serverCapabilities: Record<string, unknown>;
    };
    state.proc = {};
    state.serverCapabilities = { renameProvider: true };

    await expect(client.references('file:///a', 0, 0)).rejects.toThrow('finding references');
    await expect(client.hover('file:///a', 0, 0)).rejects.toThrow('does not support hover');
    // rename without prepareRename support: nothing to ask, the rename itself is allowed
    expect(await client.prepareRename('file:///a', 0, 0)).toEqual({ defaultBehavior: true });
  });
});

describe('a server that fails to start', () => {
  test('is not spawned again', async () => {
    const log = join(dir, 'starts');
    const script = join(dir, 'broken-server');
    writeFileSync(script, `#!/bin/sh\necho x >> ${log}\nexit 1\n`, { mode: 0o755 });
    const file = join(dir, 'a.zz');
    writeFileSync(file, '');
    const registry = new LspRegistry([
      { command: [script], languageId: 'zz', extensions: ['.zz'] },
    ]);

    const first = registry.resolveServer(file);
    await first?.client.started();
    await Bun.sleep(100);

    expect(registry.resolveServer(file)).toBeNull();
    expect(registry.whyUnavailable(file)).toContain('failed to start');
    expect(readFileSync(log, 'utf-8')).toBe('x\n');
  });
});
