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

  test('is tried again after the pause, and says why it failed', async () => {
    const log = join(dir, 'retries');
    const script = join(dir, 'noisy-server');
    writeFileSync(script, `#!/bin/sh\necho x >> ${log}\necho "no such toolchain" >&2\nexit 1\n`, {
      mode: 0o755,
    });
    const file = join(dir, 'a.yy');
    writeFileSync(file, '');
    const registry = new LspRegistry(
      [{ command: [script], languageId: 'yy', extensions: ['.yy'] }],
      { retryAfterMs: 500 }
    );

    await registry.resolveServer(file)?.client.started();
    await Bun.sleep(100);
    expect(registry.resolveServer(file)).toBeNull();
    expect(registry.whyUnavailable(file)).toContain('no such toolchain');

    await Bun.sleep(500);
    await registry.resolveServer(file)?.client.started();
    await Bun.sleep(100);
    expect(readFileSync(log, 'utf-8')).toBe('x\nx\n');
  });

  test('leaves the successful retry alone and quotes the server cleanly', async () => {
    const flag = join(dir, 'second-try');
    const script = join(dir, 'flaky-server');
    const answer = '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}';
    writeFileSync(
      script,
      `#!/bin/sh
if [ -f ${flag} ]; then printf 'Content-Length: ${answer.length}\\r\\n\\r\\n%s' '${answer}'; exec sleep 5; fi
touch ${flag}
printf '\\033[31merror: boom\\033[0m\\n  at x\\n' >&2
exit 1
`,
      { mode: 0o755 }
    );
    const file = join(dir, 'a.ww');
    writeFileSync(file, '');
    const registry = new LspRegistry(
      [{ command: [script], languageId: 'ww', extensions: ['.ww'] }],
      { retryAfterMs: 0, idleTimeoutMs: 400 }
    );

    const first = registry.resolveServer(file);
    expect(await first?.client.failure()).toContain('server output: "error: boom"');
    await Bun.sleep(300);
    const second = registry.resolveServer(file);
    expect(await second?.client.failure()).toBeNull();
    await Bun.sleep(200);
    // the first try's idle timer would have fired by now
    expect(second?.client.isRunning).toBe(true);
    await registry.shutdownAll();
  }, 15000);
});
