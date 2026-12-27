// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { changeRoutePathTool } from '../src/tools/change-route-path';
import { rustSsrTool } from '../src/tools/rust-ssr';

const ROUTE = "<?php\n\nclass A\n{\n    #[Route('/old')]\n    public function a(): void {}\n}\n";

let base: string;
let project: string;
let worktree: string;
let outside: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function write(path: string, content: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  return path;
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'supertools-paths-')));
  project = join(base, 'project');
  worktree = join(base, 'worktree');
  outside = join(base, 'outside');

  write(join(project, 'src', 'A.php'), ROUTE);
  git(project, 'init', '-q');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'init');
  git(project, 'worktree', 'add', '-q', worktree);

  write(join(outside, 'B.php'), ROUTE);
  write(join(outside, 'Cargo.toml'), '[package]\nname = "o"\nversion = "0.1.0"\n');
  symlinkSync(outside, join(project, 'dir-link'));
  symlinkSync(join(outside, 'B.php'), join(project, 'file-link.php'));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function mockCtx(dir: string, extra: Record<string, unknown> = {}) {
  return {
    sessionID: 's',
    messageID: 'm',
    agent: 'a',
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => ({}),
    ask: async () => {},
    ...extra,
  };
}

async function routes(args: Record<string, unknown>) {
  const raw = await changeRoutePathTool.execute(
    { oldPath: '/old', newPath: '/new', ...args } as never,
    mockCtx(project) as never
  );
  return JSON.parse(typeof raw === 'string' ? raw : raw.output);
}

async function ssr(context: string, directory?: string) {
  const calls: string[] = [];
  const rustAnalyzerRunner = async (_args: string[], options: { cwd: string }) => {
    calls.push(options.cwd);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const raw = await rustSsrTool.execute(
    { mode: 'search', pattern: 'foo()', directory } as never,
    mockCtx(context, { rustAnalyzerRunner }) as never
  );
  return { output: JSON.parse((raw as { output: string }).output), calls };
}

describe('change_route_path path check', () => {
  it('refuses a directory that leaves the project', async () => {
    for (const directory of [outside, '../outside', 'dir-link']) {
      const result = await routes({ directory });

      expect(result.success).toBe(false);
      expect(result.error).toContain('outside the project');
    }
    expect(readFileSync(join(outside, 'B.php'), 'utf-8')).toBe(ROUTE);
  });

  it('refuses listed files that leave the project', async () => {
    const files = [join(outside, 'B.php'), '../outside/C.php', 'file-link.php', 'dir-link/B.php'];
    const result = await routes({ files });

    expect(result.success).toBe(false);
    expect(result.changedFiles).toBe(0);
    expect(result.failedFiles).toHaveLength(files.length);
    for (const failed of result.failedFiles) expect(failed.error).toContain('outside the project');
    expect(readFileSync(join(outside, 'B.php'), 'utf-8')).toBe(ROUTE);
  });

  it('accepts a listed file inside the project that is not in normal form', async () => {
    const result = await routes({ files: [`${project}/src/../src/A.php`], preview: true });

    expect(result.success).toBe(true);
    expect(result.changedFiles).toBe(1);
  });

  it('works in a worktree next to the main checkout', async () => {
    for (const directory of [worktree, relative(project, worktree)]) {
      const result = await routes({ directory, preview: true });

      expect(result.success).toBe(true);
      expect(result.changedFiles).toBe(1);
    }
  });
});

describe('rust_ssr path check', () => {
  it('refuses a directory that leaves the project', async () => {
    for (const directory of [outside, '../outside', 'dir-link']) {
      const { output, calls } = await ssr(project, directory);

      expect(output.error).toBe('outside-project');
      expect(calls).toEqual([]);
    }
  });

  it('refuses a Cargo root above the project', async () => {
    const inner = join(outside, 'inner');
    mkdirSync(inner, { recursive: true });
    const { output, calls } = await ssr(inner);

    expect(output.error).toBe('outside-project');
    expect(calls).toEqual([]);
  });

  it('works in a worktree next to the main checkout', async () => {
    write(join(worktree, 'Cargo.toml'), '[package]\nname = "w"\nversion = "0.1.0"\n');
    const { output, calls } = await ssr(project, worktree);

    expect(output.error).toBeUndefined();
    expect(calls).toEqual([worktree]);
  });
});
