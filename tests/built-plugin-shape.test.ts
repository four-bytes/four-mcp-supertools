// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// The V2 entry is not type-checked against `@opencode/plugin`, so this loads the
// built file and checks what OpenCode reads from it.

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import packageJson from '../package.json';

const ROOT = resolve(import.meta.dir, '..');
const work = mkdtempSync(join(tmpdir(), 'supertools-built-'));
const outdir = join(work, 'dist');

interface Registration {
  name: string;
  description: string;
  input: { type?: string };
  execute: unknown;
}

interface BuiltPlugin {
  id: string;
  setup: (context: unknown) => Promise<unknown>;
  server: (context: unknown, options: unknown) => Promise<Record<string, unknown>>;
}

let built: { default: BuiltPlugin };

beforeAll(async () => {
  // Same settings as the plugin entry in scripts/build.ts.
  const result = await Bun.build({
    entrypoints: [join(ROOT, 'src/four-opencode-supertools.ts')],
    outdir,
    target: 'bun',
    format: 'esm',
    splitting: true,
  });
  expect(result.success).toBe(true);
  built = await import(join(outdir, basename(packageJson.exports['./server'].import)));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('built plugin', () => {
  // A bundler inlines what it can resolve, so the build cannot show this.
  it('takes nothing but types from @opencode/plugin', () => {
    expect(JSON.stringify(packageJson)).not.toContain('"@opencode/plugin":');
    const sources = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' });
    for (const file of sources.filter((name) => name.endsWith('.ts'))) {
      expect(readFileSync(join(ROOT, 'src', file), 'utf8')).not.toMatch(
        /(^\s*import\s+(?!type\b)[^;]*?from\s*|import\s*\(\s*|require\s*\(\s*)["']@opencode\/plugin["'/]/m
      );
    }
  });

  it('has only a default export with id, setup and server', () => {
    expect(Object.keys(built)).toEqual(['default']);
    expect(Object.keys(built.default).sort()).toEqual(['id', 'server', 'setup']);
    expect(built.default.id).toBe('four-mcp-supertools');
    expect(typeof built.default.setup).toBe('function');
    expect(typeof built.default.server).toBe('function');
  });

  it('registers tools through setup and returns a cleanup function', async () => {
    const registered: Registration[] = [];
    const cleanup = await built.default.setup({
      options: {},
      location: { directory: work, project: { directory: work } },
      tool: {
        transform: async (callback: (editor: { add: (tool: Registration) => void }) => void) => {
          callback({ add: (tool) => registered.push(tool) });
        },
      },
    });

    expect(registered.length).toBeGreaterThan(0);
    for (const tool of registered) {
      expect(typeof tool.name).toBe('string');
      expect(typeof tool.description).toBe('string');
      expect(tool.input.type).toBe('object');
      expect(typeof tool.execute).toBe('function');
    }
    expect(typeof cleanup).toBe('function');
    await (cleanup as () => Promise<void>)();
  });

  it('returns a tool map and a dispose function from server', async () => {
    const hooks = await built.default.server({ directory: work, worktree: work }, {});

    expect(Object.keys(hooks).sort()).toEqual(['dispose', 'tool']);
    expect(Object.keys(hooks['tool'] as object).length).toBeGreaterThan(0);
  });
});
