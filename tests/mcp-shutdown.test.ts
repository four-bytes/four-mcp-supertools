// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { signalGroup, spawnTracked, stopChildren, useProcessGroups } from '../src/lib/children';
import { lintFileTool, lintLimits } from '../src/tools/lint-file';
import { buildMcpServer } from '../src/mcp/server';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const EXIT_LIMIT_MS = 3000;

const FAKE_LSP = String.raw`
const { writeFileSync } = require('node:fs');
const { stdin, stdout } = process;
const pidFile = process.argv[2];
const mode = process.argv[3] ?? 'normal';
writeFileSync(pidFile, String(process.pid));

let buffer = '';
stdin.setEncoding('utf-8');
stdin.on('data', (chunk) => {
  buffer += chunk;
  parseBuffer();
});

function parseBuffer() {
  while (buffer.length > 0) {
    const match = buffer.match(/^Content-Length: (\d+)\r\n/);
    if (!match) {
      const next = buffer.search(/Content-Length:/);
      if (next > 0) { buffer = buffer.slice(next); continue; }
      break;
    }
    const len = parseInt(match[1], 10);
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) break;
    if (buffer.length < headerEnd + 4 + len) break;
    const content = buffer.slice(headerEnd + 4, headerEnd + 4 + len);
    buffer = buffer.slice(headerEnd + 4 + len);
    try { handle(JSON.parse(content)); } catch {}
  }
}

function send(msg) {
  const json = JSON.stringify(msg);
  stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json);
}

function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true } } });
  } else if (msg.method === 'textDocument/hover') {
    writeFileSync(pidFile + '.hover', '1');
    if (mode === 'hangs') return;
    send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'plaintext', value: 'ok' } } });
  } else if (msg.method === 'shutdown') {
    if (mode === 'ignores-shutdown') return;
    send({ jsonrpc: '2.0', id: msg.id, result: null });
  } else if (msg.method === 'exit') {
    if (mode === 'ignores-shutdown') return;
    process.exit(0);
  }
}
`;

let buildDir = '';
let builtMcp = '';
let fakeScript = '';
const dirs: string[] = [];

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), 'supertools-mcp-shutdown-build-'));
  const result = await Bun.build({
    entrypoints: [join(ROOT, 'src/mcp.ts')],
    outdir: buildDir,
    target: 'bun',
    format: 'esm',
  });
  if (!result.success) {
    throw new Error(`build of src/mcp.ts failed: ${result.logs.map(String).join('; ')}`);
  }
  builtMcp = join(buildDir, 'mcp.js');
  fakeScript = join(buildDir, 'fake-lsp.js');
  writeFileSync(fakeScript, FAKE_LSP, 'utf8');
}, 30_000);

afterAll(() => {
  for (const dir of [buildDir, ...dirs.splice(0)]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Waiter {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ByteStreamReader {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
}

interface ByteStream {
  getReader(): ByteStreamReader;
}

function createLineReader(stream: ByteStream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const waiters: Waiter[] = [];
  let buffer = '';
  let ended = false;

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) buffer += decoder.decode(value, { stream: true });

        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.trim().length > 0) {
            const waiter = waiters.shift();
            if (waiter) {
              clearTimeout(waiter.timer);
              waiter.resolve(line);
            } else {
              lines.push(line);
            }
          }
          newline = buffer.indexOf('\n');
        }
      }
    } catch {
      // A closed stream is handled by the finally block below.
    } finally {
      ended = true;
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('MCP stdout ended before the next response'));
      }
    }
  })();

  return {
    next(timeoutMs = 10_000): Promise<string> {
      const buffered = lines.shift();
      if (buffered !== undefined) return Promise.resolve(buffered);
      if (ended) return Promise.reject(new Error('MCP stdout already ended'));
      return new Promise<string>((resolveLine, reject) => {
        let waiter: Waiter | undefined;
        const timer = setTimeout(() => {
          if (waiter) {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
          }
          reject(new Error('Timed out waiting for an MCP response'));
        }, timeoutMs);
        waiter = { resolve: resolveLine, reject, timer };
        waiters.push(waiter);
      });
    },
    done: pump,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await Bun.sleep(20);
  }
  throw new Error(message);
}

function createProject(mode: string): { dir: string; pidFile: string; mainFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-mcp-shutdown-'));
  dirs.push(dir);
  const pidFile = join(dir, 'fake.pid');
  const mainFile = join(dir, 'main.fake');
  writeFileSync(mainFile, 'const a = 1;\n', 'utf8');
  const config = {
    lsp: {
      idleTimeoutMs: -1,
      servers: [
        {
          id: 'fake',
          command: ['bun', fakeScript, pidFile, mode],
          languageId: 'fake',
          extensions: ['.fake'],
          markers: [],
        },
      ],
    },
  };
  writeFileSync(join(dir, '.supertools.json'), JSON.stringify(config, null, 2), 'utf8');
  return { dir, pidFile, mainFile };
}

type Trigger = 'stdin' | 'SIGTERM' | 'SIGINT' | 'SIGHUP';

async function runShutdownCase(options: {
  mode: string;
  trigger: Trigger;
  waitsForResponse: boolean;
}): Promise<void> {
  const { dir, pidFile, mainFile } = createProject(options.mode);
  const proc = Bun.spawn(['bun', builtMcp, '--root', dir, '--groups', 'lsp'], {
    cwd: dir,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stderrPromise = new Response(proc.stderr).text();

  let fakePid: number | null = null;
  let mcpExited = false;
  const exitPromise = proc.exited.then((code) => {
    mcpExited = true;
    return code;
  });
  const responses = createLineReader(proc.stdout);
  const send = (message: unknown): void => {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  };

  let failure: Error | undefined;
  let exitCode: number | undefined;
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'supertools-shutdown-test', version: '0.0.0' },
      },
    });
    const init = JSON.parse(await responses.next(EXIT_LIMIT_MS)) as {
      id: number;
      error?: unknown;
    };
    expect(init.id).toBe(1);
    expect(init.error).toBeUndefined();

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'lsp_hover',
        arguments: { file_path: mainFile, line: 1, character: 1 },
      },
    });

    if (options.waitsForResponse) {
      const called = JSON.parse(await responses.next(EXIT_LIMIT_MS)) as {
        id: number;
        error?: unknown;
        result?: { isError?: boolean };
      };
      expect(called.id).toBe(2);
      expect(called.error).toBeUndefined();
      expect(called.result?.isError).toBeUndefined();
    } else {
      await waitUntil(
        () => existsSync(`${pidFile}.hover`),
        EXIT_LIMIT_MS,
        'hover call never reached the fake language server'
      );
    }

    await waitUntil(() => existsSync(pidFile), EXIT_LIMIT_MS, 'fake pid file was not written');
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(pid)).toBe(true);
    fakePid = pid;
    await waitUntil(
      () => isAlive(pid),
      EXIT_LIMIT_MS,
      'fake language server is not running before shutdown'
    );

    const started = Date.now();
    if (options.trigger === 'stdin') {
      proc.stdin.end();
    } else {
      proc.kill(options.trigger);
    }

    let timeoutError: Error | undefined;
    try {
      await waitUntil(
        () => mcpExited && !isAlive(pid),
        EXIT_LIMIT_MS,
        `still alive ${String(EXIT_LIMIT_MS)} ms after ${options.trigger}: MCP exited=${String(mcpExited)}, fake language server alive=${String(isAlive(pid))}`
      );
    } catch (error) {
      timeoutError = error as Error;
    }
    if (timeoutError) throw timeoutError;
    expect(Date.now() - started).toBeLessThanOrEqual(EXIT_LIMIT_MS);
    expect(isAlive(pid)).toBe(false);

    exitCode = await exitPromise;
  } catch (error) {
    failure = error as Error;
  } finally {
    try {
      proc.stdin.end();
    } catch {
      // stdin may already be closed
    }
    if (!mcpExited) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already gone
      }
      await Promise.race([exitPromise, Bun.sleep(1000)]);
    }
    if (fakePid !== null && isAlive(fakePid)) {
      try {
        process.kill(fakePid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }

  const stderr = await stderrPromise.catch(() => '');
  if (failure) {
    throw new Error(`${failure.message}\nMCP stderr:\n${stderr}`);
  }
  expect(exitCode).toBe(0);
}

describe('MCP shutdown', () => {
  it('ends the server and its language server when stdin closes', async () => {
    await runShutdownCase({ mode: 'normal', trigger: 'stdin', waitsForResponse: true });
  }, 15_000);

  it('ends the server and its language server on SIGTERM', async () => {
    await runShutdownCase({ mode: 'normal', trigger: 'SIGTERM', waitsForResponse: true });
  }, 15_000);

  it('ends the server and its language server on SIGINT', async () => {
    await runShutdownCase({ mode: 'normal', trigger: 'SIGINT', waitsForResponse: true });
  }, 15_000);

  it('ends the server and its language server on SIGHUP', async () => {
    await runShutdownCase({ mode: 'normal', trigger: 'SIGHUP', waitsForResponse: true });
  }, 15_000);

  it('ends a language server that ignores shutdown', async () => {
    await runShutdownCase({
      mode: 'ignores-shutdown',
      trigger: 'stdin',
      waitsForResponse: true,
    });
  }, 15_000);

  it('ends the server when a call is still running', async () => {
    await runShutdownCase({ mode: 'hangs', trigger: 'stdin', waitsForResponse: false });
  }, 15_000);
});

describe('MCP shutdown and running calls', () => {
  it('ends in order when the client stops reading', async () => {
    const { dir } = createProject('normal');
    // node's pipes: Bun's `stdout.cancel()` leaves the read end open
    const child = spawn('bun', [builtMcp, '--root', dir, '--groups', 'lsp'], { cwd: dir });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise((done) => child.on('exit', (code) => done(code)));
    await waitUntil(() => stderr.includes('server ready'), 8000, 'server not ready');
    child.stdout.destroy();
    const params = {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gone', version: '0.0.0' },
    };
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params })}\n`
    );
    const code = await Promise.race([exited, Bun.sleep(5000).then(() => 'alive')]);
    child.kill('SIGKILL');
    expect(stderr).not.toContain('EPIPE');
    expect(code).toBe(0);
  }, 20_000);

  it.skipIf(!Bun.which('php'))(
    'reports a linter that was cut off instead of no findings',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'supertools-lint-limit-'));
      dirs.push(dir);
      writeFileSync(join(dir, 'a.php'), '<?php\n');
      mkdirSync(join(dir, 'vendor/bin'), { recursive: true });
      writeFileSync(join(dir, 'vendor/bin/phpstan'), '<?php sleep(30);\n', { mode: 0o755 });
      const { floorMs, capMs } = lintLimits;
      Object.assign(lintLimits, { floorMs: 0, capMs: 200 });
      try {
        const result = await lintFileTool.execute(
          { file_path: join(dir, 'a.php'), linter: 'phpstan', directory: dir },
          { directory: dir, abort: new AbortController().signal } as never
        );
        expect(JSON.stringify(result)).toContain('did not finish within');
      } finally {
        Object.assign(lintLimits, { floorMs, capMs });
      }
    },
    45_000
  );

  it('keeps writing calls apart from those that may be cut off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supertools-write-'));
    const target = join(dir, 'out.txt');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const fake = (work: () => Promise<string>) =>
      tool({ description: 'fake', args: {}, execute: work });

    const built = await buildMcpServer({
      root: dir,
      toolMap: {
        batch_edit: fake(async () => {
          await held;
          writeFileSync(target, 'done');
          return 'ok';
        }),
        run_tests: fake(() => new Promise<string>(() => {})),
      },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await built.server.connect(serverSide);
    await client.connect(clientSide);
    void client.callTool({ name: 'batch_edit', arguments: {} }).catch(() => {});
    void client.callTool({ name: 'run_tests', arguments: {} }).catch(() => {});
    await waitUntil(() => built.inFlight.size() === 2, 2000, 'calls did not start');

    built.inFlight.close();
    expect(built.inFlight.writing()).toBe(1);
    await expect(client.callTool({ name: 'batch_edit', arguments: {} })).rejects.toThrow(
      'shutting down'
    );
    let written = false;
    const waiting = built.inFlight.written().then(() => (written = true));
    await Bun.sleep(300);
    expect(written).toBe(false);
    release();
    await waiting;
    expect(readFileSync(target, 'utf8')).toBe('done');

    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops the process group of a running command', async () => {
    useProcessGroups();
    const proc = spawnTracked(['sh', '-c', 'sleep 30 & wait'], { stdout: 'pipe', stderr: 'pipe' });
    await Bun.sleep(100);
    expect(signalGroup(proc.pid, 0)).toBe(true);
    stopChildren('SIGKILL');
    await waitUntil(() => !signalGroup(proc.pid, 0), 3000, 'the group is still there');
  });
});
