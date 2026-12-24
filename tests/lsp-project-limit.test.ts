// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isInProject } from '../src/lib/project-boundary';
import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { fileOutlineTool } from '../src/tools/file-outline';
import { toolString } from './helpers';

const ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'PATH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
];

let saved: Array<[string, string | undefined]>;
let base: string;
let repo: string;
let tree: string;
let other: string;
let otherTree: string;
let plain: string;

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(
    ['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null' } }
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function createRepo(dir: string, worktree: string): void {
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'sub', 'b.ts'), 'export const b = 1;\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'worktree', 'add', '-q', worktree);
}

/** A worktree entry as a repository could bring it along. */
function craftEntry(gitDir: string, name: string, gitdir: string): void {
  const entry = join(gitDir, 'worktrees', name);
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, 'gitdir'), `${gitdir}\n`);
  writeFileSync(join(entry, 'commondir'), '../..\n');
  writeFileSync(join(entry, 'HEAD'), 'ref: refs/heads/main\n');
}

function allow(folders: unknown[], configHome = join(base, 'config')): void {
  mkdirSync(join(configHome, 'four-mcp-supertools'), { recursive: true });
  writeFileSync(
    join(configHome, 'four-mcp-supertools', 'config.json'),
    JSON.stringify({ lsp: { allowedFolders: folders } })
  );
}

beforeEach(() => {
  saved = ENV_KEYS.map((key) => [key, process.env[key]]);
  base = realpathSync(mkdtempSync(join(tmpdir(), 'supertools-limit-')));
  repo = join(base, 'repo');
  tree = join(base, 'tree');
  other = join(base, 'other');
  otherTree = join(base, 'other-tree');
  plain = join(base, 'plain');
  createRepo(repo, tree);
  createRepo(other, otherTree);
  mkdirSync(join(plain, 'sub'), { recursive: true });
  process.env.XDG_CONFIG_HOME = join(base, 'config');
  resetLspRegistry();
});

afterEach(async () => {
  await getLspRegistry().shutdownAll();
  resetLspRegistry();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** Nothing of the other repository, checkout or plain folder is in reach. */
function expectClosed(context: string): void {
  for (const path of [join(other, 'a.ts'), join(otherTree, 'a.ts'), join(plain, 'x.ts')]) {
    expect([path, isInProject(context, path)]).toEqual([path, false]);
  }
}

describe('project limit: checkout and worktrees', () => {
  it('covers the whole checkout from a subfolder', () => {
    expect(isInProject(join(repo, 'sub'), join(repo, 'a.ts'))).toBe(true);
    expectClosed(join(repo, 'sub'));
  });

  it('covers the worktrees from the main checkout, also for new files', () => {
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
    expect(isInProject(join(repo, 'sub'), join(tree, 'new', 'later.ts'))).toBe(true);
    expectClosed(repo);
  });

  it('covers the main checkout and further worktrees from a worktree', () => {
    const second = join(base, 'second');
    git(repo, 'worktree', 'add', '-q', second);
    expect(isInProject(join(tree, 'sub'), join(repo, 'a.ts'))).toBe(true);
    expect(isInProject(tree, join(second, 'a.ts'))).toBe(true);
    expectClosed(tree);
  });

  it('still judges a link inside a worktree by its target', () => {
    symlinkSync(join(other, 'a.ts'), join(tree, 'link.ts'));
    expect(isInProject(repo, join(tree, 'link.ts'))).toBe(false);
  });

  it('keeps the context directory as the limit without git', () => {
    expect(isInProject(join(plain, 'sub'), join(plain, 'x.ts'))).toBe(false);
    expect(isInProject(join(plain, 'sub'), join(plain, 'sub', 'x.ts'))).toBe(true);
  });

  it('ignores a repository owned by someone else', () => {
    const uid = spyOn(process, 'getuid').mockReturnValue(424242);
    try {
      expect(isInProject(join(repo, 'sub'), join(repo, 'a.ts'))).toBe(false);
      expect(isInProject(repo, join(tree, 'a.ts'))).toBe(false);
    } finally {
      uid.mockRestore();
    }
  });

  it('widens nothing when the checkout holds the home directory', () => {
    // A dotfiles repository as home, or one above it (as with a repository at `/`).
    for (const home of [repo, join(repo, 'sub', 'me')]) {
      mkdirSync(home, { recursive: true });
      process.env.HOME = home;
      const context = join(repo, 'sub');
      expect(isInProject(context, join(repo, 'a.ts'))).toBe(false);
      expect(isInProject(context, join(tree, 'a.ts'))).toBe(false);
      expect(isInProject(context, join(context, 'b.ts'))).toBe(true);
    }
  });

  it('drops a main checkout that holds the home directory', () => {
    for (const home of [repo, join(repo, 'sub', 'me')]) {
      mkdirSync(home, { recursive: true });
      process.env.HOME = home;
      expect(isInProject(tree, join(repo, 'a.ts'))).toBe(false);
      expect(isInProject(tree, join(tree, 'a.ts'))).toBe(true);
    }
  });

  it('drops a linked worktree that holds the home directory', () => {
    const second = join(base, 'second');
    git(repo, 'worktree', 'add', '-q', second);
    for (const home of [tree, join(tree, 'sub', 'me')]) {
      mkdirSync(home, { recursive: true });
      process.env.HOME = home;
      expect(isInProject(repo, join(tree, 'a.ts'))).toBe(false);
      expect(isInProject(repo, join(second, 'a.ts'))).toBe(true);
    }
  });

  it('lets a tool work in a worktree, also as its base directory', async () => {
    const ctx = { directory: join(repo, 'sub'), abort: new AbortController().signal } as never;
    const run = async (args: Record<string, unknown>) =>
      toolString(await fileOutlineTool.execute(args as never, ctx));
    expect(await run({ path: join(tree, 'a.ts') })).not.toContain('outside the project');
    expect(await run({ path: 'a.ts', directory: tree })).not.toContain('outside the project');
    expect(await run({ path: 'a.ts', directory: other })).toContain('outside the project');
  });
});

describe('project limit: a repository cannot widen it', () => {
  it('ignores a worktree entry naming another repository, worktree or folder', () => {
    craftEntry(join(repo, '.git'), 'repo', join(other, '.git'));
    craftEntry(join(repo, '.git'), 'linked', join(otherTree, '.git'));
    craftEntry(join(repo, '.git'), 'folder', join(plain, '.git'));
    expectClosed(repo);
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
  });

  it('ignores a worktrees folder linked to another repository', () => {
    rmSync(join(repo, '.git', 'worktrees'), { recursive: true });
    symlinkSync(join(other, '.git', 'worktrees'), join(repo, '.git', 'worktrees'));
    expectClosed(repo);
  });

  it('ignores a commondir file in the .git folder', () => {
    writeFileSync(join(repo, '.git', 'commondir'), `${join(other, '.git')}\n`);
    expectClosed(repo);
  });

  it('ignores a .git that is a link to another repository', () => {
    const fake = join(base, 'fake');
    mkdirSync(fake);
    symlinkSync(join(other, '.git'), join(fake, '.git'));
    expectClosed(fake);
  });

  it('ignores a .git file pointing elsewhere', () => {
    for (const target of [join(other, '.git'), join(other, '.git', 'worktrees', 'other-tree')]) {
      const fake = join(repo, 'sub');
      writeFileSync(join(fake, '.git'), `gitdir: ${target}\n`);
      expectClosed(fake);
    }
  });

  it('ignores core.worktree', () => {
    git(repo, 'config', 'core.worktree', other);
    expectClosed(repo);
    expectClosed(join(repo, 'sub'));
  });

  it('ignores GIT_DIR and friends in the environment', () => {
    process.env.GIT_DIR = join(other, '.git');
    process.env.GIT_WORK_TREE = other;
    process.env.GIT_COMMON_DIR = join(other, '.git');
    process.env.GIT_CEILING_DIRECTORIES = base;
    const config = join(base, 'gitconfig');
    writeFileSync(config, `[core]\n\tworktree = ${other}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.worktree';
    process.env.GIT_CONFIG_VALUE_0 = other;
    expectClosed(repo);
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
  });

  it('runs nothing the repository configures', () => {
    const marker = join(base, 'ran');
    const script = join(repo, 'run.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(script, 0o755);
    for (const key of ['core.fsmonitor', 'core.pager', 'alias.worktree']) {
      git(repo, 'config', key, key.startsWith('alias') ? `!${script}` : script);
    }
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not take git from another checkout of the repository', () => {
    const marker = join(base, 'ran');
    for (const checkout of [repo, tree]) {
      mkdirSync(join(checkout, 'bin'));
      writeFileSync(join(checkout, 'bin', 'git'), `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(join(checkout, 'bin', 'git'), 0o755);
    }
    const path = process.env.PATH;
    process.env.PATH = `${join(repo, 'bin')}:${path}`;
    expect(isInProject(tree, join(repo, 'a.ts'))).toBe(true);
    process.env.PATH = `${join(tree, 'bin')}:${path}`;
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not read a pointer that is not a small plain file', () => {
    const pointer = join(repo, '.git', 'worktrees', 'tree', 'commondir');
    rmSync(pointer);
    expect(Bun.spawnSync(['mkfifo', pointer]).exitCode).toBe(0);
    expect(isInProject(tree, join(repo, 'a.ts'))).toBe(false);
  });

  it('does not take git from the project', () => {
    const marker = join(base, 'ran');
    mkdirSync(join(repo, 'bin'));
    writeFileSync(join(repo, 'bin', 'git'), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(repo, 'bin', 'git'), 0o755);
    process.env.PATH = `${join(repo, 'bin')}:${process.env.PATH}`;
    expect(isInProject(repo, join(tree, 'a.ts'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("project limit: the user's own list", () => {
  it('adds the listed folders, with or without git', () => {
    allow([other]);
    expect(isInProject(repo, join(other, 'a.ts'))).toBe(true);
    expect(isInProject(join(plain, 'sub'), join(other, 'a.ts'))).toBe(true);
    expect(isInProject(repo, join(otherTree, 'a.ts'))).toBe(false);
  });

  it('skips relative and non-string entries', () => {
    allow(['../other', '.', 7]);
    expectClosed(repo);
  });

  it('is never read from inside a worktree of the repository', () => {
    allow([other], join(tree, '.config'));
    process.env.XDG_CONFIG_HOME = join(tree, '.config');
    expect(isInProject(repo, join(other, 'a.ts'))).toBe(false);
    expect(isInProject(join(repo, 'sub'), join(other, 'a.ts'))).toBe(false);
  });

  it('is not read by a session in a folder above the home directory', () => {
    const home = join(plain, 'home');
    allow([other], join(home, '.config'));
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    expect(isInProject(plain, join(other, 'a.ts'))).toBe(false);
    expect(isInProject(home, join(other, 'a.ts'))).toBe(true);
  });

  it('is never read from inside the project', () => {
    allow([other], join(repo, '.config'));
    writeFileSync(
      join(repo, '.supertools.json'),
      JSON.stringify({ lsp: { allowedFolders: [other] } })
    );
    process.env.XDG_CONFIG_HOME = join(repo, '.config');
    expectClosed(repo);
    expectClosed(join(repo, 'sub'));

    // Nor through a link from the user's config folder into the project.
    mkdirSync(join(base, 'config'));
    symlinkSync(
      join(repo, '.config', 'four-mcp-supertools'),
      join(base, 'config', 'four-mcp-supertools')
    );
    process.env.XDG_CONFIG_HOME = join(base, 'config');
    expectClosed(repo);
  });
});
