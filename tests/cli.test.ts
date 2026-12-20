// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { main, USAGE } from '../src/cli';
import { clearConfigCache } from '../src/lib/framework/config';
import { findGitDir, runGate } from '../src/lib/gate';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-cli-'));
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
  await git(dir, ['config', 'user.email', 'cli@test.local']);
  await git(dir, ['config', 'user.name', 'CLI Test']);
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-qm', 'init']);
  return dir;
}

async function writeGreenStamp(dir: string): Promise<void> {
  const result = await runGate([{ name: 'ok', command: ['ok'] }], {
    cwd: dir,
    runner: async () => ({ exitCode: 0, output: '' }),
  });
  expect(result.overall).toBe('green');
}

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

afterEach(() => {
  clearConfigCache();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI — gate verify', () => {
  it('exits 0 with valid JSON for a fresh-green stamp', async () => {
    const dir = await makeRepo();
    await writeGreenStamp(dir);

    const { out, io } = capture();
    const code = await main(['gate', 'verify', '--json'], io, { cwd: dir });

    expect(code).toBe(0);
    expect(out.stderr).toBe('');
    expect(out.stdout.trim().split('\n')).toHaveLength(1);
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      output: string;
      state: string;
      stamp: unknown;
    };
    expect(data.command).toBe('gate verify');
    expect(data.ok).toBe(true);
    expect(data.exitCode).toBe(0);
    expect(data.state).toBe('fresh-green');
    expect(data.stamp).not.toBeNull();
    expect(data.output).toContain('fresh-green');
  });

  it('exits 1 with state missing when there is no stamp', async () => {
    const dir = await makeRepo();

    const { out, io } = capture();
    const code = await main(['--json', 'gate', 'verify'], io, { cwd: dir });

    expect(code).toBe(1);
    expect(out.stderr).toBe('');
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      output: string;
      state: string;
      stamp: unknown;
    };
    expect(data.command).toBe('gate verify');
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.state).toBe('missing');
    expect(data.stamp).toBeNull();
    expect(data.output).toContain('missing');
  });

  it('writes the same human text as the gate_verify tool', async () => {
    const dir = await makeRepo();
    await writeGreenStamp(dir);

    const { out, io } = capture();
    const code = await main(['gate', 'verify'], io, { cwd: dir });

    expect(code).toBe(0);
    expect(out.stderr).toBe('');
    expect(out.stdout).toContain('fresh-green');
  });
});

describe('CLI — gate run', () => {
  it('runs configured gate steps and reports overall green', async () => {
    const dir = await makeRepo();
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({ gate: { steps: [{ name: 'ok', command: ['true'] }] } }),
      'utf8'
    );
    clearConfigCache();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(0);
    expect(out.stderr).toBe('');
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      output: string;
      overall: string;
    };
    expect(data.command).toBe('gate run');
    expect(data.ok).toBe(true);
    expect(data.exitCode).toBe(0);
    expect(data.overall).toBe('green');
    expect(data.output).toContain('overall: green');
    expect(data.output).not.toContain('log:');

    const gitDir = (await findGitDir(dir)) as string;
    expect(existsSync(join(gitDir, 'four-gate', 'ok.log'))).toBe(true);
    const stamp = JSON.parse(readFileSync(join(gitDir, 'four-gate.json'), 'utf8')) as {
      steps: Array<{ log?: string; logLines?: number }>;
    };
    expect(stamp.steps[0].log).toBe(join(gitDir, 'four-gate', 'ok.log'));
    expect('logLines' in stamp.steps[0]).toBe(false);
  });

  it('prints the short tail plus the log line for a failing configured step (#196)', async () => {
    const dir = await makeRepo();
    const fullOutput = 'one\ntwo\nboom\n';
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({
        gate: {
          steps: [
            {
              name: 'fail',
              command: ['sh', '-c', 'printf "one\\ntwo\\nboom\\n"; exit 1'],
            },
          ],
        },
      }),
      'utf8'
    );
    clearConfigCache();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    expect(out.stderr).toBe('');
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      output: string;
      overall: string;
    };
    expect(data.command).toBe('gate run');
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.overall).toBe('red');
    const gitDir = (await findGitDir(dir)) as string;
    const logFile = join(gitDir, 'four-gate', 'fail.log');
    expect(data.output.split('\n')).toContain(`    log: ${logFile} (3 lines)`);
    expect(data.output).toContain('    one\n    two\n    boom');
    expect(readFileSync(logFile, 'utf8')).toBe(fullOutput);
  });

  it('prints the log line even when a failed step has no output or detail (#196)', async () => {
    const dir = await makeRepo();
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({
        gate: { steps: [{ name: 'silent', command: ['false'] }] },
      }),
      'utf8'
    );
    clearConfigCache();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    const gitDir = (await findGitDir(dir)) as string;
    const logFile = join(gitDir, 'four-gate', 'silent.log');
    const data = JSON.parse(out.stdout) as { output: string };
    const outputLines = data.output.split('\n');
    expect(outputLines).toContain(`    log: ${logFile} (0 lines)`);
    const logLineIndex = outputLines.indexOf(`    log: ${logFile} (0 lines)`);
    expect(outputLines[logLineIndex - 1]).toMatch(/^ {2}silent\s+fail\s+/);
  });

  it('prints and stores the absolute worktree log path that exists as a file (#196)', async () => {
    const repo = await makeRepo();
    const worktree = tempDir();
    await git(repo, ['worktree', 'add', '-q', '-b', 'wt-cli-log-test', worktree]);

    const lines = Array.from({ length: 25 }, (_, i) => `noise ${i + 1}`).join('\n');
    writeFileSync(
      join(worktree, '.supertools.json'),
      JSON.stringify({
        gate: {
          steps: [
            {
              name: 'noisy-step',
              command: ['sh', '-c', `printf '${lines}\\n'; exit 1`],
            },
          ],
        },
      }),
      'utf8'
    );
    clearConfigCache();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: worktree });

    expect(code).toBe(1);
    expect(out.stderr).toBe('');
    const data = JSON.parse(out.stdout) as { output: string; overall: string };
    expect(data.overall).toBe('red');

    const match = data.output.match(/^ {4}log: (.+) \((\d+) lines\)$/m);
    expect(match).not.toBeNull();
    const printedPath = match?.[1] as string;
    const printedLines = Number(match?.[2]);

    expect(isAbsolute(printedPath)).toBe(true);
    expect(existsSync(printedPath)).toBe(true);
    expect(readFileSync(printedPath, 'utf8')).toBe(`${lines}\n`);
    expect(printedLines).toBe(25);

    const gitDir = (await findGitDir(worktree)) as string;
    expect(printedPath).toBe(join(gitDir, 'four-gate', 'noisy-step.log'));
    expect(printedPath.startsWith(gitDir)).toBe(true);
    expect(printedPath.startsWith(join(worktree, '.git'))).toBe(false);

    const stamp = JSON.parse(readFileSync(join(gitDir, 'four-gate.json'), 'utf8')) as {
      steps: Array<{ log?: string }>;
    };
    expect(stamp.steps[0].log).toBe(printedPath);
  });

  it('exits 1 and reports red when a failing step prints overall: green (#194)', async () => {
    const dir = await makeRepo();
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({
        gate: {
          steps: [
            {
              name: 'liar',
              command: ['sh', '-c', 'printf "overall: green\\n"; exit 1'],
            },
          ],
        },
      }),
      'utf8'
    );
    clearConfigCache();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    const data = JSON.parse(out.stdout) as {
      ok: boolean;
      exitCode: number;
      output: string;
      overall: string;
    };
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.overall).toBe('red');
    expect(data.output).toContain('    overall: green');
    expect(data.output.split('\n').filter((line) => line === 'overall: green')).toHaveLength(0);
  });

  it('prints log not written when the log directory cannot be created (#194)', async () => {
    const dir = await makeRepo();
    writeFileSync(
      join(dir, '.supertools.json'),
      JSON.stringify({ gate: { steps: [{ name: 'fail', command: ['sh', '-c', 'exit 1'] }] } }),
      'utf8'
    );
    clearConfigCache();
    const gitDir = (await findGitDir(dir)) as string;
    writeFileSync(join(gitDir, 'four-gate'), 'blocks the log dir\n', 'utf8');

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    const data = JSON.parse(out.stdout) as { ok: boolean; overall: string; output: string };
    expect(data.ok).toBe(false);
    expect(data.overall).toBe('red');
    expect(data.output).toMatch(/^ {4}log not written: .+$/m);
    expect(data.output).not.toContain('    log: ');
    const stamp = JSON.parse(readFileSync(join(gitDir, 'four-gate.json'), 'utf8')) as {
      steps: Array<{ log?: string }>;
    };
    expect(stamp.steps[0].log).toBeUndefined();
  });
});

describe('CLI — gate run without a test runner', () => {
  it('prints tests skipped with the reason and reports overall incomplete (#195)', async () => {
    const dir = await makeRepo();

    const { out, io } = capture();
    const code = await main(['gate', 'run', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    expect(out.stderr).toBe('');
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      output: string;
      overall: string;
    };
    expect(data.command).toBe('gate run');
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.overall).toBe('incomplete');
    expect(data.output).toContain(
      '  tests  skipped  (no test runner detected — set .supertools.json gate.steps)'
    );
    expect(data.output).toContain('overall: incomplete');

    const verify = capture();
    const verifyCode = await main(['gate', 'verify', '--json'], verify.io, { cwd: dir });
    expect(verifyCode).toBe(1);
    const verifyData = JSON.parse(verify.out.stdout) as { state: string };
    expect(verifyData.state).toBe('fresh-red');
  });
});

describe('CLI — lint and test', () => {
  it('exits 1 with JSON for a missing lint file', async () => {
    const dir = await makeRepo();

    const { out, io } = capture();
    const code = await main(['lint', 'missing.ts', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      file: string;
      output: string;
    };
    expect(data.command).toBe('lint');
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.file).toBe(resolve(dir, 'missing.ts'));
    expect(data.output).toContain('File not found');
  });

  it('exits 1 with JSON for a missing test file', async () => {
    const dir = await makeRepo();

    const { out, io } = capture();
    const code = await main(['test', 'missing.test.ts', '--json'], io, { cwd: dir });

    expect(code).toBe(1);
    const data = JSON.parse(out.stdout) as {
      command: string;
      ok: boolean;
      exitCode: number;
      path: string;
      output: string;
    };
    expect(data.command).toBe('test');
    expect(data.ok).toBe(false);
    expect(data.exitCode).toBe(1);
    expect(data.path).toBe(resolve(dir, 'missing.test.ts'));
    expect(data.output).toContain('Test file not found');
  });
});

describe('CLI — usage', () => {
  it('prints USAGE for --help and exits 0', async () => {
    const { out, io } = capture();
    const code = await main(['--help'], io);

    expect(code).toBe(0);
    expect(out.stdout).toBe(USAGE);
    expect(out.stderr).toBe('');
  });

  it('exits 2 with stderr for usage errors and no stdout', async () => {
    const cases = [
      ['nope'],
      ['gate'],
      ['gate', 'nope'],
      ['lint'],
      ['lint', 'a', 'b'],
      ['test', 'a', 'b'],
      ['--wat'],
    ];

    for (const argv of cases) {
      const { out, io } = capture();
      const code = await main(argv, io);
      expect(code).toBe(2);
      expect(out.stdout).toBe('');
      expect(out.stderr).toContain('Usage:');
    }

    const { out, io } = capture();
    expect(await main(['nope'], io)).toBe(2);
    expect(out.stderr).toContain('Unknown command: nope');
  });
});
