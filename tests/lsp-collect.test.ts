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
    if (text.includes('PULLONLY') || text.includes('NEVERPULL')) {
      if (text.includes('PUSHBAD')) publish(uri, version, [error('pushed')]);
      if (text.includes('PUSHLATER')) setTimeout(() => publish(uri, version, [error('late')]), 600);
      continue;
    }
    if (text.includes('TWOPASS')) {
      publish(uri, version, []);
      setTimeout(() => publish(uri, version, [error('second pass')]), 60);
      continue;
    }
    if (text.includes('PLAIN')) {
      // Publishes without a version, as some servers do.
      const items = text.includes('BROKEN') ? [error('broken')] : [];
      const wait = text.includes('SLOW') ? 500 : text.includes('AFTER') ? 900 : 0;
      setTimeout(() => publish(uri, undefined, items), wait);
      continue;
    }
    if (text.includes('OLDNUMBER')) {
      // What the text before a close would have said, under its number.
      publish(uri, 1, []);
      continue;
    }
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
    if (msg.method === 'initialize') {
      if (process.argv[2] === 'hang') continue;
      const capabilities = process.argv[2] === 'pull' ? { diagnosticProvider: {} } : {};
      send({ id: msg.id, result: { capabilities } });
    } else if (msg.method === 'textDocument/diagnostic') {
      const text = docs.get(p.textDocument.uri)?.text ?? '';
      if (!text.includes('NEVERPULL')) {
        send({ id: msg.id, result: { kind: 'full', items: text.includes('PULLBAD') ? [error('pulled')] : [] } });
      }
    }
    else if (msg.method === 'textDocument/didOpen') { docs.set(p.textDocument.uri, p.textDocument); check(); }
    else if (msg.method === 'textDocument/didChange') {
      docs.set(p.textDocument.uri, { version: p.textDocument.version, text: p.contentChanges[0].text });
      check();
    } else if (msg.method === 'textDocument/didClose') {
      docs.delete(p.textDocument.uri);
      // Said late, about a file that is gone.
      setTimeout(() => publish(p.textDocument.uri, undefined, [error('ghost')]), 30);
      send({ method: 'textDocument/publishDiagnostics', params: { uri: p.textDocument.uri + '.closed', diagnostics: [error('was told')] } });
    }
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

function server(mode = ''): LspClient {
  const client = new LspClient();
  client.spawn(['bun', join(dir, 'server.js'), mode]);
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
      { timeoutMs: 1500, settleMs: 100 }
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
    expect(now.others.map((one) => one.uri)).toEqual(
      Array.from({ length: 5 }, (_, i) => `file:///work/old${i}`)
    );
    expect(now.othersOmitted).toBe(2);
  });

  it('tells the server about a closed document and keeps it gone', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'j', 'use k')], quick);
    client.closeDocument('file:///work/j');
    await Bun.sleep(150);
    expect(client.diagnosedUris()).toContain('file:///work/j.closed');
    expect(client.diagnosedUris()).not.toContain('file:///work/j');
    expect(client.documentVersion('file:///work/j')).toBe(0);
  });

  it('does not take an answer from before a close for the reopened text', async () => {
    const client = server();
    await collectDiagnostics([doc(client, 'r', 'fine')], quick);
    client.closeDocument('file:///work/r');
    const { files } = await collectDiagnostics([doc(client, 'r', 'OLDNUMBER')], quick);
    expect(files[0].state).toBe('unconfirmed');
  });

  it('does not take a late answer without a version for the new text', async () => {
    const client = server();
    const short = { timeoutMs: 200, settleMs: 80 };
    await collectDiagnostics([doc(client, 'p', 'PLAIN SLOW')], short);
    const { files } = await collectDiagnostics([doc(client, 'p', 'PLAIN AFTER BROKEN')], quick);
    expect([files[0].state, messages(files[0])]).toEqual(['checked', ['broken']]);
  });

  it('does not believe an empty pull while nothing was published', async () => {
    const { files } = await collectDiagnostics(
      [doc(server('pull'), 'q', 'PULLONLY PUSHLATER')],
      quick
    );
    expect(messages(files[0])).toEqual(['late']);
    const silent = await collectDiagnostics([doc(server('pull'), 's', 'PULLONLY')], {
      timeoutMs: 400,
      settleMs: 80,
    });
    expect(silent.files[0].state).toBe('timeout');
  });

  it('takes errors from a pull, and reads pushes while a pull hangs', async () => {
    const pulled = await collectDiagnostics([doc(server('pull'), 't', 'PULLONLY PULLBAD')], quick);
    expect([pulled.files[0].state, messages(pulled.files[0])]).toEqual(['checked', ['pulled']]);
    const hung = await collectDiagnostics([doc(server('pull'), 'u', 'NEVERPULL PUSHBAD')], quick);
    expect([hung.files[0].state, messages(hung.files[0])]).toEqual(['checked', ['pushed']]);
  });

  it('returns nothing of a version a newer write took over', async () => {
    const client = server();
    const first = collectDiagnostics([doc(client, 'z', 'use gone')], {
      timeoutMs: 1500,
      settleMs: 400,
    });
    await Bun.sleep(200);
    await client.openDocument('file:///work/z', 'fine', 'x');
    const { files } = await first;
    expect([files[0].state, files[0].diagnostics]).toEqual(['timeout', []]);
  });

  it('holds back the late answers of two texts, and still shows one that was held', async () => {
    const client = server();
    const uri = 'file:///work/two';
    await client.openDocument(uri, 'PLAIN AFTER', 'x');
    await client.openDocument(uri, 'PLAIN SLOW', 'x');
    const { files } = await collectDiagnostics([doc(client, 'two', 'PLAIN BROKEN AFTER')], {
      timeoutMs: 700,
      settleMs: 100,
    });
    expect(files[0].state).toBe('timeout');

    const silent = server();
    await silent.openDocument(uri, 'SILENT', 'x');
    const only = await collectDiagnostics([doc(silent, 'two', 'PLAIN BROKEN')], {
      timeoutMs: 500,
      settleMs: 100,
    });
    expect([only.files[0].state, messages(only.files[0])]).toEqual(['unconfirmed', ['broken']]);
  });

  it("counts a text whose predecessor's answer was only held", async () => {
    const client = server();
    const uri = 'file:///work/three';
    await client.openDocument(uri, 'PLAIN SLOW', 'x');
    await client.openDocument(uri, 'PLAIN AFTER', 'x');
    await Bun.sleep(650); // the first answer is in and held, the second still on its way
    const { files } = await collectDiagnostics([doc(client, 'three', 'PLAIN BROKEN AFTER')], {
      timeoutMs: 600,
      settleMs: 100,
    });
    expect(files[0].state).toBe('timeout');
  });

  it('waits for an answer to stand, for servers that report in passes', async () => {
    const { files } = await collectDiagnostics([doc(server(), 'v', 'TWOPASS')], {
      timeoutMs: 1500,
      settleMs: 250,
    });
    expect(messages(files[0])).toEqual(['second pass']);
  });

  it('stays within its time when a server never starts, and serves the others', async () => {
    const started = globalThis.performance.now();
    const { files } = await collectDiagnostics(
      [doc(server('hang'), 'w', 'x'), doc(server(), 'y', 'use z')],
      { timeoutMs: 700, settleMs: 80 }
    );
    expect(globalThis.performance.now() - started).toBeLessThan(1500);
    // The caller and callee rule holds per server: this one has no "def z".
    expect(files.map((f) => f.state)).toEqual(['indexing', 'checked']);
    expect(messages(files[1])).toEqual(['unknown z']);
  });
});
