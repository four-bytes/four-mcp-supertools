// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildSsrRule,
  collectRustFiles,
  countLineChanges,
  diffRustSnapshots,
  locateSearchMatches,
  mapRustAnalyzerFailure,
  restoreRustSnapshot,
  rustAnalyzerAvailable,
  type RustAnalyzerRunner,
  type RustSourceFile,
} from '../src/lib/rust-ssr';
import { rustSsrTool } from '../src/tools/rust-ssr';
import { toolObject } from './helpers';

const CARGO = '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n';

const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'rust-ssr-test-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockCtx(
  dir: string,
  seams: { rustAnalyzerRunner?: RustAnalyzerRunner; rustAnalyzerAvailable?: boolean } = {}
) {
  return {
    sessionID: 'test-session',
    messageID: 'test-message',
    agent: 'test-agent',
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => ({}),
    ask: async () => {},
    ...seams,
  };
}

type ExecuteArgs = Parameters<typeof rustSsrTool.execute>[0];

function runTool(args: Partial<ExecuteArgs>, ctx: ReturnType<typeof mockCtx>) {
  return rustSsrTool.execute(args as ExecuteArgs, ctx);
}

function parseOutput<T = Record<string, unknown>>(result: unknown): T {
  return JSON.parse((result as { output: string }).output) as T;
}

describe('buildSsrRule', () => {
  it('returns a pre-composed rule trimmed', () => {
    expect(buildSsrRule('  $a ==>> $b  ')).toBe('$a ==>> $b');
  });

  it('composes pattern and replacement', () => {
    expect(buildSsrRule('$a', '$b')).toBe('$a ==>> $b');
  });

  it('throws without a replacement when the pattern has no ==>>', () => {
    expect(() => buildSsrRule('$a')).toThrow();
    expect(() => buildSsrRule('$a', '   ')).toThrow();
  });

  it('throws for an empty pattern', () => {
    expect(() => buildSsrRule('', '$b')).toThrow();
  });
});

describe('mapRustAnalyzerFailure', () => {
  it('maps a parse error to invalid-pattern', () => {
    const failure = mapRustAnalyzerFailure(
      2,
      "can't parse `pattern`, Parse error: Not a valid Rust expression"
    );
    expect(failure.error).toBe('invalid-pattern');
    expect(failure.exitCode).toBe(2);
    expect(failure.message).toContain('parse');
  });

  it('maps "no projects" to no-project', () => {
    expect(mapRustAnalyzerFailure(1, 'Error: no projects\n\nStack backtrace:\n').error).toBe(
      'no-project'
    );
  });

  it('maps a failed path resolution to unresolved-pattern', () => {
    expect(
      mapRustAnalyzerFailure(1, 'Error: Parse error: Failed to resolve path `x`\n').error
    ).toBe('unresolved-pattern');
  });

  it('maps exit 101 and panic text to internal-error', () => {
    expect(mapRustAnalyzerFailure(101, 'anything').error).toBe('internal-error');
    expect(mapRustAnalyzerFailure(1, 'thread main panicked at hi\nStack backtrace:\n').error).toBe(
      'internal-error'
    );
  });

  it('falls back to rust-analyzer-failed', () => {
    const failure = mapRustAnalyzerFailure(1, 'something odd went wrong');
    expect(failure.error).toBe('rust-analyzer-failed');
    expect(failure.message).toBe('something odd went wrong');
  });
});

describe('countLineChanges', () => {
  it('returns zero for identical content', () => {
    expect(countLineChanges('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0 });
  });

  it('counts an appended line', () => {
    expect(countLineChanges('a\n', 'a\nb\n')).toEqual({ added: 1, removed: 0 });
  });

  it('counts a removed line', () => {
    expect(countLineChanges('a\nb\n', 'a\n')).toEqual({ added: 0, removed: 1 });
  });

  it('counts a replaced line as one add and one remove', () => {
    expect(countLineChanges('a\nb\n', 'a\nc\n')).toEqual({ added: 1, removed: 1 });
  });

  it('keeps an inserted middle line distinct from the common suffix', () => {
    expect(countLineChanges('a\nc\n', 'a\nb\nc\n')).toEqual({ added: 1, removed: 0 });
  });
});

describe('locateSearchMatches', () => {
  it('maps single-line matches to path:line', () => {
    const files = [
      {
        path: '/p/src/lib.rs',
        content: 'fn a() { c.set_style(1); }\nfn b() { c.set_style(2); }\n',
      },
    ];
    const result = locateSearchMatches('c.set_style(1)\nc.set_style(2)\n', files);

    expect(result.unlocated).toBe(0);
    expect(result.matches).toEqual([
      { file: '/p/src/lib.rs', line: 1, text: 'c.set_style(1)' },
      { file: '/p/src/lib.rs', line: 2, text: 'c.set_style(2)' },
    ]);
  });

  it('maps a multi-line block to the start line', () => {
    const files = [
      {
        path: '/p/src/lib.rs',
        content: 'pub fn demo() {\n    if x > 0 {\n        let y = 1;\n    }\n}\n',
      },
    ];
    const result = locateSearchMatches('if x > 0 {\n        let y = 1;\n    }\n', files);

    expect(result.unlocated).toBe(0);
    expect(result.matches).toEqual([{ file: '/p/src/lib.rs', line: 2, text: 'if x > 0 {' }]);
  });

  it('maps duplicate snippets to successive occurrences', () => {
    const files = [{ path: '/p/a.rs', content: 'foo();\nbar();\nfoo();\n' }];
    const result = locateSearchMatches('foo();\nfoo();\n', files);

    expect(result.unlocated).toBe(0);
    expect(result.matches.map((match) => match.line)).toEqual([1, 3]);
  });

  it('counts output that matches no file as unlocated', () => {
    const files = [{ path: '/p/a.rs', content: 'foo();\n' }];
    const result = locateSearchMatches('bar();\n', files);

    expect(result.matches).toHaveLength(0);
    expect(result.unlocated).toBe(1);
  });

  it('honours the limit', () => {
    const files = [{ path: '/p/a.rs', content: 'foo();\nbar();\nfoo();\nbaz();\nfoo();\n' }];
    const result = locateSearchMatches('foo();\nfoo();\nfoo();\n', files, 2);

    expect(result.matches).toHaveLength(2);
  });

  it('does not match a substring of a Unicode identifier', () => {
    const files = [{ path: '/p/a.rs', content: 'éfoo();\nfoo();\n' }];
    const result = locateSearchMatches('foo();\n', files);

    expect(result.unlocated).toBe(0);
    expect(result.matches).toEqual([{ file: '/p/a.rs', line: 2, text: 'foo();' }]);
  });
});

describe('collectRustFiles', () => {
  it('refuses a snapshot above the byte budget', () => {
    const dir = makeProject({ 'a.rs': '1234567890\n' });

    expect(() => collectRustFiles(dir, 100, 5)).toThrow(/exceeds 5 bytes/);
  });
});

describe('diffRustSnapshots', () => {
  it('summarises modified, added and deleted files relative to the root', () => {
    const before: RustSourceFile[] = [
      { path: '/r/a.rs', content: 'a\nb\n' },
      { path: '/r/old.rs', content: 'gone\n' },
    ];
    const after: RustSourceFile[] = [
      { path: '/r/a.rs', content: 'a\nc\n' },
      { path: '/r/new.rs', content: 'x\ny\n' },
    ];

    const diff = diffRustSnapshots(before, after, '/r');

    expect(diff.files).toEqual([
      { file: 'a.rs', added: 1, removed: 1 },
      { file: 'new.rs', added: 2, removed: 0 },
      { file: 'old.rs', added: 0, removed: 1 },
    ]);
    expect(diff.added).toBe(3);
    expect(diff.removed).toBe(2);
  });
});

describe('restoreRustSnapshot', () => {
  it('restores changed files, recreates deleted files and deletes new files', () => {
    const dir = makeProject({ 'a.rs': 'A\n', 'b.rs': 'B\n' });
    const a = join(dir, 'a.rs');
    const b = join(dir, 'b.rs');
    const c = join(dir, 'c.rs');

    const before: RustSourceFile[] = [
      { path: a, content: 'A\n' },
      { path: b, content: 'B\n' },
    ];

    writeFileSync(a, 'changed\n', 'utf8');
    rmSync(b);
    writeFileSync(c, 'new\n', 'utf8');

    const current: RustSourceFile[] = [
      { path: a, content: 'changed\n' },
      { path: c, content: 'new\n' },
    ];

    const result = restoreRustSnapshot(before, current);

    expect(result).toEqual({ restored: 2, deleted: 1 });
    expect(readFileSync(a, 'utf8')).toBe('A\n');
    expect(readFileSync(b, 'utf8')).toBe('B\n');
    expect(existsSync(c)).toBe(false);
  });
});

describe('rust_ssr tool — search', () => {
  it('maps search stdout to path:line matches', async () => {
    const dir = makeProject({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'fn a() { c.set_style(1); }\nfn b() { c.set_style(2); }\n',
    });
    const calls: { args: string[]; cwd: string }[] = [];
    const runner: RustAnalyzerRunner = async (args, options) => {
      calls.push({ args, cwd: options.cwd });
      return { exitCode: 0, stdout: 'c.set_style(1)\nc.set_style(2)\n', stderr: '' };
    };

    const result = toolObject(
      await runTool(
        { mode: 'search', pattern: '$a.set_style($b)' },
        mockCtx(dir, { rustAnalyzerRunner: runner })
      )
    );
    const output = parseOutput<{
      mode: string;
      count: number;
      unlocated: number;
      matches: { file: string; line: number; text: string }[];
    }>(result);

    expect(output.mode).toBe('search');
    expect(output.count).toBe(2);
    expect(output.unlocated).toBe(0);
    expect(output.matches).toEqual([
      { file: 'src/lib.rs', line: 1, text: 'c.set_style(1)' },
      { file: 'src/lib.rs', line: 2, text: 'c.set_style(2)' },
    ]);
    expect(calls[0].args).toEqual(['search', '$a.set_style($b)']);
    expect(calls[0].cwd).toBe(dir);
  });

  it('maps a non-zero exit to a structured failure', async () => {
    const dir = makeProject({ 'Cargo.toml': CARGO, 'src/lib.rs': 'fn a() {}\n' });
    const runner: RustAnalyzerRunner = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Error: no projects\n',
    });

    const result = toolObject(
      await runTool({ mode: 'search', pattern: 'x' }, mockCtx(dir, { rustAnalyzerRunner: runner }))
    );
    const output = parseOutput<{ error: string; exitCode: number }>(result);

    expect(output.error).toBe('no-project');
    expect(output.exitCode).toBe(1);
  });
});

describe('rust_ssr tool — replace is disabled', () => {
  it('starts nothing and leaves the files alone, dry run or not', async () => {
    const dir = copyRealFixture();
    const file = join(dir, 'src', 'lib.rs');
    const original = readFileSync(file, 'utf8');
    let calls = 0;
    const rustAnalyzerRunner: RustAnalyzerRunner = async () => {
      calls++;
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    for (const dryRun of [true, false]) {
      const result = toolObject(
        await runTool(
          { mode: 'replace', pattern: '1 ==>> 2', dryRun },
          mockCtx(dir, { rustAnalyzerRunner })
        )
      );
      const output = parseOutput<{ error: string; message: string }>(result);

      expect(output.error).toBe('replace-disabled');
      expect(output.message).toContain('dry run could leave files changed');
    }
    expect(calls).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
});

describe('rust_ssr tool — guards', () => {
  it('returns no-project when no Cargo.toml exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-ssr-noproj-'));
    tempDirs.push(dir);
    const runner: RustAnalyzerRunner = async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });

    const result = toolObject(
      await runTool({ mode: 'search', pattern: 'x' }, mockCtx(dir, { rustAnalyzerRunner: runner }))
    );
    const output = parseOutput<{ available: boolean; error: string }>(result);

    expect(output.available).toBe(true);
    expect(output.error).toBe('no-project');
  });

  it('reports unavailable when rust-analyzer is absent', async () => {
    const dir = makeProject({ 'Cargo.toml': CARGO, 'src/lib.rs': '' });

    const result = toolObject(
      await runTool(
        { mode: 'search', pattern: 'x' },
        mockCtx(dir, { rustAnalyzerAvailable: false })
      )
    );
    const output = parseOutput<{ available: boolean; error: string; hint: string }>(result);

    expect(output.available).toBe(false);
    expect(output.error).toBe('unavailable');
    expect(output.hint).toContain('rustup');
  });

  it('reports unavailable when Bun.which finds no rust-analyzer binary', async () => {
    const dir = makeProject({ 'Cargo.toml': CARGO, 'src/lib.rs': '' });
    const spy = spyOn(Bun, 'which').mockReturnValue(null);
    try {
      const result = toolObject(await runTool({ mode: 'search', pattern: 'x' }, mockCtx(dir)));
      const output = parseOutput<{ available: boolean; error: string }>(result);

      expect(output.available).toBe(false);
      expect(output.error).toBe('unavailable');
    } finally {
      spy.mockRestore();
    }
  });
});

// Same check as the tool: on PATH *and* runnable (rustup proxy without the component is not, #162).
const HAS_RUST_ANALYZER = rustAnalyzerAvailable();
const realFixture = new URL('./fixtures/rust-ssr', import.meta.url).pathname;

function copyRealFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rust-ssr-live-'));
  tempDirs.push(dir);
  cpSync(realFixture, dir, { recursive: true });
  return dir;
}

describe('rust_ssr tool — live rust-analyzer', () => {
  it.skipIf(!HAS_RUST_ANALYZER)(
    'finds both set_style calls through a real search',
    async () => {
      const dir = copyRealFixture();
      const result = toolObject(
        await runTool({ mode: 'search', pattern: '$a.set_style($b)', directory: dir }, mockCtx(dir))
      );
      const output = parseOutput<{
        count: number;
        unlocated: number;
        matches: { file: string; line: number; text: string }[];
      }>(result);

      expect(output.count).toBe(2);
      expect(output.unlocated).toBe(0);
      expect(output.matches).toEqual([
        { file: 'src/lib.rs', line: 3, text: 'c.set_style(1)' },
        { file: 'src/lib.rs', line: 4, text: 'c.set_style(2)' },
      ]);
    },
    240000
  );
});
