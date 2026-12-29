// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import packageJson from '../../package.json';
import { findVendorBinary } from '../tools/lint-file';
import { detectFramework } from '../tools/run-tests';
import { findDenoRoot, findTsconfigRoot } from './ts-module';

export interface GateStep {
  name: string;
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Prepended to the failure detail so the cause is named, not just the tool output. */
  hint?: string;
}

export interface GateStepResult {
  name: string;
  ok: boolean;
  durationMs: number;
  exitCode: number | null;
  detail?: string;
  /** Absolute path of the full step output log inside the resolved git dir. */
  log?: string;
  /** Line count of the full step output (tool output only; never written to the stamp). */
  logLines?: number;
  /** Reason the step log could not be written; tool output only, stripped from the stamp. */
  logError?: string;
  /** What was run; missing in stamps written by older versions. */
  command?: string[];
  /** The step was stopped at its time limit, which is not the same as a failed check. */
  timedOut?: boolean;
}

export interface GateStamp {
  version: 1;
  tool: string;
  toolVersion: string;
  fingerprint: string;
  head: string | null;
  gatedAt: string;
  overall: 'green' | 'red';
  steps: GateStepResult[];
  /** Checks this stamp does not cover, one sentence each. */
  notRun?: string[];
}

export type GateVerifyState = 'fresh-green' | 'fresh-red' | 'stale' | 'missing';

/** Honest tool version, bundled from package.json at build time. */
export const GATE_TOOL_VERSION: string = packageJson.version;

export const GATE_TOOL_NAME = 'gate_run';
export const GATE_STAMP_FILE = 'four-gate.json';
export const GATE_LOG_DIR = 'four-gate';

const DEFAULT_STEP_TIMEOUT_MS = 600_000;
const TAIL_LINES = 20;

interface GitResult {
  ok: boolean;
  exitCode: number | null;
  stdout: Uint8Array;
  stderr: string;
}

const decoder = new TextDecoder();

async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const proc = Bun.spawn(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { ok: exitCode === 0, exitCode, stdout: new Uint8Array(out), stderr: err };
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      stdout: new Uint8Array(),
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

function gitText(result: GitResult): string {
  return decoder.decode(result.stdout);
}

/** Absolute git directory for `cwd`, or null when it is not a git repository. */
export async function findGitDir(cwd: string): Promise<string | null> {
  if (!existsSync(cwd)) return null;
  const result = await runGit(cwd, ['rev-parse', '--git-dir']);
  if (!result.ok) return null;
  const raw = gitText(result).trim();
  if (!raw) return null;
  return resolve(cwd, raw);
}

/**
 * SHA-256 over HEAD, `git diff HEAD --binary` and every untracked non-ignored
 * file (path + bytes). Any edit, stage or new file changes the hash; recomputing
 * without changes is stable.
 */
export async function computeTreeFingerprint(cwd: string): Promise<string> {
  const hash = createHash('sha256');

  const headResult = await runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
  const head = headResult.ok ? gitText(headResult).trim() : null;
  hash.update(Buffer.from(`head:${head ?? 'none'}\n`, 'utf8'));

  if (head) {
    const diff = await runGit(cwd, ['diff', 'HEAD', '--binary']);
    hash.update(Buffer.from(diff.stdout));
  } else {
    const unstaged = await runGit(cwd, ['diff', '--binary']);
    hash.update(Buffer.from(unstaged.stdout));
    const staged = await runGit(cwd, ['diff', '--cached', '--binary']);
    hash.update(Buffer.from(staged.stdout));
  }

  const untracked = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  const paths = gitText(untracked)
    .split('\0')
    .filter((path) => path.length > 0)
    .sort();

  for (const relPath of paths) {
    hash.update(Buffer.from(`${relPath}\0`, 'utf8'));
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(resolve(cwd, relPath));
    } catch {
      // A directory/symlink target that cannot be read still hashes its path.
      bytes = new Uint8Array();
    }
    hash.update(Buffer.from(bytes));
    hash.update(Buffer.from('\0'));
  }

  return hash.digest('hex');
}

export async function readHead(cwd: string): Promise<string | null> {
  const result = await runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
  if (!result.ok) return null;
  const value = gitText(result).trim();
  return value.length > 0 ? value : null;
}

export function stampPath(gitDir: string): string {
  return join(gitDir, GATE_STAMP_FILE);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** The parts gate_verify walks over; a wrong shape there would throw. */
function isStampStep(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { name, ok, command } = value as Record<string, unknown>;
  // command came later than the other fields; an older stamp has none.
  return (
    typeof name === 'string' &&
    typeof ok === 'boolean' &&
    (command === undefined || isStringList(command))
  );
}

function isStamp(value: unknown): value is GateStamp {
  if (typeof value !== 'object' || value === null) return false;
  const stamp = value as Record<string, unknown>;
  return (
    stamp.version === 1 &&
    typeof stamp.tool === 'string' &&
    typeof stamp.toolVersion === 'string' &&
    typeof stamp.fingerprint === 'string' &&
    (stamp.head === null || typeof stamp.head === 'string') &&
    typeof stamp.gatedAt === 'string' &&
    (stamp.overall === 'green' || stamp.overall === 'red') &&
    Array.isArray(stamp.steps) &&
    stamp.steps.every(isStampStep) &&
    (stamp.notRun === undefined || isStringList(stamp.notRun))
  );
}

/** Read the stamp; corrupt or unreadable content returns null. */
export function readStamp(gitDir: string): GateStamp | null {
  let raw: string;
  try {
    raw = readFileSync(stampPath(gitDir), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStamp(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeStamp(gitDir: string, stamp: GateStamp): void {
  writeFileSync(stampPath(gitDir), `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
}

export async function verifyStamp(
  cwd: string
): Promise<{ state: GateVerifyState; stamp: GateStamp | null }> {
  const gitDir = await findGitDir(cwd);
  if (!gitDir) return { state: 'missing', stamp: null };

  const stamp = readStamp(gitDir);
  if (!stamp) return { state: 'missing', stamp: null };

  const fingerprint = await computeTreeFingerprint(cwd);
  if (fingerprint !== stamp.fingerprint) return { state: 'stale', stamp };

  return { state: stamp.overall === 'green' ? 'fresh-green' : 'fresh-red', stamp };
}

// ---------------------------------------------------------------------------
// Gate detection
// ---------------------------------------------------------------------------

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface PackageJsonShape {
  scripts?: Record<string, string>;
}

function readPackage(dir: string): PackageJsonShape | null {
  return readJson<PackageJsonShape>(join(dir, 'package.json'));
}

function denoEntry(root: string): string | null {
  for (const name of ['deno.json', 'deno.jsonc']) {
    const path = join(root, name);
    if (!isFile(path)) continue;
    const json = readJson<{ exports?: unknown }>(path);
    const exportsField = json?.exports;
    if (typeof exportsField === 'string' && exportsField.length > 0) return exportsField;
    if (typeof exportsField === 'object' && exportsField !== null) {
      for (const value of Object.values(exportsField as Record<string, unknown>)) {
        if (typeof value === 'string' && value.length > 0) return value;
      }
    }
  }
  for (const candidate of ['mod.ts', 'main.ts', 'src/main.ts']) {
    if (isFile(join(root, candidate))) return candidate;
  }
  return null;
}

async function listConsoleCommands(consolePath: string, cwd: string): Promise<Set<string>> {
  const commands = new Set<string>();
  try {
    const proc = Bun.spawn(['php', consolePath, 'list', '--format=json'], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    if (exitCode !== 0) return commands;

    const parsing = JSON.parse(out) as { commands?: Array<{ name?: unknown }> };
    if (!Array.isArray(parsing.commands)) return commands;
    for (const command of parsing.commands) {
      if (typeof command.name === 'string') commands.add(command.name);
    }
  } catch {
    // An unreadable console command list means the framework gate is skipped.
  }
  return commands;
}

function cloneStep(step: GateStep): GateStep {
  return {
    name: step.name,
    command: [...step.command],
    ...(step.cwd !== undefined ? { cwd: step.cwd } : {}),
    ...(step.env !== undefined ? { env: { ...step.env } } : {}),
    ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
    ...(step.hint !== undefined ? { hint: step.hint } : {}),
  };
}

export const NO_TEST_RUNNER_REASON = 'no test runner detected — set .supertools.json gate.steps';

export interface GateDetection {
  steps: GateStep[];
  testsSkipped?: string;
  /** Checks auto-detection had to leave out or weaken, one sentence each. */
  notRun?: string[];
}

export interface GateDetectOptions {
  /** Runs the race detector probe; tests replace it. */
  probe?: GateRunner;
}

const RACE_PROBE_TIMEOUT_MS = 300_000;

/**
 * Null when `go test -race` can be used, else why not. It builds and runs a
 * race test binary of a tiny standard package, because cgo being enabled or a
 * compiler being on PATH does not prove that one links and starts. The answer is
 * "no" only when the same run without -race passes: a broken toolchain or a
 * probe that ran into its limit keeps -race, so the tests step shows the error
 * instead of the race run being dropped.
 */
async function raceUnavailableReason(cwd: string, probe: GateRunner): Promise<string | null> {
  const options = {
    cwd,
    env: { ...(process.env as Record<string, string>) },
    timeoutMs: RACE_PROBE_TIMEOUT_MS,
  };
  const args = ['-run=^$', 'unicode/utf8'];
  try {
    const race = await probe(['go', 'test', '-race', ...args], options);
    if (race.exitCode === 0 || race.timedOut) return null;
    const plain = await probe(['go', 'test', ...args], options);
    if (plain.exitCode !== 0) return null;
    const lines = race.output.split('\n').map((line) => line.trim());
    return (
      lines.find((line) => line !== '' && !line.startsWith('#') && !line.startsWith('FAIL')) ??
      `the probe exited with code ${race.exitCode}`
    );
  } catch {
    return null;
  }
}

const DENO_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'target',
  '.next',
  'coverage',
  'build',
  '.worktrees',
]);
const DENO_SCAN_MAX_FILES = 200;
const DENO_SCAN_MAX_DIRS = 500;
const DENO_TEST_LINE = /^\s*Deno\.test\(/;

/**
 * Heuristic for projects without deno.json(c) and without a Bun/Node project
 * marker: scan the root recursively for `_test.ts` / `.test.ts` files with a
 * line starting (after optional whitespace) with `Deno.test(`. Stops at the
 * first hit; inspects at most 200 candidate test files and visits at most 500
 * directories (each scan() invocation counts).
 */
function hasDenoTestFiles(dir: string): boolean {
  let inspected = 0;
  let visitedDirs = 0;

  function scan(current: string): boolean {
    if (visitedDirs >= DENO_SCAN_MAX_DIRS) return false;
    visitedDirs += 1;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (inspected >= DENO_SCAN_MAX_FILES) return false;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (DENO_SCAN_SKIP_DIRS.has(entry.name)) continue;
        if (scan(full)) return true;
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('_test.ts') && !entry.name.endsWith('.test.ts')) continue;
      inspected += 1;
      try {
        const content = readFileSync(full, 'utf8');
        if (content.split(/\r?\n/).some((line) => DENO_TEST_LINE.test(line))) return true;
      } catch {
        // An unreadable candidate does not match.
      }
      if (inspected >= DENO_SCAN_MAX_FILES) return false;
    }
    return false;
  }

  return scan(dir);
}

function hasBunProjectMarker(dir: string): boolean {
  for (const name of ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml']) {
    if (isFile(join(dir, name))) return true;
  }
  return false;
}

/**
 * Detect the ordered gate steps for `cwd` and whether tests were skipped. A
 * non-empty `configSteps` replaces auto-detection completely (and never reports
 * skipped tests).
 */
export async function detectGate(
  cwd: string,
  configSteps?: GateStep[],
  options: GateDetectOptions = {}
): Promise<GateDetection> {
  if (configSteps && configSteps.length > 0) {
    return { steps: configSteps.map(cloneStep) };
  }

  const dir = resolve(cwd);
  const steps: GateStep[] = [];
  const notRun: string[] = [];

  const isPhp = isFile(join(dir, 'composer.json'));
  const denoRoot = findDenoRoot(dir);
  const isDeno = denoRoot !== null;
  const isGo = isFile(join(dir, 'go.mod'));
  const isRust = isFile(join(dir, 'Cargo.toml'));
  const isTs = findTsconfigRoot(dir) !== null || isFile(join(dir, 'package.json'));

  const pkg = readPackage(dir);
  const scripts = pkg?.scripts ?? {};
  const hasLintScript = typeof scripts.lint === 'string' && scripts.lint.trim().length > 0;

  // One language gets the static analysis and tests; name the ones it pushes out.
  const winner = isPhp ? 'PHP' : isDeno ? 'Deno' : isGo ? 'Go' : isRust ? 'Rust' : null;
  for (const [language, marker, present] of [
    ['Go', 'go.mod', isGo],
    ['Rust', 'Cargo.toml', isRust],
  ] as const) {
    if (present && winner !== language) {
      notRun.push(
        `no ${language} checks: ${marker} is present, but auto-detection runs the ${winner} checks only — list the ${language} commands in .supertools.json gate.steps`
      );
    }
  }
  // Deno lint can still run under PHP, so only the other two checks are named.
  if (isDeno && winner !== 'Deno') {
    notRun.push(
      `no Deno typecheck or tests: a Deno config is present, but auto-detection runs the ${winner} checks instead — list the Deno commands in .supertools.json gate.steps`
    );
  }
  if (winner !== null) {
    // What a package project would have got: its typecheck, and at least bun test.
    const hasTypecheckScript =
      typeof scripts.typecheck === 'string' && scripts.typecheck.trim().length > 0;
    const dropped = [
      ...(hasTypecheckScript || findTsconfigRoot(dir) !== null ? ['typecheck'] : []),
      ...(hasBunProjectMarker(dir) ? ['tests'] : []),
    ];
    if (dropped.length > 0) {
      notRun.push(
        `no TypeScript/package.json ${dropped.join(' or ')}: auto-detection runs the ${winner} checks instead — list the commands in .supertools.json gate.steps`
      );
    }
  }

  const vendorPint = isPhp ? findVendorBinary('pint', dir) : null;
  const vendorPhpstan = isPhp ? findVendorBinary('phpstan', dir) : null;
  const vendorPhpunit = isPhp ? findVendorBinary('phpunit', dir) : null;

  // 0. Lockfile: a bun.lock that no longer matches package.json is caught before
  //    anything else (#163). Without a bun.lock the step is not added.
  if (isFile(join(dir, 'bun.lock'))) {
    steps.push({
      name: 'lockfile',
      command: ['bun', 'install', '--frozen-lockfile'],
      cwd: dir,
      hint: 'bun.lock out of sync with package.json — run bun install and commit bun.lock',
    });
  }

  // 1. Lint
  if (hasLintScript) {
    steps.push({ name: 'lint', command: ['bun', 'run', 'lint'], cwd: dir });
  } else if (isDeno && denoRoot) {
    steps.push({ name: 'lint', command: ['deno', 'lint', '.'], cwd: denoRoot });
  } else if (isPhp && vendorPint) {
    steps.push({
      name: 'lint',
      command: ['php', vendorPint, '--test'],
      cwd: dir,
      env: { XDEBUG_MODE: 'off' },
    });
  }

  // 2. Static analysis
  if (isPhp) {
    if (vendorPhpstan) {
      steps.push({
        name: 'phpstan',
        command: ['php', vendorPhpstan, 'analyse', '--no-progress'],
        cwd: dir,
        env: { XDEBUG_MODE: 'off' },
      });
    } else {
      notRun.push('no static analysis: vendor/bin/phpstan not found');
    }
  } else if (isDeno && denoRoot) {
    const entry = denoEntry(denoRoot);
    if (entry) {
      steps.push({ name: 'typecheck', command: ['deno', 'check', entry], cwd: denoRoot });
    } else {
      notRun.push(
        'no typecheck: no entry file for deno check (deno.json exports, mod.ts, main.ts, src/main.ts)'
      );
    }
  } else if (isGo) {
    steps.push({ name: 'go-build', command: ['go', 'build', './...'], cwd: dir });
    steps.push({ name: 'go-vet', command: ['go', 'vet', './...'], cwd: dir });
    // PATH as the steps get it; without the option Bun reads the one it started with.
    if (Bun.which('golangci-lint', { PATH: process.env.PATH ?? '' })) {
      steps.push({ name: 'golangci', command: ['golangci-lint', 'run', './...'], cwd: dir });
    } else {
      notRun.push('no golangci-lint run: golangci-lint is not on PATH');
    }
  } else if (isRust) {
    steps.push({
      name: 'clippy',
      command: ['cargo', 'clippy', '--all-targets'],
      cwd: dir,
      timeoutMs: 300_000,
    });
  } else if (isTs) {
    if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim().length > 0) {
      steps.push({ name: 'typecheck', command: ['bun', 'run', 'typecheck'], cwd: dir });
    } else if (findTsconfigRoot(dir)) {
      steps.push({ name: 'typecheck', command: ['bun', 'x', 'tsc', '--noEmit'], cwd: dir });
    }
  }

  // 3. Framework gate (Symfony) only when bin/console exists.
  const consolePath = join(dir, 'bin', 'console');
  if (isFile(consolePath)) {
    const available = await listConsoleCommands(consolePath, dir);
    for (const command of [
      'cache:clear',
      'lint:container',
      'lint:yaml',
      'lint:twig',
      'lint:xliff',
    ]) {
      if (!available.has(command)) continue;
      steps.push({
        name: `symfony:${command}`,
        command: ['php', consolePath, command],
        cwd: dir,
        env: { XDEBUG_MODE: 'off' },
      });
    }
  }

  // 4. Tests
  let testsAdded = false;
  if (isPhp) {
    if (vendorPhpunit) {
      steps.push({
        name: 'tests',
        command: ['php', vendorPhpunit, '--no-coverage'],
        cwd: dir,
        env: { XDEBUG_MODE: 'off' },
      });
      testsAdded = true;
    }
  } else if (isDeno && denoRoot) {
    steps.push({ name: 'tests', command: ['deno', 'test'], cwd: denoRoot });
    testsAdded = true;
  } else if (isGo) {
    // No -count=1: an unchanged package may be answered from the test cache.
    const noRace = await raceUnavailableReason(dir, options.probe ?? defaultGateRunner);
    if (noRace !== null) {
      notRun.push(
        `no race run: -race does not work here (${noRace}); the tests step is plain go test`
      );
    }
    const race = noRace === null ? ['-race'] : [];
    steps.push({ name: 'tests', command: ['go', 'test', ...race, './...'], cwd: dir });
    testsAdded = true;
  } else if (isRust) {
    steps.push({ name: 'tests', command: ['cargo', 'test'], cwd: dir, timeoutMs: 600_000 });
    testsAdded = true;
  } else if (hasBunProjectMarker(dir)) {
    // A Bun/Node project marker is checked first and wins over the Deno
    // test-file heuristic (#195): Vitest/Jest from package.json, else bun test.
    const framework = detectFramework(dir);
    if (framework === 'vitest') {
      steps.push({ name: 'tests', command: ['bun', 'x', 'vitest', 'run'], cwd: dir });
      testsAdded = true;
    } else if (framework === 'jest') {
      steps.push({ name: 'tests', command: ['bun', 'x', 'jest'], cwd: dir });
      testsAdded = true;
    } else {
      steps.push({ name: 'tests', command: ['bun', 'test'], cwd: dir });
      testsAdded = true;
    }
  } else if (hasDenoTestFiles(dir)) {
    // Deno project without deno.json(c) or a Bun/Node marker: a test file with
    // a line starting with Deno.test( is enough.
    steps.push({ name: 'tests', command: ['deno', 'test'], cwd: dir });
    testsAdded = true;
  }

  return {
    steps,
    ...(testsAdded ? {} : { testsSkipped: NO_TEST_RUNNER_REASON }),
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}

/**
 * Detect the ordered gate steps for `cwd`. A non-empty `configSteps` replaces
 * auto-detection completely.
 */
export async function detectGateSteps(cwd: string, configSteps?: GateStep[]): Promise<GateStep[]> {
  return (await detectGate(cwd, configSteps)).steps;
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface GateCommandOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface GateCommandResult {
  exitCode: number | null;
  output: string;
  /** The runner stopped the command because it reached its time limit. */
  timedOut?: boolean;
}

export type GateRunner = (
  command: string[],
  options: GateCommandOptions
) => Promise<GateCommandResult>;

/** How long a stopped group gets to disappear, and its output to end. */
const STOP_GRACE_MS = 1000;

/** Signals the step's whole process group, so that no child of it goes on writing. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // Windows has no process groups to address this way.
    process.kill(process.platform === 'win32' ? pid : -pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Collects a pipe; `stop` ends it when something outside the group still holds it open. */
function collect(stream: ReadableStream<Uint8Array>): {
  text: Promise<string>;
  stop: () => void;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const read = async (): Promise<string> => {
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  };
  return { text: read(), stop: () => void reader.cancel().catch(() => {}) };
}

export const defaultGateRunner: GateRunner = async (command, options) => {
  const proc = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  });
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);

  const later: ReturnType<typeof setTimeout>[] = [];
  let timedOut = false;
  later.push(
    setTimeout(() => {
      timedOut = true;
      signalGroup(proc.pid, 'SIGTERM');
      later.push(
        setTimeout(() => {
          signalGroup(proc.pid, 'SIGKILL');
          later.push(
            setTimeout(() => {
              out.stop();
              err.stop();
            }, STOP_GRACE_MS)
          );
        }, STOP_GRACE_MS)
      );
    }, options.timeoutMs)
  );

  try {
    const [stdout, stderr] = await Promise.all([out.text, err.text]);
    const exitCode = await proc.exited;
    if (timedOut) {
      // A child may have closed the pipes and still run: end it before the stamp is written.
      signalGroup(proc.pid, 'SIGKILL');
      for (let i = 0; i < 100 && signalGroup(proc.pid, 0); i++) await Bun.sleep(10);
    }
    return { exitCode, output: `${stdout}${stderr}`, ...(timedOut ? { timedOut } : {}) };
  } finally {
    for (const timer of later) clearTimeout(timer);
  }
};

export interface GateRunOptions {
  cwd: string;
  runner?: GateRunner;
  toolVersion?: string;
  now?: () => Date;
  /** Set when auto-detection found no test runner, so the overall gate is incomplete. */
  testsSkipped?: string;
  /** Checks auto-detection left out, recorded in the stamp. */
  notRun?: string[];
}

export interface GateRunResult {
  overall: 'green' | 'red' | 'incomplete';
  steps: GateStepResult[];
  stamp: GateStamp | null;
  stampPath: string | null;
  testsSkipped?: string;
  /** Everything the run does not cover, as written to the stamp. */
  notRun?: string[];
  error?: string;
}

function tail(text: string, lines = TAIL_LINES): string {
  const parts = text.replace(/\r\n/g, '\n').split('\n');
  while (parts.length > 0 && parts[parts.length - 1].trim() === '') parts.pop();
  return parts.slice(-lines).join('\n');
}

/** Number of lines in a full step output; a single trailing newline adds no line. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.replace(/\r\n/g, '\n').split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

/** Sanitize a step name into a single safe file name; letters, digits, `.`, `_` and `-` stay. */
export function sanitizeStepFileName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
  return safe.length > 0 ? safe : '_';
}

/** Absolute log path inside the resolved git dir (same base as the stamp); shown and stored in the stamp. */
export function gateLogPath(gitDir: string, stepName: string): string {
  return join(gitDir, GATE_LOG_DIR, `${sanitizeStepFileName(stepName)}.log`);
}

/**
 * Assign a log file name per step. Unique sanitized names keep `<base>.log`;
 * when several steps sanitize to the same base, each gets a deterministic
 * `-<8hex>` suffix derived from the original name and its occurrence so logs
 * never overwrite each other.
 */
function assignLogFileNames(steps: GateStep[]): string[] {
  const bases = steps.map((step) => sanitizeStepFileName(step.name));
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);
  const seen = new Map<string, number>();
  return steps.map((step, index) => {
    const base = bases[index]!;
    if ((counts.get(base) ?? 0) <= 1) return `${base}.log`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    const hash = createHash('sha256')
      .update(`${step.name}\0${occurrence}`)
      .digest('hex')
      .slice(0, 8);
    return `${base}-${hash}.log`;
  });
}

/** Strip tool-only fields (logLines, logError) before writing the stamp. */
function stampStep(step: GateStepResult): GateStepResult {
  return {
    name: step.name,
    ok: step.ok,
    durationMs: step.durationMs,
    exitCode: step.exitCode,
    ...(step.command !== undefined ? { command: step.command } : {}),
    ...(step.timedOut ? { timedOut: true } : {}),
    ...(step.detail !== undefined ? { detail: step.detail } : {}),
    ...(step.log !== undefined ? { log: step.log } : {}),
  };
}

/** How the auto-detected runners print a failure while they are still running. */
const FAILURE_MARKERS = [
  /^\s*--- FAIL:|WARNING: DATA RACE/m, // go
  /\.\.\. FAILED|test result: FAILED|panicked at/, // cargo, deno
  /FAILURES!|ERRORS!|^There (was|were) \d+ (failure|error)/m, // phpunit
  /^\(fail\) |^\s*[✗×] /m, // bun, vitest
  /^\s*● |^\s*FAIL /m, // jest, vitest
];

/** First detail lines of a step that reached its time limit. */
function timeoutNotice(step: GateStep, timeoutMs: number, output: string): string[] {
  const reported = FAILURE_MARKERS.some((marker) => marker.test(output));
  // Only Go prints every failure as it happens: elsewhere silence proves nothing.
  const silence = step.command[0] === 'go' ? 'no test failure was reported up to then' : '';
  return [
    `time limit reached: "${step.name}" was stopped after ${timeoutMs} ms${
      [reported ? 'the output up to then already reports failures' : silence]
        .filter(Boolean)
        .map((note) => `; ${note}`)
        .join('')
    }.`,
    'Raise "timeoutMs" of this step in .supertools.json gate.steps (the list replaces auto-detection).',
  ];
}

export async function runGate(steps: GateStep[], options: GateRunOptions): Promise<GateRunResult> {
  const gitDir = await findGitDir(options.cwd);
  if (!gitDir) {
    return {
      overall: 'red',
      steps: [],
      stamp: null,
      stampPath: null,
      ...(options.testsSkipped !== undefined ? { testsSkipped: options.testsSkipped } : {}),
      error: `Not a git repository: ${options.cwd}`,
    };
  }

  let fingerprint: string;
  let head: string | null;
  try {
    fingerprint = await computeTreeFingerprint(options.cwd);
    head = await readHead(options.cwd);
  } catch (error) {
    return {
      overall: 'red',
      steps: [],
      stamp: null,
      stampPath: null,
      ...(options.testsSkipped !== undefined ? { testsSkipped: options.testsSkipped } : {}),
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const runner = options.runner ?? defaultGateRunner;
  const results: GateStepResult[] = [];
  const logDir = join(gitDir, GATE_LOG_DIR);

  // Remove stale logs of steps that no longer exist; each executed step writes its own below.
  try {
    if (existsSync(logDir)) {
      for (const entry of readdirSync(logDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.log')) {
          unlinkSync(join(logDir, entry.name));
        }
      }
    }
  } catch {
    // Best-effort cleanup: a failed removal never blocks the gate.
  }

  const logFileNames = assignLogFileNames(steps);

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const startedAt = Date.now();
    let exitCode: number | null;
    let output: string;
    let timedOut = false;
    const timeoutMs = step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

    try {
      const result = await runner(step.command, {
        cwd: step.cwd ?? options.cwd,
        env: { ...(process.env as Record<string, string>), ...(step.env ?? {}) },
        timeoutMs,
      });
      exitCode = result.exitCode;
      output = result.output;
      timedOut = result.timedOut === true;
    } catch (error) {
      exitCode = null;
      output = error instanceof Error ? error.message : String(error);
    }

    const durationMs = Date.now() - startedAt;
    // A command that was stopped proves nothing, whatever it exits with.
    const ok = exitCode === 0 && !timedOut;

    // Full combined stdout+stderr per executed step (green and red), inside the
    // resolved git dir so worktrees write to their real git directory (#196).
    // A failed log write never aborts the gate: the step still runs and records
    // its result and stamp, without a log path, carrying logError instead.
    const logFile = join(logDir, logFileNames[index]!);
    let logError: string | undefined;
    try {
      mkdirSync(logDir, { recursive: true });
      writeFileSync(logFile, output, 'utf8');
    } catch (error) {
      logError = error instanceof Error ? error.message : String(error);
    }

    // Head lines take their share of the tail, so gate_run's 20-line view
    // never cuts them off (#163).
    const head = [
      ...(timedOut ? timeoutNotice(step, timeoutMs, output) : []),
      ...(step.hint ? [step.hint] : []),
    ];

    const stepResult: GateStepResult = {
      name: step.name,
      ok,
      durationMs,
      exitCode,
      command: [...step.command],
      ...(timedOut ? { timedOut } : {}),
      ...(logError === undefined ? { log: logFile, logLines: countLines(output) } : { logError }),
      ...(ok ? {} : { detail: [...head, tail(output, TAIL_LINES - head.length)].join('\n') }),
    };
    results.push(stepResult);

    if (!ok) break;
  }

  const failed = results.some((step) => !step.ok);
  const stoppedAt = results.find((step) => !step.ok)?.name;
  const notRun = [
    ...(options.notRun ?? []),
    ...(options.testsSkipped !== undefined ? [`no tests: ${options.testsSkipped}`] : []),
    ...steps.slice(results.length).map((step) => `${step.name}: not reached after ${stoppedAt}`),
  ];
  const uncovered = notRun.length > 0 ? { notRun } : {};
  const overall: 'green' | 'red' | 'incomplete' = failed
    ? 'red'
    : options.testsSkipped !== undefined
      ? 'incomplete'
      : 'green';
  // The stamp schema stays binary: incomplete also writes 'red', so gate_verify
  // reports fresh-red until a test runner is configured.
  const stamp: GateStamp = {
    version: 1,
    tool: GATE_TOOL_NAME,
    toolVersion: options.toolVersion ?? GATE_TOOL_VERSION,
    fingerprint,
    head,
    gatedAt: (options.now ?? (() => new Date()))().toISOString(),
    overall: overall === 'green' ? 'green' : 'red',
    steps: results.map(stampStep),
    ...uncovered,
  };

  const testsSkipped =
    options.testsSkipped !== undefined ? { testsSkipped: options.testsSkipped } : {};

  try {
    writeStamp(gitDir, stamp);
  } catch (error) {
    return {
      overall,
      steps: results,
      stamp: null,
      stampPath: null,
      ...testsSkipped,
      ...uncovered,
      error: `Could not write stamp: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return {
    overall,
    steps: results,
    stamp,
    stampPath: stampPath(gitDir),
    ...testsSkipped,
    ...uncovered,
  };
}
