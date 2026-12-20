// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect } from 'bun:test';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildToolMap } from '../src/lib/modules/registry';
import { main } from '../src/mcp';
import { assertRoot, parseArgs, parseGroups, USAGE, UsageError } from '../src/mcp/args';

const fixture = (path: string) => new URL(`./fixtures/${path}`, import.meta.url).pathname;

function capture() {
  const out = { stdout: '', stderr: '' };
  return {
    out,
    io: {
      stdout: (text: string) => {
        out.stdout += text;
      },
      stderr: (text: string) => {
        out.stderr += text;
      },
    },
  };
}

function usageError(fn: () => unknown): UsageError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return error as UsageError;
  }
  throw new Error('expected UsageError');
}

describe('MCP args — flags and groups', () => {
  it('defaults to the gate group', () => {
    expect(parseArgs([])).toEqual({
      root: undefined,
      groups: { kind: 'list', ids: ['gate'] },
      listTools: false,
      help: false,
    });
  });

  it('parses --root and --groups forms', () => {
    expect(parseArgs(['--root', '/tmp/project']).root).toBe('/tmp/project');
    expect(parseArgs(['--root=/tmp/project']).root).toBe('/tmp/project');
    expect(parseArgs(['--groups', 'auto']).groups).toEqual({ kind: 'auto' });
    expect(parseArgs(['--groups=core,gate']).groups).toEqual({
      kind: 'list',
      ids: ['core', 'gate'],
    });
    expect(parseArgs(['--list-tools', '-h'])).toMatchObject({ listTools: true, help: true });
  });

  it('trims, validates and dedupes group ids', () => {
    expect(parseGroups(' core, gate ,core ')).toEqual({ kind: 'list', ids: ['core', 'gate'] });
  });

  it('rejects unknown groups, naming the id and known ids', () => {
    const error = usageError(() => parseGroups('nope'));
    expect(error.message).toContain('nope');
    expect(error.message).toContain('gate');
    expect(error.message).toContain('core');
  });

  it('rejects empty lists, empty tokens and combined auto', () => {
    const empty = usageError(() => parseGroups('  '));
    const token = usageError(() => parseGroups('core,,gate'));
    const combined = usageError(() => parseGroups('auto,core'));
    expect(empty.message).toContain('at least one');
    expect(token.message).toContain('empty');
    expect(combined.message).toContain('alone');
  });

  it('rejects missing flag values, unknown flags and positional args', () => {
    expect(usageError(() => parseArgs(['--root'])).message).toContain('needs a value');
    expect(usageError(() => parseArgs(['--root='])).message).toContain('needs a value');
    expect(usageError(() => parseArgs(['--groups'])).message).toContain('needs a value');
    expect(usageError(() => parseArgs(['--groups='])).message).toContain('needs a value');
    expect(usageError(() => parseArgs(['--wat'])).message).toContain('Unknown flag');
    const positional = usageError(() => parseArgs(['project']));
    expect(positional.message).toContain('the server takes flags only');
  });
});

describe('assertRoot', () => {
  it('requires a value and an existing readable directory', () => {
    const missingValue = usageError(() => assertRoot(undefined, '/tmp'));
    const blankValue = usageError(() => assertRoot('   ', '/tmp'));
    expect(missingValue.message).toContain('--root is required');
    expect(blankValue.message).toContain('--root is required');

    const missing = join(tmpdir(), 'supertools-mcp-root-that-does-not-exist-186');
    const missingError = usageError(() => assertRoot(missing, '/tmp'));
    expect(missingError.message).toContain('does not exist');

    const file = fixture('typescript/tsconfig.json');
    const fileError = usageError(() => assertRoot(file, '/tmp'));
    expect(fileError.message).toContain('is not a directory');
  });

  it('resolves a relative root and returns the absolute path', () => {
    const dir = fixture('typescript');
    expect(assertRoot(dir, '/tmp')).toBe(resolve('/tmp', dir));
    expect(assertRoot('.', '/tmp')).toBe('/tmp');
  });

  it('maps access failures through the injectable filesystem', () => {
    const okStat = { statSync: () => ({ isDirectory: () => true }) };

    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const deniedError = usageError(() =>
      assertRoot('/x', '/tmp', {
        ...okStat,
        accessSync: () => {
          throw denied;
        },
      })
    );
    expect(deniedError.message).toContain('permission denied');

    const ioError = Object.assign(new Error('io'), { code: 'EIO' });
    const otherError = usageError(() =>
      assertRoot('/x', '/tmp', {
        ...okStat,
        accessSync: () => {
          throw ioError;
        },
      })
    );
    expect(otherError.message).toContain('cannot be inspected');
    expect(otherError.message).toContain('EIO');
  });
});

describe('MCP main — terminal modes', () => {
  it('prints the 4 gate tools for --list-tools without --groups', async () => {
    const { out, io } = capture();
    const code = await main(['--list-tools'], io);

    expect(code).toBe(0);
    expect(out.stdout).toBe('gate_run\ngate_verify\nlint_file\nrun_tests\n');
    expect(out.stderr).toBe('');
  });

  it('prints exactly the core group without gate safety net', async () => {
    const { out, io } = capture();
    const code = await main(['--groups', 'core', '--list-tools'], io);

    expect(code).toBe(0);
    const names = out.stdout.trim().split('\n');
    expect(names).toHaveLength(7);
    expect(names).not.toContain('gate_run');
  });

  it('prints USAGE for --help without requiring a root', async () => {
    const { out, io } = capture();
    const code = await main(['--help'], io);

    expect(code).toBe(0);
    expect(out.stdout).toBe(USAGE);
    expect(out.stdout).toContain('--root');
    expect(out.stdout).toContain('--groups');
    expect(out.stderr).toBe('');
  });

  it('returns exit 2 and names an unknown group', async () => {
    const { out, io } = capture();
    const code = await main(['--groups', 'nope', '--list-tools'], io);

    expect(code).toBe(2);
    expect(out.stdout).toBe('');
    expect(out.stderr).toContain('nope');
    expect(out.stderr).toContain('Unknown module group');
    expect(out.stderr).toContain(USAGE);
  });

  it('requires --root in server mode and validates a supplied root for --list-tools', async () => {
    const missing = join(tmpdir(), 'supertools-mcp-missing-server-root-186');

    const server = capture();
    expect(await main([], server.io)).toBe(2);
    expect(server.out.stdout).toBe('');
    expect(server.out.stderr).toContain('--root is required');

    const badServer = capture();
    expect(await main(['--root', missing], badServer.io)).toBe(2);
    expect(badServer.out.stdout).toBe('');
    expect(badServer.out.stderr).toContain('does not exist');

    const list = capture();
    expect(await main(['--root', missing, '--list-tools'], list.io)).toBe(2);
    expect(list.out.stdout).toBe('');
    expect(list.out.stderr).toContain('does not exist');
  });

  it('prints the opencode auto tool set for --groups auto on fixtures', async () => {
    for (const name of ['typescript', 'php/composer', 'go']) {
      const dir = fixture(name);
      const direct = await buildToolMap({ modules: 'auto' }, { directory: dir, logger: () => {} });

      const { out, io } = capture();
      const code = await main(['--root', dir, '--groups', 'auto', '--list-tools'], io);

      expect(code).toBe(0);
      expect(out.stdout.trim().split('\n').sort()).toEqual(Object.keys(direct).sort());
    }
  });
});
