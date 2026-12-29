// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LspClient } from '../src/lib/lsp-client';
import { withAbort } from '../src/lib/lsp-abort';
import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { lspHoverTool } from '../src/tools/lsp-hover';

/** Answers `initialize` late, never answers hover, logs every method it gets. */
function server(log: string, initDelayMs: number): string {
  return `
const fs = require('node:fs');
let buffer = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const match = buffer.match(/^Content-Length: (\\d+)\\r\\n\\r\\n/);
    if (!match) return;
    const start = match[0].length;
    const length = Number(match[1]);
    if (buffer.length < start + length) return;
    const msg = JSON.parse(buffer.slice(start, start + length));
    buffer = buffer.slice(start + length);
    fs.appendFileSync(${JSON.stringify(log)}, msg.method + '\\n');
    const send = (result) => {
      const json = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
    };
    if (msg.method === 'initialize') {
      setTimeout(() => send({ capabilities: { hoverProvider: true, documentSymbolProvider: true } }), ${initDelayMs});
    } else if (msg.method === 'textDocument/documentSymbol') send([]);
    else if (msg.method === 'shutdown') send(null);
    else if (msg.method === 'exit') process.exit(0);
  }
});
`;
}

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'supertools-abort-'));
  log = join(dir, 'server.log');
  writeFileSync(log, '');
  resetLspRegistry();
});

afterEach(async () => {
  await getLspRegistry().shutdownAll();
  resetLspRegistry();
  rmSync(dir, { recursive: true, force: true });
});

const received = (method: string): boolean => readFileSync(log, 'utf8').includes(method);

async function until(method: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!received(method) && Date.now() < deadline) await Bun.sleep(10);
  expect(received(method)).toBe(true);
}

describe('LSP cancellation', () => {
  it('rejects a running request and tells the server', async () => {
    const client = new LspClient();
    client.spawn(['bun', '-e', server(log, 0)]);
    const controller = new AbortController();
    const hover = withAbort(controller.signal, () => client.hover('file:///a.ts', 0, 0));
    await until('textDocument/hover');
    controller.abort();
    // hover() swallows request errors, so the aborted call ends at once with null.
    expect(await hover).toBeNull();
    await until('$/cancelRequest');
    await client.shutdown();
  }, 8000);

  it('lets one caller stop waiting for the start without breaking another', async () => {
    const client = new LspClient();
    const first = new AbortController();
    // Spawned under the first caller's signal, as a tool call does it.
    await withAbort(first.signal, async () => client.spawn(['bun', '-e', server(log, 500)]));
    const stopped = withAbort(first.signal, () => client.documentSymbol('file:///a.ts'));
    const kept = withAbort(new AbortController().signal, () =>
      client.documentSymbol('file:///a.ts')
    );
    first.abort();
    await expect(stopped).rejects.toThrow();
    expect(await kept).toEqual([]);
    expect(client.capabilities).toEqual({ hoverProvider: true, documentSymbolProvider: true });
    expect(client.isRunning).toBe(true);
    await client.shutdown();
  }, 8000);

  it('ends a tool call when its signal fires', async () => {
    getLspRegistry().register({
      command: ['bun', '-e', server(log, 0)],
      languageId: 'plaintext',
      extensions: ['.abort'],
    });
    const file = join(dir, 'a.abort');
    writeFileSync(file, 'x\n');
    const controller = new AbortController();
    const call = lspHoverTool.execute({ file_path: file, line: 1, character: 1 }, {
      directory: dir,
      abort: controller.signal,
    } as never);
    // Not `expect(call).rejects` yet: it would wait here, before the abort.
    const outcome = call.then(
      () => 'resolved',
      () => 'rejected'
    );
    await until('textDocument/hover');
    controller.abort();
    expect(await outcome).toBe('rejected');
  }, 8000);
});
