// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import packageJson from '../package.json';
import { clearConfigCache, loadSupertoolsConfig } from '../src/lib/framework/config';
import {
  computeTreeFingerprint,
  countLines,
  detectGate,
  detectGateSteps,
  findGitDir,
  GATE_TOOL_VERSION,
  NO_TEST_RUNNER_REASON,
  readStamp,
  runGate,
  verifyStamp,
} from '../src/lib/gate';
import type { GateRunner, GateStep } from '../src/lib/gate';
import { gateRunTool } from '../src/tools/gate-run';
import { buildLintCommand, findVendorBinary } from '../src/tools/lint-file';

const dirs: string[] = [];

// Runtime-composed literal so this test file itself does not contain the Deno test-call substring.
const denoTestCall = ['Deno', 'test('].join('.');

function tempDir(prefix = 'supertools-gate-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
  await git(dir, ['config', 'user.email', 'gate@test.local']);
  await git(dir, ['config', 'user.name', 'Gate Test']);
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'init']);
  return dir;
}

afterEach(() => {
  clearConfigCache();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('gate fingerprint', () => {
  it('is stable when nothing changed', async () => {
    const dir = await makeRepo();
    const first = await computeTreeFingerprint(dir);
    const second = await computeTreeFingerprint(dir);
    expect(second).toBe(first);
  });

  it('changes on an edit of a tracked file', async () => {
    const dir = await makeRepo();
    const before = await computeTreeFingerprint(dir);
    writeFileSync(join(dir, 'a.txt'), 'two\n', 'utf8');
    const after = await computeTreeFingerprint(dir);
    expect(after).not.toBe(before);
  });

  it('changes on an untracked file and again when it is staged', async () => {
    const dir = await makeRepo();
    const before = await computeTreeFingerprint(dir);

    writeFileSync(join(dir, 'new.txt'), 'new\n', 'utf8');
    const untracked = await computeTreeFingerprint(dir);
    expect(untracked).not.toBe(before);

    await git(dir, ['add', 'new.txt']);
    const staged = await computeTreeFingerprint(dir);
    expect(staged).not.toBe(untracked);
  });

  it('handles a repository without a commit (no HEAD)', async () => {
    const dir = tempDir();
    await git(dir, ['init', '-q']);
    writeFileSync(join(dir, 'untracked.txt'), 'one\n', 'utf8');

    const before = await computeTreeFingerprint(dir);
    expect(await computeTreeFingerprint(dir)).toBe(before);

    writeFileSync(join(dir, 'untracked.txt'), 'two\n', 'utf8');
    expect(await computeTreeFingerprint(dir)).not.toBe(before);
  });

  it('reports the absolute git dir and null outside a repository', async () => {
    const repo = await makeRepo();
    expect(await findGitDir(repo)).toBe(join(repo, '.git'));
    expect(await findGitDir(tempDir())).toBeNull();
  });
});

describe('gate verify states', () => {
  const greenRunner: GateRunner = async () => ({ exitCode: 0, output: '' });

  it('returns missing without a repository or stamp', async () => {
    expect((await verifyStamp(tempDir())).state).toBe('missing');
  });

  it('returns missing for corrupt JSON', async () => {
    const dir = await makeRepo();
    const gitDir = await findGitDir(dir);
    expect(gitDir).not.toBeNull();
    writeFileSync(join(gitDir as string, 'four-gate.json'), '{broken', 'utf8');
    expect((await verifyStamp(dir)).state).toBe('missing');
  });

  it('returns fresh-green after a green run without changes', async () => {
    const dir = await makeRepo();
    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: greenRunner,
    });
    expect(result.overall).toBe('green');
    expect((await verifyStamp(dir)).state).toBe('fresh-green');
  });

  it('returns fresh-red after a red run without changes', async () => {
    const dir = await makeRepo();
    const result = await runGate([{ name: 'lint', command: ['fail'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 1, output: 'boom' }),
    });
    expect(result.overall).toBe('red');
    expect((await verifyStamp(dir)).state).toBe('fresh-red');
  });

  it('returns stale when the working tree changed after the run', async () => {
    const dir = await makeRepo();
    await runGate([{ name: 'lint', command: ['ok'] }], { cwd: dir, runner: greenRunner });
    writeFileSync(join(dir, 'a.txt'), 'changed\n', 'utf8');
    expect((await verifyStamp(dir)).state).toBe('stale');
  });
});

describe('runGate', () => {
  it('runs steps in order, stops at the first red and writes a red stamp', async () => {
    const dir = await makeRepo();
    const calls: string[] = [];
    const runner: GateRunner = async (command) => {
      calls.push(command.join(' '));
      if (command[0] === 'fail') return { exitCode: 2, output: 'one\ntwo\n' };
      return { exitCode: 0, output: '' };
    };
    const steps: GateStep[] = [
      { name: 'lint', command: ['ok'] },
      { name: 'typecheck', command: ['fail'] },
      { name: 'tests', command: ['never'] },
    ];

    const result = await runGate(steps, { cwd: dir, runner });

    expect(calls).toEqual(['ok', 'fail']);
    expect(result.steps.map((step) => step.name)).toEqual(['lint', 'typecheck']);
    expect(result.overall).toBe('red');
    expect(result.steps[1].detail).toContain('two');

    const gitDir = await findGitDir(dir);
    const stamp = readStamp(gitDir as string);
    expect(stamp?.overall).toBe('red');
    expect(stamp?.steps).toHaveLength(2);
    expect(stamp?.steps[1].name).toBe('typecheck');
  });

  it('names the cause before the tool output when a step with a hint fails (#163)', async () => {
    const dir = await makeRepo();
    const runner: GateRunner = async () => ({
      exitCode: 1,
      output: 'error: lockfile had changes\n',
    });
    const result = await runGate(
      [{ name: 'lockfile', command: ['x'], hint: 'bun.lock out of sync with package.json' }],
      { cwd: dir, runner }
    );

    expect(result.overall).toBe('red');
    expect(result.steps[0].detail?.startsWith('bun.lock out of sync with package.json')).toBe(true);
    expect(result.steps[0].detail).toContain('lockfile had changes');
  });

  it('keeps the hint within the 20-line detail on verbose failures (#163)', async () => {
    const dir = await makeRepo();
    const noisy = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const runner: GateRunner = async () => ({ exitCode: 1, output: noisy });
    const result = await runGate([{ name: 'lockfile', command: ['x'], hint: 'HINT' }], {
      cwd: dir,
      runner,
    });

    const lines = (result.steps[0].detail ?? '').split('\n');
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('HINT');
    expect(lines[19]).toBe('line 49');

    const gitDir = (await findGitDir(dir)) as string;
    expect(result.steps[0].log).toBe(join(gitDir, 'four-gate', 'lockfile.log'));
    expect(result.steps[0].logLines).toBe(50);
    const log = readFileSync(join(gitDir, 'four-gate', 'lockfile.log'), 'utf8');
    expect(log).toBe(noisy);
    expect(log.split('\n')).toHaveLength(50);
  });

  it('writes the full log per executed step and stores only absolute log paths in the stamp (#196)', async () => {
    const dir = await makeRepo();
    const runner: GateRunner = async (command) => {
      if (command[0] === 'fail') return { exitCode: 1, output: 'one\ntwo\r\nthree\n' };
      return { exitCode: 0, output: 'ok output\n' };
    };
    const result = await runGate(
      [
        { name: 'lint', command: ['ok'] },
        { name: 'typecheck', command: ['fail'] },
      ],
      { cwd: dir, runner }
    );

    const gitDir = (await findGitDir(dir)) as string;
    expect(result.steps[0].log).toBe(join(gitDir, 'four-gate', 'lint.log'));
    expect(result.steps[0].logLines).toBe(1);
    expect(readFileSync(join(gitDir, 'four-gate', 'lint.log'), 'utf8')).toBe('ok output\n');
    expect(result.steps[1].log).toBe(join(gitDir, 'four-gate', 'typecheck.log'));
    expect(result.steps[1].logLines).toBe(3);
    expect(readFileSync(join(gitDir, 'four-gate', 'typecheck.log'), 'utf8')).toBe(
      'one\ntwo\r\nthree\n'
    );
    expect(result.steps[1].detail).toBe('one\ntwo\nthree');

    const stamp = readStamp(gitDir);
    expect(stamp?.steps.map((step) => step.log)).toEqual([
      join(gitDir, 'four-gate', 'lint.log'),
      join(gitDir, 'four-gate', 'typecheck.log'),
    ]);
    expect(stamp?.steps.every((step) => !('logLines' in step))).toBe(true);
  });

  it('overwrites the log on every run and writes one for green runs too (#196)', async () => {
    const dir = await makeRepo();
    const gitDir = (await findGitDir(dir)) as string;

    await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 1, output: 'first\nfailure\n' }),
    });
    const logFile = join(gitDir, 'four-gate', 'lint.log');
    expect(readFileSync(logFile, 'utf8')).toBe('first\nfailure\n');

    const green = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 0, output: 'second\n' }),
    });
    expect(readFileSync(logFile, 'utf8')).toBe('second\n');
    expect(green.steps[0].log).toBe(join(gitDir, 'four-gate', 'lint.log'));
    expect(green.steps[0].logLines).toBe(1);
    expect(green.stamp?.steps[0].log).toBe(join(gitDir, 'four-gate', 'lint.log'));
    expect('logLines' in (green.stamp?.steps[0] ?? {})).toBe(false);
  });

  it('sanitizes step names into the log directory and replaces colons (#196, #194)', async () => {
    const dir = await makeRepo();
    const result = await runGate(
      [
        { name: '../escape/evil', command: ['a'] },
        { name: 'symfony:cache:clear', command: ['b'] },
      ],
      { cwd: dir, runner: async () => ({ exitCode: 0, output: '' }) }
    );

    const gitDir = (await findGitDir(dir)) as string;
    expect(result.steps[0].log).toBe(join(gitDir, 'four-gate', '.._escape_evil.log'));
    expect(existsSync(join(gitDir, 'four-gate', '.._escape_evil.log'))).toBe(true);
    expect(existsSync(join(gitDir, 'escape', 'evil.log'))).toBe(false);
    expect(result.steps[1].log).toBe(join(gitDir, 'four-gate', 'symfony_cache_clear.log'));
    expect(existsSync(join(gitDir, 'four-gate', 'symfony_cache_clear.log'))).toBe(true);
  });

  it('gives colliding sanitized step names deterministic distinct log files (#194)', async () => {
    const dir = await makeRepo();
    const outputs: Record<string, string> = { a: 'colon output\n', b: 'slash output\n' };
    const result = await runGate(
      [
        { name: 'a:b', command: ['a'] },
        { name: 'a/b', command: ['b'] },
      ],
      { cwd: dir, runner: async (command) => ({ exitCode: 0, output: outputs[command[0]!]! }) }
    );

    const gitDir = (await findGitDir(dir)) as string;
    const logDir = join(gitDir, 'four-gate');
    const first = basename(result.steps[0].log as string);
    const second = basename(result.steps[1].log as string);
    expect(first).toMatch(/^a_b-[0-9a-f]{8}\.log$/);
    expect(second).toMatch(/^a_b-[0-9a-f]{8}\.log$/);
    expect(first).not.toBe(second);
    expect(readFileSync(join(logDir, first), 'utf8')).toBe('colon output\n');
    expect(readFileSync(join(logDir, second), 'utf8')).toBe('slash output\n');
    expect(readStamp(gitDir)?.steps.map((step) => step.log)).toEqual([
      join(logDir, first),
      join(logDir, second),
    ]);
  });

  it('keeps running and writes the stamp when a step log cannot be written (#194)', async () => {
    const dir = await makeRepo();
    const gitDir = (await findGitDir(dir)) as string;
    writeFileSync(join(gitDir, 'four-gate'), 'blocks the log dir\n', 'utf8');

    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 1, output: 'boom\n' }),
    });

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].ok).toBe(false);
    expect(result.steps[0].log).toBeUndefined();
    expect(result.steps[0].logError).toBeTruthy();
    expect(result.overall).toBe('red');
    const stamp = readStamp(gitDir);
    expect(stamp?.steps).toHaveLength(1);
    expect(stamp?.steps[0].log).toBeUndefined();
    expect('logError' in (stamp?.steps[0] ?? {})).toBe(false);
  });

  it('writes logs into the resolved worktree git dir when .git is a file (#196)', async () => {
    const repo = await makeRepo();
    const worktree = tempDir();
    await git(repo, ['worktree', 'add', '-q', '-b', 'wt-log-test', worktree]);

    expect(statSync(join(worktree, '.git')).isFile()).toBe(true);
    const gitDir = (await findGitDir(worktree)) as string;
    expect(gitDir).not.toBe(join(worktree, '.git'));
    expect(gitDir.endsWith(join('.git', 'worktrees', basename(worktree)))).toBe(true);

    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: worktree,
      runner: async () => ({ exitCode: 0, output: 'worktree output\n' }),
    });

    const logFile = join(gitDir, 'four-gate', 'lint.log');
    expect(result.steps[0].log).toBe(logFile);
    expect(existsSync(logFile)).toBe(true);
    expect(readFileSync(logFile, 'utf8')).toBe('worktree output\n');
    expect(readStamp(gitDir)?.steps[0].log).toBe(logFile);
  });

  it('removes stale *.log files from the log directory before a run (#196)', async () => {
    const dir = await makeRepo();
    const gitDir = (await findGitDir(dir)) as string;
    const logDir = join(gitDir, 'four-gate');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'old-step.log'), 'stale\n', 'utf8');
    writeFileSync(join(logDir, 'keep.txt'), 'not a log\n', 'utf8');

    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 0, output: 'fresh\n' }),
    });

    expect(existsSync(join(logDir, 'old-step.log'))).toBe(false);
    expect(existsSync(join(logDir, 'keep.txt'))).toBe(true);
    expect(result.steps[0].log).toBe(join(logDir, 'lint.log'));
    expect(readFileSync(join(logDir, 'lint.log'), 'utf8')).toBe('fresh\n');
  });

  it('records the package version in the stamp', async () => {
    const dir = await makeRepo();
    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 0, output: '' }),
    });

    expect(GATE_TOOL_VERSION).toBe(packageJson.version);
    expect(result.stamp?.toolVersion).toBe(packageJson.version);
    expect(result.stamp?.version).toBe(1);
  });

  it('marks the run incomplete and writes a red stamp when tests were skipped (#195)', async () => {
    const dir = await makeRepo();
    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 0, output: '' }),
      testsSkipped: NO_TEST_RUNNER_REASON,
    });

    expect(result.overall).toBe('incomplete');
    expect(result.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
    expect(result.steps.map((step) => step.name)).toEqual(['lint']);
    expect(result.stamp?.overall).toBe('red');
    expect((await verifyStamp(dir)).state).toBe('fresh-red');
  });

  it('stays red when a step failed even if tests were skipped (#195)', async () => {
    const dir = await makeRepo();
    const result = await runGate([{ name: 'lint', command: ['fail'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 1, output: 'boom' }),
      testsSkipped: NO_TEST_RUNNER_REASON,
    });

    expect(result.overall).toBe('red');
    expect(result.stamp?.overall).toBe('red');
  });

  it('returns a clear error and no stamp outside a git repository', async () => {
    const dir = tempDir();
    const result = await runGate([{ name: 'lint', command: ['ok'] }], {
      cwd: dir,
      runner: async () => ({ exitCode: 0, output: '' }),
    });

    expect(result.error).toContain('Not a git repository');
    expect(result.stamp).toBeNull();
    expect(result.stampPath).toBeNull();
  });
});

describe('countLines', () => {
  it('counts full-output lines with CRLF normalization and no extra trailing line (#196)', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('boom\n')).toBe(1);
    expect(countLines('one\ntwo\n')).toBe(2);
    expect(countLines('one\r\ntwo\r\n')).toBe(2);
  });
});

describe('detectGateSteps', () => {
  function bunProject(): string {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        scripts: { lint: 'eslint src/', typecheck: 'tsc --noEmit', test: 'bun test' },
      }),
      'utf8'
    );
    return dir;
  }

  it('detects ordered lint, typecheck and tests for a bun fixture', async () => {
    const dir = bunProject();
    const steps = await detectGateSteps(dir);

    expect(steps.map((step) => step.name)).toEqual(['lint', 'typecheck', 'tests']);
    expect(steps[0].command).toEqual(['bun', 'run', 'lint']);
    expect(steps[1].command).toEqual(['bun', 'run', 'typecheck']);
    expect(steps[2].command).toEqual(['bun', 'test']);
  });

  it('puts a lockfile step first when bun.lock exists (#163)', async () => {
    const dir = bunProject();
    writeFileSync(join(dir, 'bun.lock'), '{}', 'utf8');
    const steps = await detectGateSteps(dir);

    expect(steps.map((step) => step.name)).toEqual(['lockfile', 'lint', 'typecheck', 'tests']);
    expect(steps[0].command).toEqual(['bun', 'install', '--frozen-lockfile']);
    expect(steps[0].hint).toBe(
      'bun.lock out of sync with package.json — run bun install and commit bun.lock'
    );
  });

  it('adds no lockfile step without bun.lock (#163)', async () => {
    const steps = await detectGateSteps(bunProject());
    expect(steps.map((step) => step.name)).not.toContain('lockfile');
  });

  it('lets .supertools.json gate.steps replace auto-detection completely', async () => {
    const dir = bunProject();
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({ gate: { steps: [{ name: 'custom', command: ['true'] }] } }),
      'utf8'
    );

    const loaded = loadSupertoolsConfig(dir);
    expect(loaded.ok).toBe(true);
    const configSteps = loaded.ok ? loaded.config.gate.steps : [];
    const steps = await detectGateSteps(dir, configSteps);

    expect(steps).toHaveLength(1);
    expect(steps[0].name).toBe('custom');
    expect(steps[0].command).toEqual(['true']);
  });

  it('returns the configured steps when passed directly', async () => {
    const dir = bunProject();
    const steps = await detectGateSteps(dir, [{ name: 'only', command: ['echo', 'x'] }]);
    expect(steps.map((step) => step.name)).toEqual(['only']);
  });

  it('detects deno test from _test.ts files calling Deno.test without deno.json (#195)', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'tests', 'calc_test.ts'), `${denoTestCall}'x', () => {});\n`, 'utf8');

    const detection = await detectGate(dir);

    expect(detection.steps).toHaveLength(1);
    expect(detection.steps[0].name).toBe('tests');
    expect(detection.steps[0].command).toEqual(['deno', 'test']);
    expect(detection.steps[0].cwd).toBe(dir);
    expect(detection.testsSkipped).toBeUndefined();
  });

  it('detects the Deno heuristic from nested .test.ts files (#195)', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'deep', 'foo.test.ts'),
      `${denoTestCall}'y', () => {});\n`,
      'utf8'
    );

    const detection = await detectGate(dir);
    expect(detection.steps.map((step) => step.name)).toEqual(['tests']);
    expect(detection.steps[0].command).toEqual(['deno', 'test']);
  });

  it('prefers bun test over the Deno heuristic when a Bun marker is present (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'bunfig.toml'), '[test]\n', 'utf8');
    writeFileSync(join(dir, 'calc_test.ts'), `${denoTestCall}'x', () => {});\n`, 'utf8');

    const steps = await detectGateSteps(dir);
    expect(steps.map((step) => step.name)).toEqual(['tests']);
    expect(steps[0].command).toEqual(['bun', 'test']);
  });

  it('detects bun test for a package.json project whose test file contains a Deno test-call string (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), '{}', 'utf8');
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'tests', 'ref.test.ts'), `const note = "${denoTestCall}";\n`, 'utf8');

    const steps = await detectGateSteps(dir);
    expect(steps.map((step) => step.name)).toEqual(['tests']);
    expect(steps[0].command).toEqual(['bun', 'test']);
    expect(steps.some((step) => step.command.includes('deno'))).toBe(false);
  });

  it('skips tests and reports incomplete for a tsconfig-only project without a Bun marker (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'tsconfig.json'), '{}', 'utf8');
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'tests', 'ref.test.ts'), 'test("x", () => {});\n', 'utf8');

    const detection = await detectGate(dir);
    expect(detection.steps.map((step) => step.name)).toEqual(['typecheck']);
    expect(detection.steps[0].command).toEqual(['bun', 'x', 'tsc', '--noEmit']);
    expect(detection.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
  });

  it('reports tests skipped and no lint/typecheck steps for a project without markers (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'README.md'), '# no markers\n', 'utf8');

    const detection = await detectGate(dir);

    expect(detection.steps.map((step) => step.name)).not.toContain('tests');
    expect(detection.steps).toEqual([]);
    expect(detection.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
    expect(NO_TEST_RUNNER_REASON).toBe('no test runner detected — set .supertools.json gate.steps');
  });

  it('keeps bun test for a project with a bunfig.toml marker and no Deno tests (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'bunfig.toml'), '[test]\n', 'utf8');
    writeFileSync(join(dir, 'bun.test.ts'), 'test("x", () => {});\n', 'utf8');

    const steps = await detectGateSteps(dir);
    expect(steps.map((step) => step.name)).toEqual(['tests']);
    expect(steps[0].command).toEqual(['bun', 'test']);
  });

  it('reports skipped tests for a PHP project without vendor/bin/phpunit (#195)', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'composer.json'), '{}', 'utf8');

    const detection = await detectGate(dir);
    expect(detection.steps.map((step) => step.name)).not.toContain('tests');
    expect(detection.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
  });

  it('ignores Deno test files in skipped directories (#194)', async () => {
    const dir = tempDir();
    for (const skipped of [
      'node_modules',
      '.git',
      'dist',
      'vendor',
      'target',
      '.next',
      'coverage',
      'build',
      '.worktrees',
    ]) {
      const nested = join(dir, skipped, 'nested');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'calc_test.ts'), `${denoTestCall}'x', () => {});\n`, 'utf8');
    }

    const detection = await detectGate(dir);
    expect(detection.steps).toEqual([]);
    expect(detection.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
  });

  it('stops the Deno directory scan at the directory-visit cap (#194)', async () => {
    const dir = tempDir();
    const deepest = join(dir, ...Array.from({ length: 500 }, (_, i) => `d${i}`));
    mkdirSync(deepest, { recursive: true });
    writeFileSync(join(deepest, 'calc_test.ts'), `${denoTestCall}'x', () => {});\n`, 'utf8');

    const detection = await detectGate(dir);
    expect(detection.steps).toEqual([]);
    expect(detection.testsSkipped).toBe(NO_TEST_RUNNER_REASON);
  });

  it('ignores Deno.test( in inline strings and comments but detects an indented call (#194)', async () => {
    const ignored = tempDir();
    mkdirSync(join(ignored, 'tests'), { recursive: true });
    writeFileSync(
      join(ignored, 'tests', 'strings.test.ts'),
      `const s = "${denoTestCall}";\n// ${denoTestCall}'x', () => {});\n`,
      'utf8'
    );
    const skipped = await detectGate(ignored);
    expect(skipped.steps).toEqual([]);
    expect(skipped.testsSkipped).toBe(NO_TEST_RUNNER_REASON);

    const detected = tempDir();
    mkdirSync(join(detected, 'tests'), { recursive: true });
    writeFileSync(
      join(detected, 'tests', 'indented_test.ts'),
      `  ${denoTestCall}'x', () => {});\n`,
      'utf8'
    );
    const detection = await detectGate(detected);
    expect(detection.steps.map((step) => step.name)).toEqual(['tests']);
    expect(detection.steps[0].command).toEqual(['deno', 'test']);
  });
});

describe('gate_run output alignment (#194)', () => {
  function toolCtx(dir: string) {
    return {
      sessionID: 'test-session',
      messageID: 'test-message',
      agent: 'test-agent',
      directory: dir,
      worktree: dir,
      abort: new globalThis.AbortController().signal,
      metadata: () => ({}),
      ask: async () => {},
    };
  }

  it('pads the skipped tests line to align with a 4-char step name', async () => {
    const dir = await makeRepo();
    writeFileSync(join(dir, 'composer.json'), '{}', 'utf8');
    mkdirSync(join(dir, 'vendor', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'vendor', 'bin', 'pint'), '', 'utf8');

    const raw = await gateRunTool.execute({ directory: dir }, toolCtx(dir));
    const output = typeof raw === 'string' ? raw : raw.output;
    const lines = output.split('\n');
    const lintLine = lines.find((line) => /^ {2}lint {2,}/.test(line));
    const testsLine = lines.find((line) => /^ {2}tests {2,}/.test(line));
    expect(lintLine).toBeDefined();
    expect(testsLine).toBeDefined();
    expect(testsLine).toContain('skipped');
    const lintStatus = lintLine!.trim().split(/\s+/)[1]!;
    expect(lintLine!.indexOf(lintStatus, 2)).toBe(testsLine!.indexOf('skipped'));
  });
});

describe('gate_run config reload (#197)', () => {
  function toolCtx(dir: string) {
    return {
      sessionID: 'test-session',
      messageID: 'test-message',
      agent: 'test-agent',
      directory: dir,
      worktree: dir,
      abort: new globalThis.AbortController().signal,
      metadata: () => ({}),
      ask: async () => {},
    };
  }

  it('applies create, edit and delete of .supertools.json without clearConfigCache', async () => {
    const dir = await makeRepo();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        scripts: { lint: 'true', typecheck: 'true', test: 'true' },
      }),
      'utf8'
    );
    writeFileSync(
      join(dir, 'ok.test.ts'),
      "import { expect, test } from 'bun:test';\ntest('ok', () => expect(1).toBe(1));\n",
      'utf8'
    );
    const ctx = toolCtx(dir);

    const autoFirst = await gateRunTool.execute({ directory: dir }, ctx);
    expect(autoFirst).toContain('lint');
    expect(autoFirst).toContain('typecheck');
    expect(autoFirst).toContain('tests');
    expect(autoFirst).not.toContain('custom');

    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({ gate: { steps: [{ name: 'custom-one', command: ['true'] }] } }),
      'utf8'
    );
    const created = await gateRunTool.execute({ directory: dir }, ctx);
    expect(created).toContain('custom-one');
    expect(created).not.toContain('typecheck');

    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({
        gate: { steps: [{ name: 'custom-two-edited', command: ['true'] }] },
      }),
      'utf8'
    );
    const edited = await gateRunTool.execute({ directory: dir }, ctx);
    expect(edited).toContain('custom-two-edited');
    expect(edited).not.toContain('custom-one');

    rmSync(join(dir, '.supertools.json'));
    const deleted = await gateRunTool.execute({ directory: dir }, ctx);
    expect(deleted).toContain('typecheck');
    expect(deleted).toContain('tests');
    expect(deleted).not.toContain('custom');
  }, 60_000);
});

describe('phpstan and pint vendor resolution', () => {
  function projectWithBinary(name: string): { root: string; src: string; bin: string } {
    const root = tempDir();
    const src = join(root, 'src');
    mkdirSync(src, { recursive: true });
    const binDir = join(root, 'vendor', 'bin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, name);
    writeFileSync(bin, '', 'utf8');
    return { root, src, bin };
  }

  it('prefers project-local vendor/bin/phpstan invoked through php', () => {
    const { src, bin } = projectWithBinary('phpstan');
    const { cmd } = buildLintCommand('phpstan', join(src, 'Demo.php'));

    expect(cmd[0]).toBe('php');
    expect(cmd[1]).toBe(bin);
    expect(cmd.slice(2)).toEqual([
      'analyse',
      join(src, 'Demo.php'),
      '--error-format=raw',
      '--no-progress',
    ]);
    expect(findVendorBinary('phpstan', src)).toBe(bin);
  });

  it('falls back to phpstan from PATH without a vendor binary', () => {
    const root = tempDir();
    const src = join(root, 'src');
    mkdirSync(src, { recursive: true });

    const { cmd } = buildLintCommand('phpstan', join(src, 'Demo.php'));
    expect(cmd[0]).toBe('phpstan');
    expect(cmd[1]).toBe('analyse');
    expect(findVendorBinary('phpstan', src)).toBeNull();
  });

  it('prefers project-local vendor/bin/pint', () => {
    const { src, bin } = projectWithBinary('pint');
    const { cmd } = buildLintCommand('pint', join(src, 'Demo.php'));

    expect(cmd[0]).toBe('php');
    expect(cmd[1]).toBe(bin);
    expect(cmd.slice(2)).toContain('--test');
    expect(findVendorBinary('pint', src)).toBe(bin);
  });
});
