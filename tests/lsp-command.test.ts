// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LspClient } from '../src/lib/lsp-client';
import type { LspWorkspaceEdit } from '../src/lib/lsp-client';
import { withAbort } from '../src/lib/lsp-abort';
import { applyWorkspaceEdit } from '../src/lib/workspace-edit';
import { createLspCodeActionTool } from '../src/tools/lsp-code-action';
import { toolString } from './helpers';

/**
 * Commands: `run <text>` pushes an edit inserting <text> and answers a little
 * later. `hang` pushes one and answers only after `$/cancelRequest`, pushing a
 * late edit first. Every reply to a pushed edit is logged.
 */
function server(file: string, log: string): string {
  return `
const fs = require('node:fs');
let buffer = '';
let hanging = null;
let nextId = 1000;
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
function push(text) {
  const at = { line: 0, character: 0 };
  send({ jsonrpc: '2.0', id: nextId++, method: 'workspace/applyEdit', params: { edit: {
    changes: { [${JSON.stringify(pathToFileURL(file).href)}]: [{ range: { start: at, end: at }, newText: text }] },
  } } });
}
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
    const answer = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
    if (!msg.method) fs.appendFileSync(${JSON.stringify(log)}, 'applied:' + msg.result.applied + '\\n');
    else if (msg.method === 'initialize') answer({ capabilities: { codeActionProvider: true, executeCommandProvider: {} } });
    else if (msg.method === 'textDocument/codeAction') {
      answer(['hang', 'run own'].map((command) => ({ title: command, command })));
    } else if (msg.method === 'workspace/executeCommand') {
      const [name, text] = msg.params.command.split(' ');
      fs.appendFileSync(${JSON.stringify(log)}, 'command:' + name + '\\n');
      if (name === 'hang') { hanging = msg.id; push('// stale\\n'); }
      else if (name === 'spontaneous') { answer(null); setTimeout(() => push('// unasked\\n'), 20); }
      else { push('// ' + text + '\\n'); setTimeout(() => answer(null), 50); }
    } else if (msg.method === '$/cancelRequest' && msg.params.id === hanging) {
      push('// late\\n');
      send({ jsonrpc: '2.0', id: hanging, error: { code: -32800, message: 'cancelled' } });
    } else if (msg.method === 'shutdown') answer(null);
    else if (msg.method === 'exit') process.exit(0);
  }
});
`;
}

let dir: string;
let file: string;
let log: string;
let client: LspClient;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'supertools-command-')));
  file = join(dir, 'a.ts');
  log = join(dir, 'server.log');
  writeFileSync(file, 'x\n');
  writeFileSync(log, '');
  client = new LspClient();
  client.spawn(['bun', '-e', server(file, log)]);
});

afterEach(async () => {
  await client.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

const logged = (): string => readFileSync(log, 'utf8');

async function until(text: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!logged().includes(text) && Date.now() < deadline) await Bun.sleep(10);
  expect(logged()).toContain(text);
}

const texts = (edits: LspWorkspaceEdit[]): string[] =>
  edits.flatMap((edit) => Object.values(edit.changes ?? {}).flat()).map((e) => e.newText);

describe('server commands', () => {
  it('gives each of two commands only its own edits', async () => {
    const [one, two] = await Promise.all([
      client.executeCommand('run one'),
      client.executeCommand('run two'),
    ]);
    expect(texts(one)).toEqual(['// one\n']);
    expect(texts(two)).toEqual(['// two\n']);
  }, 8000);

  it('refuses an edit while no command runs', async () => {
    await client.executeCommand('spontaneous');
    await until('applied:false');
    expect(texts(await client.executeCommand('run own'))).toEqual(['// own\n']);
  }, 8000);

  it('refuses the edit that arrives after $/cancelRequest', async () => {
    const controller = new AbortController();
    const stopped = withAbort(controller.signal, () => client.executeCommand('hang'));
    const outcome = stopped.then(
      () => 'resolved',
      () => 'rejected'
    );
    await until('command:hang');
    controller.abort();
    expect(await outcome).toBe('rejected');
    await until('applied:false');
    expect(texts(await client.executeCommand('run own'))).toEqual(['// own\n']);
  }, 8000);

  it('yields nothing from a command that timed out', async () => {
    await expect(client.executeCommand('hang', [], 200)).rejects.toThrow();
    expect(texts(await client.executeCommand('run own'))).toEqual(['// own\n']);
  }, 8000);

  it('lets a stopped code action write nothing, also through the next one', async () => {
    const tool = createLspCodeActionTool({
      registry: {
        resolveServer: () => ({ client, languageId: 'typescript' }),
        findConfig: () => null,
      },
    });
    const call = (index: number, signal: AbortSignal) =>
      Promise.resolve(
        tool.execute(
          { file_path: file, mode: 'apply', index } as never,
          {
            directory: dir,
            abort: signal,
          } as never
        )
      );

    const controller = new AbortController();
    const outcome = call(0, controller.signal).then(
      () => 'resolved',
      () => 'rejected'
    );
    await until('command:hang');
    controller.abort();
    expect(await outcome).toBe('rejected');
    expect(readFileSync(file, 'utf8')).toBe('x\n');

    expect(toolString(await call(1, new AbortController().signal))).toContain('"applied": true');
    expect(readFileSync(file, 'utf8')).toBe('// own\nx\n');
  }, 8000);
});

describe('a stopped call and workspace edits', () => {
  it('writes nothing further and restores what it wrote', async () => {
    const second = join(dir, 'b.ts');
    writeFileSync(second, 'y\n');
    const insert = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: 'z',
    };
    const controller = new AbortController();
    const written: string[] = [];

    const result = await withAbort(controller.signal, () =>
      applyWorkspaceEdit(
        {
          changes: {
            [pathToFileURL(file).href]: [insert],
            [pathToFileURL(second).href]: [insert],
          },
        },
        {
          root: dir,
          writeFile: async (path, content) => {
            written.push(path);
            writeFileSync(path, content);
            controller.abort();
          },
        }
      )
    );

    expect(result.applied).toBe(false);
    expect(written).toEqual([file, file]);
    expect(readFileSync(file, 'utf8')).toBe('x\n');
    expect(readFileSync(second, 'utf8')).toBe('y\n');
  });
});
