// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// What a gate stamp claims (#177): race run, go vet, what was left out, and a
// time limit that is not a test failure.

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  computeTreeFingerprint,
  detectGate,
  findGitDir,
  readStamp,
  runGate,
  verifyStamp,
} from '../src/lib/gate';
import type { GateRunner, GateStep } from '../src/lib/gate';
import { gateRunTool } from '../src/tools/gate-run';
import { formatGateVerifyResult } from '../src/tools/gate-verify';

const dirs: string[] = [];
const savedEnv = { CGO_ENABLED: process.env.CGO_ENABLED, PATH: process.env.PATH };

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-gate-go-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, 'utf8');
  }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
  return dir;
}

const GO_MOD = 'module example.test/demo\n\ngo 1.21\n';

/** Answers the probe: whether `go test` works with and without -race. */
function probe(race: number | 'timeout', plain = 0): GateRunner {
  return async (command) => {
    if (!command.includes('-race')) return { exitCode: plain, output: '' };
    if (race === 'timeout') return { exitCode: null, output: '', timedOut: true };
    return { exitCode: race, output: race === 0 ? '' : 'go: -race requires cgo\n' };
  };
}

async function testsCommand(runner: GateRunner): Promise<string[] | undefined> {
  const dir = project({ 'go.mod': GO_MOD });
  const detection = await detectGate(dir, undefined, { probe: runner });
  return detection.steps.find((step) => step.name === 'tests')?.command;
}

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

async function gateRun(dir: string): Promise<string> {
  const raw = await gateRunTool.execute({ directory: dir }, toolCtx(dir));
  return typeof raw === 'string' ? raw : raw.output;
}

async function stampOf(dir: string) {
  return readStamp((await findGitDir(dir)) as string)!;
}

describe('Go steps', () => {
  it('runs go vet as its own step', async () => {
    const dir = project({ 'go.mod': GO_MOD });
    const { steps } = await detectGate(dir, undefined, { probe: probe(0) });
    expect(steps.find((step) => step.name === 'go-vet')?.command).toEqual(['go', 'vet', './...']);
  });

  it('tests with -race and keeps the test cache', async () => {
    expect(await testsCommand(probe(0))).toEqual(['go', 'test', '-race', './...']);
  });

  it('tests without -race and says why when only the race run fails', async () => {
    const dir = project({ 'go.mod': GO_MOD });
    const detection = await detectGate(dir, undefined, { probe: probe(2) });

    expect(detection.steps.at(-1)?.command).toEqual(['go', 'test', './...']);
    expect(detection.notRun).toContain(
      'no race run: -race does not work here (go: -race requires cgo); the tests step is plain go test'
    );
  });

  it('keeps -race when go test fails without it too', async () => {
    expect(await testsCommand(probe(1, 1))).toContain('-race');
  });

  it('keeps -race when the probe runs into its time limit', async () => {
    expect(await testsCommand(probe('timeout'))).toContain('-race');
  });

  it('says that golangci-lint did not run when it is not installed', async () => {
    const dir = project({ 'go.mod': GO_MOD });
    process.env.PATH = dir;
    const detection = await detectGate(dir, undefined, { probe: probe(0) });
    expect(detection.notRun).toContain('no golangci-lint run: golangci-lint is not on PATH');
  });

  it('says that Go is not checked when Deno takes precedence', async () => {
    const dir = project({ 'go.mod': GO_MOD, 'deno.json': '{}' });
    const detection = await detectGate(dir);
    expect(detection.notRun?.[0]).toStartWith('no Go checks:');
  });
});

describe('checks auto-detection leaves out', () => {
  async function gaps(files: Record<string, string>): Promise<string> {
    const detection = await detectGate(project(files), undefined, { probe: probe(0) });
    return detection.notRun?.join('\n') ?? '';
  }

  it('names the package.json scripts that go.mod pushes out', async () => {
    const scripts = { typecheck: 'tsc', test: 'x' };
    const found = await gaps({ 'go.mod': GO_MOD, 'package.json': JSON.stringify({ scripts }) });
    expect(found).toContain('no TypeScript/package.json typecheck or tests:');
  });

  it('names the bun test default of a package project without scripts', async () => {
    const found = await gaps({ 'go.mod': GO_MOD, 'package.json': '{}' });
    expect(found).toContain('no TypeScript/package.json tests:');
  });

  it('names the typecheck a tsconfig above the directory would have got', async () => {
    const root = project({ 'tsconfig.json': '{}', 'sub/go.mod': GO_MOD });
    const detection = await detectGate(join(root, 'sub'), undefined, { probe: probe(0) });
    expect(detection.notRun?.join('\n')).toContain('no TypeScript/package.json typecheck:');
  });

  it('takes scripts that are not strings as absent', async () => {
    const scripts = { typecheck: true, test: 1 };
    const found = await gaps({ 'go.mod': GO_MOD, 'package.json': JSON.stringify({ scripts }) });
    expect(found).toContain('no TypeScript/package.json tests:');
  });

  it('names the Deno checks that PHP pushes out', async () => {
    expect(await gaps({ 'composer.json': '{}', 'deno.json': '{}' })).toContain(
      'no Deno typecheck or tests:'
    );
  });

  it('names the Rust checks that go.mod pushes out', async () => {
    expect(await gaps({ 'go.mod': GO_MOD, 'Cargo.toml': '' })).toContain('no Rust checks:');
  });

  it('names the missing phpstan', async () => {
    expect(await gaps({ 'composer.json': '{}' })).toContain(
      'no static analysis: vendor/bin/phpstan not found'
    );
  });

  it('names the typecheck Deno has no entry file for', async () => {
    expect(await gaps({ 'deno.json': '{}' })).toContain('no typecheck: no entry file');
  });
});

describe('what the stamp names', () => {
  const steps: GateStep[] = [
    { name: 'build', command: ['build', 'all'] },
    { name: 'tests', command: ['test', 'all'] },
  ];
  const passing: GateRunner = async () => ({ exitCode: 0, output: '' });
  const failing: GateRunner = async () => ({ exitCode: 1, output: 'broken\n' });

  it('records each command', async () => {
    const dir = project({});
    await runGate(steps, { cwd: dir, runner: passing });
    expect((await stampOf(dir)).steps.map((step) => step.command)).toEqual([
      ['build', 'all'],
      ['test', 'all'],
    ]);
  });

  it('records the steps not reached after a failure', async () => {
    const dir = project({});
    await runGate(steps, { cwd: dir, runner: failing });
    expect((await stampOf(dir)).notRun).toEqual(['tests: not reached after build']);
  });

  it('records that no tests ran without a test runner', async () => {
    const dir = project({});
    await runGate([], { cwd: dir, testsSkipped: 'nothing found' });
    expect((await stampOf(dir)).notRun).toEqual(['no tests: nothing found']);
  });

  it('is shown by gate_verify', async () => {
    const dir = project({});
    await runGate(steps, { cwd: dir, runner: passing, notRun: ['no race run: example'] });
    const { state, stamp } = await verifyStamp(dir);
    const lines = formatGateVerifyResult(state, stamp).split('\n');

    expect(lines[0]).toStartWith('fresh-green — ');
    expect(lines[0]).toEndWith(' (1 check not run)');
    expect(lines.slice(1)).toEqual([
      '  ran: build ok (build all)',
      '  ran: tests ok (test all)',
      '  not run: no race run: example',
    ]);
  });
});

describe('gate_verify first line', () => {
  async function verified(notRun: string[]): Promise<string[]> {
    const dir = project({});
    const runner: GateRunner = async () => ({ exitCode: 0, output: '' });
    await runGate([{ name: 'tests', command: ['t'] }], { cwd: dir, runner, notRun });
    const { state, stamp } = await verifyStamp(dir);
    return formatGateVerifyResult(state, stamp).split('\n');
  }

  it('is unmarked when nothing was left out', async () => {
    expect((await verified([]))[0]).toMatch(/, gated \S+$/);
  });

  it('counts several gaps', async () => {
    expect((await verified(['a', 'b']))[0]).toEndWith(' (2 checks not run)');
  });

  /** Writes a stamp for the current tree by hand, as it would lie on disk. */
  async function stored(fields: Record<string, unknown>): Promise<string[]> {
    const dir = project({});
    const gitDir = (await findGitDir(dir)) as string;
    const stamp = {
      version: 1,
      tool: 'gate_run',
      toolVersion: '0.22.3',
      fingerprint: await computeTreeFingerprint(dir),
      head: null,
      gatedAt: '2026-01-01T00:00:00.000Z',
      overall: 'green',
      steps: [{ name: 'tests', ok: true, durationMs: 1, exitCode: 0 }],
      ...fields,
    };
    writeFileSync(join(gitDir, 'four-gate.json'), JSON.stringify(stamp), 'utf8');
    const verdict = await verifyStamp(dir);
    return formatGateVerifyResult(verdict.state, verdict.stamp).split('\n');
  }

  it('reads a damaged stamp as missing', async () => {
    const step = { name: 'tests', ok: true, durationMs: 1, exitCode: 0 };
    const damaged = [
      { steps: [null] },
      { steps: [{}] },
      { steps: [[]] },
      { steps: [{ ...step, command: 'go test' }] },
      { notRun: 'no race run' },
      { notRun: [1] },
    ];
    for (const fields of damaged) expect((await stored(fields))[0]).toStartWith('missing — ');
  });

  it('does not read a stamp of an older gate_run as complete', async () => {
    const lines = await stored({});
    expect(lines[0]).toStartWith('fresh-green — ');
    expect(lines[0]).toEndWith(' (coverage unknown)');
    expect(lines).toContain('  not run: unknown, stamp written by an older gate_run');
  });
});

describe('time limit', () => {
  function slowProject(): string {
    const step = { name: 'tests', command: ['sleep', '5'], timeoutMs: 200 };
    return project({ '.supertools.json': JSON.stringify({ gate: { steps: [step] } }) });
  }

  it('is reported as such and names timeoutMs', async () => {
    const dir = slowProject();
    const output = await gateRun(dir);

    expect(output).toMatch(/^ {2}tests {2}timeout {2}/m);
    expect(output).toContain('time limit reached: "tests" was stopped after 200 ms');
    // only Go's output is known well enough to say that nothing failed
    expect(output).not.toContain('no test failure was reported');
    expect(output).toContain('"timeoutMs"');
    expect((await stampOf(dir)).steps[0].timedOut).toBe(true);
    const { state, stamp } = await verifyStamp(dir);
    expect(formatGateVerifyResult(state, stamp)).toContain('ran: tests timeout (sleep 5)');
  });

  it('does not mark a failed test as a time limit', async () => {
    const dir = project({});
    const runner: GateRunner = async () => ({ exitCode: 1, output: '--- FAIL: TestX\n' });
    const result = await runGate([{ name: 'tests', command: ['t'] }], { cwd: dir, runner });
    expect(result.steps[0].timedOut).toBeUndefined();
    expect(result.steps[0].detail).not.toContain('time limit');
  });

  it('mentions failures printed before the stop', async () => {
    const dir = project({});
    const runner: GateRunner = async () => ({
      exitCode: null,
      output: '--- FAIL: TestX\n',
      timedOut: true,
    });
    const result = await runGate([{ name: 'tests', command: ['t'] }], { cwd: dir, runner });
    expect(result.steps[0].detail).toContain('already reports failures');
  });

  it('is red even when the stopped command exits with 0', async () => {
    const dir = project({});
    const runner: GateRunner = async () => ({ exitCode: 0, output: '', timedOut: true });
    const result = await runGate([{ name: 'tests', command: ['t'] }], { cwd: dir, runner });
    expect(result.overall).toBe('red');
  });
});

// Real toolchain: only where this machine can build and run a race binary.
const canRace =
  Bun.which('go') !== null &&
  Bun.spawnSync(['go', 'test', '-race', '-run=^$', 'unicode/utf8']).exitCode === 0;

const RACY: Record<string, string> = {
  // go vet wants 1.22 for the range over a number below.
  'go.mod': GO_MOD.replace('go 1.21', 'go 1.22'),
  'racy_test.go': `package demo

import (
	"sync"
	"testing"
)

func TestRace(t *testing.T) {
	n := 0
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n++
		}()
	}
	wg.Wait()
	t.Log(n)
}
`,
};

describe.skipIf(!canRace)('gate_run on a real Go project', () => {
  it('is red for a data race without any configuration', async () => {
    const dir = project(RACY);
    const output = await gateRun(dir);

    expect(output).toContain('race detected during execution of test');
    expect(output).toContain('overall: red');
  }, 300_000);

  it('is not red without cgo, and says that no race run took place', async () => {
    const dir = project(RACY);
    process.env.CGO_ENABLED = '0';
    const output = await gateRun(dir);

    expect(output).toContain('not run: no race run');
    expect(output).toContain('overall: green');
    expect((await stampOf(dir)).notRun?.join('\n')).toContain('no race run');
  }, 300_000);
});
