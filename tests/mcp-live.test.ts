// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGate } from '../src/lib/gate';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-mcp-live-'));
  dirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(['git', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${exitCode}): ${err || out}`);
  }
}

async function makeRepo(): Promise<string> {
  const dir = tempDir();
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.email', 'mcp@test.local']);
  await git(dir, ['config', 'user.name', 'MCP Test']);
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'init']);
  return dir;
}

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
      return new Promise<string>((resolve, reject) => {
        let waiter: Waiter | undefined;
        const timer = setTimeout(() => {
          if (waiter) {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
          }
          reject(new Error('Timed out waiting for an MCP response'));
        }, timeoutMs);
        waiter = { resolve, reject, timer };
        waiters.push(waiter);
      });
    },
    done: pump,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP stdio live', () => {
  it('lists the 4 gate tools and runs gate_verify over stdio', async () => {
    const dir = await makeRepo();
    const gate = await runGate([{ name: 'ok', command: ['true'] }], { cwd: dir });
    expect(gate.overall).toBe('green');

    const entry = fileURLToPath(new URL('../src/mcp.ts', import.meta.url));
    const proc = Bun.spawn(['bun', entry, '--root', dir], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderrPromise = new Response(proc.stderr).text();
    const responses = createLineReader(proc.stdout);
    const send = (message: unknown): void => {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
    };

    let exitCode: number | undefined;
    let failure: Error | undefined;
    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'supertools-test', version: '0.0.0' },
        },
      });
      const init = JSON.parse(await responses.next()) as { id: number; error?: unknown };
      expect(init.id).toBe(1);
      expect(init.error).toBeUndefined();

      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listed = JSON.parse(await responses.next()) as {
        id: number;
        result: {
          tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
        };
      };
      expect(listed.id).toBe(2);
      expect(listed.result.tools.map((tool) => tool.name)).toEqual([
        'gate_run',
        'gate_verify',
        'lint_file',
        'run_tests',
      ]);
      for (const tool of listed.result.tools) {
        expect(typeof tool.description).toBe('string');
        expect(tool.description.length).toBeGreaterThan(0);
        expect(tool.inputSchema.type).toBe('object');
        expect(typeof tool.inputSchema.properties).toBe('object');
      }

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'gate_verify', arguments: {} },
      });
      const called = JSON.parse(await responses.next()) as {
        id: number;
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      expect(called.id).toBe(3);
      expect(called.result.isError).toBeUndefined();
      expect(called.result.content[0].type).toBe('text');
      expect(called.result.content[0].text).toContain('fresh-green');
    } finally {
      try {
        proc.stdin.end();
      } catch {
        // stdin may already be closed.
      }
      const exited = await Promise.race([
        proc.exited,
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
      ]);
      if (exited === 'timeout') {
        proc.kill();
        await proc.exited;
        const stderr = await stderrPromise;
        failure = new Error(`MCP server did not exit after stdin closed; stderr: ${stderr}`);
      } else {
        exitCode = exited;
      }
      await stderrPromise;
    }

    if (failure) throw failure;
    expect(exitCode).toBe(0);
  });
});
