// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LspClient } from '../src/lib/lsp-client';
import { collectDiagnostics } from '../src/lib/lsp-collect';

// A server that behaves as the text of a document says. "use NAME" is an error
// unless some open document says "def NAME", as a caller and its callee.
const SERVER = `
const docs = new Map();
let buffer = '';
const send = (m) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...m });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
};
const error = (message) => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message });
const publish = (uri, version, items) => send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: items } });
function check() {
  const all = [...docs.values()].map((d) => d.text).join(' ');
  for (const [uri, { text, version }] of docs) {
    if (text.includes('SILENT')) continue;
    if (text.includes('INDEXING')) {
      send({ id: 900, method: 'window/workDoneProgress/create', params: { token: 'i' } });
      send({ method: '$/progress', params: { token: 'i', value: { kind: 'begin', title: 'x' } } });
      publish(uri, version, []);
      continue;
    }
    const missing = [...text.matchAll(/use (\\w+)/g)].filter((m) => !all.includes('def ' + m[1]));
    publish(uri, version, missing.map((m) => error('unknown ' + m[1])));
    // A late answer about the text before this one.
    if (text.includes('LATE')) setTimeout(() => publish(uri, version - 1, []), 40);
  }
}
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const head = buffer.match(/^Content-Length: (\\d+)\\r\\n\\r\\n/);
    if (!head || buffer.length < head[0].length + Number(head[1])) return;
    const msg = JSON.parse(buffer.slice(head[0].length, head[0].length + Number(head[1])));
    buffer = buffer.slice(head[0].length + Number(head[1]));
    const p = msg.params;
    if (msg.method === 'initialize') send({ id: msg.id, result: { capabilities: {} } });
    else if (msg.method === 'textDocument/didOpen') { docs.set(p.textDocument.uri, p.textDocument); check(); }
    else if (msg.method === 'textDocument/didChange') {
      docs.set(p.textDocument.uri, { version: p.textDocument.version, text: p.contentChanges[0].text });
      check();
    } else if (msg.method === 'textDocument/didClose') docs.delete(p.textDocument.uri);
    else if (msg.method === 'shutdown') send({ id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
  }
});
`;

let dir: string;
const clients: LspClient[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lsp-collect-'));
  writeFileSync(join(dir, 'server.js'), SERVER);
});
afterAll(async () => {
  await Promise.all(clients.map((client) => client.shutdown()));
  rmSync(dir, { recursive: true, force: true });
});

function server(): LspClient {
  const client = new LspClient();
  client.spawn(['bun', join(dir, 'server.js')]);
  clients.push(client);
  return client;
}
const doc = (client: LspClient | null, name: string, text: string) => ({
  uri: `file:///work/${name}`,
  text,
  languageId: 'x',
  client,
});
const quick = { timeoutMs: 1500, settleMs: 120 };
const messages = (check: { diagnostics: Array<{ message: string }> }) =>
  check.diagnostics.map((d) => d.message);

describe('collectDiagnostics', () => {
  it('hands all files over before judging any', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'a', 'def old'), doc(client, 'b', 'use old')], quick);
    // The caller comes first in the patch; alone it would look broken.
    const { files } = await collectDiagnostics(
      [doc(client, 'b', 'use renamed'), doc(client, 'a', 'def renamed')],
      quick
    );
    expect(files.map((f) => [f.state, messages(f)])).toEqual([
      ['checked', []],
      ['checked', []],
    ]);
  });

  it('answers about the text as it is now, not as it was first opened', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'c', 'fine')], quick);
    const { files } = await collectDiagnostics([doc(client, 'c', 'use gone')], quick);
    expect(messages(files[0])).toEqual(['unknown gone']);
  });

  it('does not let a late answer for an old version clear the new one', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'd', 'one')], quick);
    const { files } = await collectDiagnostics([doc(client, 'd', 'use nothing LATE')], quick);
    expect(files[0].state).toBe('checked');
    expect(messages(files[0])).toEqual(['unknown nothing']);
  });

  it('calls a server still reading the project "indexing", not clean', async () => {
    const { files } = await collectDiagnostics([doc(server(), 'e', 'INDEXING')], quick);
    expect(files[0].state).toBe('indexing');
  });

  it('shows a silent server as a timeout and a missing one as unavailable', async () => {
    const { files } = await collectDiagnostics(
      [doc(server(), 'f', 'SILENT'), doc(null, 'g', 'x')],
      { timeoutMs: 400, settleMs: 100 }
    );
    expect(files.map((f) => f.state)).toEqual(['timeout', 'unavailable']);
  });

  it('counts the limit for unchanged files only and names the rest', async () => {
    const client = server();
    const broken = Array.from({ length: 7 }, (_, i) => doc(client, `old${i}`, `use x${i}`));
    await collectDiagnostics(broken, quick);
    const now = await collectDiagnostics(
      [doc(client, 'h', 'use y'), doc(client, 'i', 'use z')],
      quick
    );
    expect(now.files.map((f) => f.diagnostics.length)).toEqual([1, 1]);
    expect(now.others).toHaveLength(5);
    expect(now.othersOmitted).toBe(2);
  });

  it('forgets a closed document', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'j', 'use k')], quick);
    client.closeDocument('file:///work/j');
    expect(client.diagnosedUris()).not.toContain('file:///work/j');
    expect(client.documentVersion('file:///work/j')).toBe(0);
  });
});
