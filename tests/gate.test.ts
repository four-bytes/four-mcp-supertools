// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import packageJson from '../package.json';
import { clearConfigCache, loadSupertoolsConfig } from '../src/lib/framework/config';
import {
  computeTreeFingerprint,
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
