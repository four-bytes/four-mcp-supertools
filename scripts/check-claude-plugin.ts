#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Local gate for the Claude Code plugin `four-supertools` (#190).
//
//   bun scripts/check-claude-plugin.ts             the gate
//   bun scripts/check-claude-plugin.ts --selftest negative tests of the gate
//
// Checks the plugin manifest, the .mcp.json launch line, the committed server
// bundle and its per-file SHA-256, that the bundle is fresh against a fresh
// `bun run build`, and that the bundled server serves exactly the four gate
// tools over a real stdio dialog (tools/list plus gate_verify on an empty git
// repository, which must report `missing`).
//
// `--selftest` copies this repo four times into a temp dir (excluding .git,
// node_modules and dist, with node_modules symlinked for the freshness build)
// and asserts that a tampered bundle, an absolute args[0], a `--groups auto`
// launch and an extra `--root` arg all fail with their marker. No network.

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const PLUGIN_DIR = join(ROOT, 'claude-plugin');
const PLUGIN_MANIFEST = join(PLUGIN_DIR, '.claude-plugin', 'plugin.json');
const MCP_CONFIG = join(PLUGIN_DIR, '.mcp.json');
const SERVER_DIR = join(PLUGIN_DIR, 'server');
const BUNDLE = join(SERVER_DIR, 'BUNDLE.json');

const EXPECTED_NAME = 'four-supertools';
const EXPECTED_SERVER_NAME = 'four-mcp-supertools';
const EXPECTED_TOOLS = ['gate_run', 'gate_verify', 'lint_file', 'run_tests'];
const STDIO_TIMEOUT_MS = 15_000;
const GATE_TIMEOUT_MS = 120_000;
const SHA256 = /^[0-9a-f]{64}$/;
const SEMVERISH = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

const failures: string[] = [];

function ok(label: string): void {
  console.log(`ok   ${label}`);
}

function fail(label: string, detail: string): void {
  failures.push(`${label}: ${detail}`);
}

function expect(label: string, condition: boolean, detail: string): void {
  if (condition) ok(label);
  else fail(label, detail);
}

function excerpt(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    !isAbsolute(name)
  );
}

// ---- --selftest: the gate must fail on broken copies -------------------

type GateRun = { exitCode: number; output: string; errors: string };

function runGateIn(root: string): GateRun {
  const proc = Bun.spawnSync(['bun', join(root, 'scripts', 'check-claude-plugin.ts')], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: GATE_TIMEOUT_MS,
  });
  return {
    exitCode: proc.exitCode ?? -1,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    // Only the failures: a passing check prints its label, which holds the marker too.
    errors: proc.stderr.toString(),
  };
}

/** A disposable copy of this repo without .git, node_modules or dist. */
function copyFixture(tmp: string, name: string): string {
  const target = join(tmp, name);
  cpSync(ROOT, target, {
    recursive: true,
    filter: (source) => {
      const entry = basename(source);
      return entry !== '.git' && entry !== 'node_modules' && entry !== 'dist';
    },
  });
  const modules = join(ROOT, 'node_modules');
  if (existsSync(modules)) {
    symlinkSync(modules, join(target, 'node_modules'), 'dir');
  }
  return target;
}

async function selftest(): Promise<number> {
  const tmp = mkdtempSync(join(tmpdir(), 'four-supertools-selftest-'));
  const results: { name: string; good: boolean; detail: string }[] = [];

  const record = (name: string, run: GateRun, marker: string, what: string): void => {
    const hit = run.errors.includes(marker);
    const good = run.exitCode !== 0 && hit;
    const detail =
      run.exitCode === 0
        ? `the gate passed (exit 0) — it does not catch ${what}`
        : hit
          ? `failed as expected (${what})`
          : `failed, but not on ${what}: ${excerpt(run.output)}`;
    results.push({ name, good, detail });
  };

  try {
    // a. tampered bundle — one flipped byte in claude-plugin/server/mcp.js.
    {
      const root = copyFixture(tmp, 'tampered-bundle');
      const file = join(root, 'claude-plugin', 'server', 'mcp.js');
      const bytes = readFileSync(file);
      const at = Math.floor(bytes.length / 2);
      bytes[at] = bytes[at]! ^ 0x01;
      writeFileSync(file, bytes);
      record('tampered bundle', runGateIn(root), 'bundle hash mismatch', 'a one-byte change');
    }

    // b. bad launch — args[0] is an absolute path instead of ${CLAUDE_PLUGIN_ROOT}.
    {
      const root = copyFixture(tmp, 'absolute-launch');
      const file = join(root, 'claude-plugin', '.mcp.json');
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { args: string[] }>;
      parsed[EXPECTED_NAME]!.args[0] = join(root, 'claude-plugin', 'server', 'mcp.js');
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      record('absolute launch path', runGateIn(root), 'args[0] is', 'an absolute args[0]');
    }

    // c. groups override — `.mcp.json` carries `--groups auto`, which would widen
    //    the tool surface beyond the gate module.
    {
      const root = copyFixture(tmp, 'groups-override');
      const file = join(root, 'claude-plugin', '.mcp.json');
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { args: string[] }>;
      parsed[EXPECTED_NAME]!.args.push('--groups', 'auto');
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      record('groups override', runGateIn(root), '--groups', 'a --groups launch');
    }

    // d. extra --root — `.mcp.json` appends a duplicate --root pair; the args
    //    vector must be exactly the expected launch line.
    {
      const root = copyFixture(tmp, 'extra-root');
      const file = join(root, 'claude-plugin', '.mcp.json');
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { args: string[] }>;
      parsed[EXPECTED_NAME]!.args.push('--root', '${CLAUDE_PROJECT_DIR}');
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      record('extra --root', runGateIn(root), 'args are exactly', 'extra --root args');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  let bad = 0;
  for (const result of results) {
    if (result.good) {
      console.log(`ok   selftest ${result.name}: ${result.detail}`);
    } else {
      bad += 1;
      console.error(`FAIL selftest ${result.name}: ${result.detail}`);
    }
  }

  if (bad > 0) {
    console.error(`\nselftest: ${bad} of ${results.length} scenario(s) did not fail as expected`);
    return 1;
  }
  console.log(`OK   ${results.length}/${results.length} selftest negative scenarios fail as expected`);
  return 0;
}

if (process.argv.includes('--selftest')) {
  process.exit(await selftest());
}

// ---- package.json ------------------------------------------------------

let pkg: Record<string, unknown> | undefined;
try {
  const parsed: unknown = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (!isPlainObject(parsed)) {
    fail('package.json', 'top level is not an object');
  } else {
    pkg = parsed;
    ok('package.json parses');
  }
} catch (error) {
  fail('package.json', `does not parse: ${(error as Error).message}`);
}
const pkgName = typeof pkg?.name === 'string' ? pkg.name : '';
const pkgVersion = typeof pkg?.version === 'string' ? pkg.version : '';

// ---- plugin manifest ---------------------------------------------------

type PluginManifest = {
  name?: unknown;
  version?: unknown;
  license?: unknown;
  author?: { name?: unknown } | unknown;
};

let manifest: PluginManifest | undefined;
if (!existsSync(PLUGIN_MANIFEST)) {
  fail('claude-plugin/.claude-plugin/plugin.json', `${PLUGIN_MANIFEST} is missing`);
} else {
  try {
    const parsed: unknown = JSON.parse(readFileSync(PLUGIN_MANIFEST, 'utf8'));
    if (!isPlainObject(parsed)) {
      fail('claude-plugin/.claude-plugin/plugin.json', 'top level is not an object');
    } else {
      manifest = parsed as PluginManifest;
      ok('claude-plugin/.claude-plugin/plugin.json parses');
    }
  } catch (error) {
    fail(
      'claude-plugin/.claude-plugin/plugin.json',
      `does not parse: ${(error as Error).message}`,
    );
  }
}

expect(
  `plugin name is ${EXPECTED_NAME}`,
  manifest?.name === EXPECTED_NAME,
  `name is ${JSON.stringify(manifest?.name)}`,
);

const manifestVersion = manifest?.version;
expect(
  'plugin version is a non-empty semver-ish string',
  typeof manifestVersion === 'string' && SEMVERISH.test(manifestVersion),
  `version is ${JSON.stringify(manifestVersion)}`,
);
expect(
  'plugin version equals package.json version',
  typeof manifestVersion === 'string' && manifestVersion === pkgVersion && pkgVersion.length > 0,
  `plugin.json ${JSON.stringify(manifestVersion)}, package.json ${JSON.stringify(pkgVersion)}`,
);
expect(
  'plugin license is Apache-2.0',
  manifest?.license === 'Apache-2.0',
  `license is ${JSON.stringify(manifest?.license)}`,
);
const author = isPlainObject(manifest?.author) ? manifest.author : {};
expect(
  'plugin author.name is Four Bytes',
  author.name === 'Four Bytes',
  `author.name is ${JSON.stringify(author.name)}`,
);

// ---- .mcp.json ---------------------------------------------------------

type Launch = { command?: unknown; args?: unknown; timeout?: unknown };
let mcp: Record<string, Launch> | undefined;

if (!existsSync(MCP_CONFIG)) {
  fail('claude-plugin/.mcp.json', `${MCP_CONFIG} is missing`);
} else {
  try {
    const parsed: unknown = JSON.parse(readFileSync(MCP_CONFIG, 'utf8'));
    if (!isPlainObject(parsed)) {
      fail('claude-plugin/.mcp.json', 'top level is not an object');
    } else {
      mcp = parsed as Record<string, Launch>;
      ok('claude-plugin/.mcp.json parses');
    }
  } catch (error) {
    fail('claude-plugin/.mcp.json', `does not parse: ${(error as Error).message}`);
  }
}

const serverKeys = mcp ? Object.keys(mcp) : [];
expect(
  `exactly one server named ${EXPECTED_NAME}`,
  serverKeys.length === 1 && serverKeys[0] === EXPECTED_NAME,
  `server keys are ${JSON.stringify(serverKeys)}`,
);

const launch = mcp?.[EXPECTED_NAME];
expect(
  'command is bun',
  launch?.command === 'bun',
  `command is ${JSON.stringify(launch?.command)}`,
);

const args = Array.isArray(launch?.args) ? (launch.args as unknown[]) : [];
const stringArgs = args.map((value) => String(value));

expect(
  'args[0] is ${CLAUDE_PLUGIN_ROOT}/server/mcp.js',
  stringArgs[0] === '${CLAUDE_PLUGIN_ROOT}/server/mcp.js',
  `args[0] is ${JSON.stringify(stringArgs[0])}`,
);

const expectedArgs = [
  '${CLAUDE_PLUGIN_ROOT}/server/mcp.js',
  '--root',
  '${CLAUDE_PROJECT_DIR}',
];
const exactArgs =
  args.length === expectedArgs.length &&
  expectedArgs.every((expected, index) => args[index] === expected);
expect(
  'args are exactly the launch vector',
  exactArgs,
  `args must be exactly ${JSON.stringify(expectedArgs)}, got ${JSON.stringify(args)}`,
);

const absolute = stringArgs.filter((value) => value.startsWith('/') || isAbsolute(value));
expect(
  'no absolute path in args',
  absolute.length === 0,
  `absolute entries: ${JSON.stringify(absolute)}`,
);

const groups = stringArgs.filter(
  (value) => value === '--groups' || value.startsWith('--groups='),
);
expect(
  'args do not carry --groups',
  groups.length === 0,
  `args must not carry --groups (found ${JSON.stringify(groups)} in ${JSON.stringify(stringArgs)})`,
);

expect(
  'launch does not set timeout',
  launch !== undefined && !('timeout' in launch),
  `timeout is ${JSON.stringify(launch?.timeout)}`,
);

expect(
  'launch does not set env',
  launch !== undefined && !('env' in launch),
  'the .mcp.json server entry must not carry env',
);

// ---- tool list of the bundled server -----------------------------------

const TOOL_VECTOR = join(ROOT, 'tests', 'fixtures', 'claude-plugin-tools.txt');
const listed = Bun.spawnSync(['bun', join(SERVER_DIR, 'mcp.js'), '--root', ROOT, '--list-tools'], {
  stdout: 'pipe',
  stderr: 'pipe',
  timeout: STDIO_TIMEOUT_MS,
});
const toolLines = (text: string): string =>
  JSON.stringify(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .sort(),
  );
const listedTools = toolLines(listed.stdout.toString());
const expectedTools = toolLines(readFileSync(TOOL_VECTOR, 'utf8'));
expect(
  '--list-tools names the tools in tests/fixtures/claude-plugin-tools.txt',
  listed.exitCode === 0 && listedTools === expectedTools,
  `exit ${listed.exitCode}, got ${listedTools}, expected ${expectedTools}`,
);

// ---- committed bundle --------------------------------------------------

let bundle: Record<string, unknown> | undefined;
if (!existsSync(BUNDLE)) {
  fail('claude-plugin/server/BUNDLE.json', `${BUNDLE} is missing`);
} else {
  try {
    const parsed: unknown = JSON.parse(readFileSync(BUNDLE, 'utf8'));
    if (!isPlainObject(parsed)) {
      fail('claude-plugin/server/BUNDLE.json', 'top level is not an object');
    } else {
      bundle = parsed;
      ok('claude-plugin/server/BUNDLE.json parses');
    }
  } catch (error) {
    fail('claude-plugin/server/BUNDLE.json', `does not parse: ${(error as Error).message}`);
  }
}

const scalarFields = ['package', 'version', 'commit', 'builtAt'] as const;
const invalidScalars = scalarFields.filter((key) => {
  const value = bundle?.[key];
  return typeof value !== 'string' || value.length === 0;
});
expect(
  'BUNDLE has package, version, commit, builtAt',
  invalidScalars.length === 0,
  `invalid: ${invalidScalars.map((key) => `${key}=${JSON.stringify(bundle?.[key] ?? null)}`).join(', ')}`,
);
expect(
  'BUNDLE package matches package.json',
  typeof bundle?.package === 'string' && bundle.package === pkgName && pkgName.length > 0,
  `BUNDLE ${JSON.stringify(bundle?.package)}, package.json ${JSON.stringify(pkgName)}`,
);
expect(
  'BUNDLE version matches package.json',
  typeof bundle?.version === 'string' && bundle.version === pkgVersion && pkgVersion.length > 0,
  `BUNDLE ${JSON.stringify(bundle?.version)}, package.json ${JSON.stringify(pkgVersion)}`,
);

const files = isPlainObject(bundle?.files) ? (bundle.files as Record<string, unknown>) : undefined;
const fileNames = files ? Object.keys(files) : [];
expect(
  'BUNDLE files is a non-empty object',
  files !== undefined && fileNames.length > 0,
  `files is ${JSON.stringify(bundle?.files ?? null)}`,
);

const unsafeNames = fileNames.filter((name) => !isSafeName(name));
expect(
  'every BUNDLE file name is a safe relative filename',
  unsafeNames.length === 0,
  `unsafe: ${JSON.stringify(unsafeNames)}`,
);

const invalidShas = fileNames.filter((name) => {
  if (!isSafeName(name) || files === undefined) return false;
  const entry = files[name];
  return !(
    isPlainObject(entry) &&
    typeof entry.sha256 === 'string' &&
    SHA256.test(entry.sha256)
  );
});
expect(
  'every BUNDLE entry has a 64-hex sha256',
  invalidShas.length === 0,
  `invalid: ${JSON.stringify(invalidShas)}`,
);

expect(
  'BUNDLE lists mcp.js',
  fileNames.includes('mcp.js'),
  `files are ${JSON.stringify(fileNames)}`,
);

for (const name of fileNames) {
  if (!isSafeName(name) || files === undefined) continue;
  const entry = files[name];
  const recorded = isPlainObject(entry) && typeof entry.sha256 === 'string' ? entry.sha256 : null;
  if (recorded === null || !SHA256.test(recorded)) continue;
  const path = join(SERVER_DIR, name);
  if (!existsSync(path)) {
    fail(`bundle file ${name} exists`, `${path} is missing`);
    continue;
  }
  const actual = sha256Of(path);
  expect(
    `bundle hash matches: ${name}`,
    actual === recorded,
    `bundle hash mismatch: ${name} file ${actual}, BUNDLE.json ${recorded} — run bun scripts/sync-claude-plugin.ts`,
  );
}

if (existsSync(SERVER_DIR)) {
  const entries = readdirSync(SERVER_DIR, { withFileTypes: true });
  const unlisted = entries
    .filter((entry) => {
      if (entry.name === 'BUNDLE.json') return false;
      return !(entry.isFile() && files !== undefined && Object.hasOwn(files, entry.name));
    })
    .map((entry) => entry.name);
  expect(
    'no unlisted file in claude-plugin/server',
    unlisted.length === 0,
    `unlisted: ${JSON.stringify(unlisted)}`,
  );
} else {
  fail('claude-plugin/server exists', `${SERVER_DIR} is missing`);
}

// ---- freshness against a fresh build -----------------------------------

if (existsSync(join(ROOT, 'package.json'))) {
  const build = Bun.spawnSync(['bun', 'run', 'build'], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (build.exitCode !== 0) {
    const output = `${build.stdout.toString()}${build.stderr.toString()}`;
    fail(
      'fresh build',
      `bun run build failed (exit ${build.exitCode ?? 'signal'}): ${excerpt(output)}`,
    );
  } else {
    ok('fresh build');
    if (files !== undefined) {
      for (const name of fileNames) {
        if (!isSafeName(name)) continue;
        const entry = files[name];
        const recorded =
          isPlainObject(entry) && typeof entry.sha256 === 'string' ? entry.sha256 : null;
        if (recorded === null || !SHA256.test(recorded)) continue;
        const builtPath = join(ROOT, 'dist', name);
        if (!existsSync(builtPath)) {
          fail(
            `fresh bundle: ${name}`,
            `stale bundle: ${name} is not produced by the build — run bun scripts/sync-claude-plugin.ts`,
          );
          continue;
        }
        const builtSha = sha256Of(builtPath);
        expect(
          `fresh bundle: ${name}`,
          builtSha === recorded,
          `stale bundle: ${name} dist ${builtSha}, BUNDLE.json ${recorded} — run bun scripts/sync-claude-plugin.ts`,
        );
      }
    }
  }
}

// ---- live stdio dialogs -----------------------------------------------

type Reply = {
  id?: number;
  result?: {
    serverInfo?: { name?: unknown };
    tools?: Array<{ name?: unknown }>;
    content?: Array<{ type?: unknown; text?: unknown }>;
    isError?: unknown;
  };
  error?: { message?: string };
};

function launchArgv(pluginRoot: string, projectDir: string): string[] | null {
  if (mcp === undefined) return null;
  const entry = mcp[EXPECTED_NAME];
  if (entry === undefined || typeof entry.command !== 'string' || !Array.isArray(entry.args)) {
    return null;
  }
  const substitute = (value: string): string =>
    value
      .replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot)
      .replaceAll('${CLAUDE_PROJECT_DIR}', projectDir);
  return [
    substitute(entry.command),
    ...(entry.args as unknown[]).map((value) => substitute(String(value))),
  ];
}

type DialogPhase = { messages: unknown[]; waitForIds: number[] };

async function dialog(
  argv: string[],
  cwd: string,
  phases: DialogPhase[],
): Promise<Map<number, Reply>> {
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const replies = new Map<number, Reply>();
  let stderr = '';

  const pumpErr = (async () => {
    for await (const chunk of proc.stderr) stderr += new TextDecoder().decode(chunk);
  })();

  const pumpOut = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== '') {
          try {
            const message = JSON.parse(line) as Reply;
            if (typeof message.id === 'number') replies.set(message.id, message);
          } catch {
            // non-JSON stdout is a protocol violation; missing replies fail loudly.
          }
        }
        newline = buffer.indexOf('\n');
      }
    }
  })();

  let writeError: Error | undefined;
  let missingIds: number[] = [];
  try {
    for (const phase of phases) {
      for (const message of phase.messages) {
        proc.stdin.write(`${JSON.stringify(message)}\n`);
        proc.stdin.flush();
      }
      const deadline = Date.now() + STDIO_TIMEOUT_MS;
      while (Date.now() < deadline && !phase.waitForIds.every((id) => replies.has(id))) {
        await Bun.sleep(50);
      }
      missingIds = phase.waitForIds.filter((id) => !replies.has(id));
      if (missingIds.length > 0) break;
    }
  } catch (error) {
    writeError = error as Error;
  } finally {
    try {
      proc.stdin.end();
    } catch {
      // stdin is already gone.
    }
    try {
      proc.kill();
    } catch {
      // already exited.
    }
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(1500).then(() => false),
    ]);
    if (!exited) {
      try {
        proc.kill(9);
      } catch {
        // already exited.
      }
      await Promise.race([proc.exited, Bun.sleep(500)]);
    }
    await Promise.race([Promise.allSettled([pumpOut, pumpErr]), Bun.sleep(1000)]);
  }

  if (missingIds.length > 0) {
    throw new Error(
      `no reply for id(s) ${missingIds.join(', ')} within ${STDIO_TIMEOUT_MS} ms` +
        `${stderr.trim() ? `; stderr: ${stderr.trim()}` : ''}` +
        `${writeError ? `; writing failed: ${writeError.message}` : ''}`,
    );
  }
  if (writeError !== undefined) throw writeError;
  return replies;
}

function initializeMessage(): unknown {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'four-supertools-check', version: '0.0.0' },
    },
  };
}

// Live 1: real launch argv from .mcp.json, initialize + tools/list.
if (mcp !== undefined) {
  const argv = launchArgv(PLUGIN_DIR, ROOT);
  if (argv === null) {
    fail('stdio tools/list dialog', '.mcp.json has no usable four-supertools launch command/args');
  } else {
    try {
      const replies = await dialog(argv, ROOT, [
        { messages: [initializeMessage()], waitForIds: [1] },
        {
          messages: [
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          ],
          waitForIds: [2],
        },
      ]);
      const init = replies.get(1)!;
      const list = replies.get(2)!;
      if (init.error !== undefined) {
        fail('stdio initialize', `initialize failed: ${init.error.message ?? JSON.stringify(init.error)}`);
      } else {
        expect(
          `serverInfo.name is ${EXPECTED_SERVER_NAME}`,
          init.result?.serverInfo?.name === EXPECTED_SERVER_NAME,
          `serverInfo.name is ${JSON.stringify(init.result?.serverInfo?.name)}`,
        );
      }
      if (list.error !== undefined) {
        fail('stdio tools/list', `tools/list failed: ${list.error.message ?? JSON.stringify(list.error)}`);
      } else {
        const names = (list.result?.tools ?? []).map((tool) => String(tool.name));
        expect(
          `tools/list returns exactly ${JSON.stringify(EXPECTED_TOOLS)}`,
          names.length === EXPECTED_TOOLS.length &&
            names.every((name, index) => name === EXPECTED_TOOLS[index]),
          `got ${JSON.stringify(names)}`,
        );
      }
    } catch (error) {
      fail('stdio tools/list dialog', (error as Error).message);
    }
  }
}

// Live 2: tools/call gate_verify on a fresh git repo reports `missing`.
if (mcp !== undefined) {
  const tempRepo = mkdtempSync(join(tmpdir(), 'four-supertools-check-'));
  try {
    const gitInit = Bun.spawnSync(['git', 'init', '-q'], {
      cwd: tempRepo,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (gitInit.exitCode !== 0) {
      fail(
        'live gate_verify temp repo',
        `git init failed (exit ${gitInit.exitCode ?? 'signal'}): ${excerpt(`${gitInit.stdout.toString()}${gitInit.stderr.toString()}`)}`,
      );
    } else {
      const argv = launchArgv(PLUGIN_DIR, tempRepo);
      if (argv === null) {
        fail('live gate_verify dialog', '.mcp.json has no usable launch command/args');
      } else {
        try {
          const replies = await dialog(argv, tempRepo, [
            { messages: [initializeMessage()], waitForIds: [1] },
            {
              messages: [
                { jsonrpc: '2.0', method: 'notifications/initialized' },
                {
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/call',
                  params: { name: 'gate_verify', arguments: {} },
                },
              ],
              waitForIds: [2],
            },
          ]);
          const init = replies.get(1)!;
          const call = replies.get(2)!;
          if (init.error !== undefined) {
            fail('live gate_verify initialize', `initialize failed: ${init.error.message ?? JSON.stringify(init.error)}`);
          }
          if (call.error !== undefined) {
            fail('live gate_verify', `tools/call failed: ${call.error.message ?? JSON.stringify(call.error)}`);
          } else {
            const result = call.result;
            const content = Array.isArray(result?.content) ? result.content : [];
            const text = content
              .filter(
                (entry): entry is { type: 'text'; text: string } =>
                  isPlainObject(entry) && entry.type === 'text' && typeof entry.text === 'string',
              )
              .map((entry) => entry.text)
              .join('');
            expect(
              'gate_verify returns a non-error result',
              result?.isError !== true,
              `isError: true; text: ${JSON.stringify(text)}`,
            );
            expect(
              'gate_verify reports missing in a fresh repo',
              text.startsWith('missing'),
              `text is ${JSON.stringify(text)}`,
            );
          }
        } catch (error) {
          fail('live gate_verify dialog', (error as Error).message);
        }
      }
    }
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`);
  failures.forEach((failure, index) => console.error(`  ${index + 1}. ${failure}`));
  process.exit(1);
}

const window =
  bundle === undefined
    ? ''
    : ` (bundle ${String(bundle.package)} ${String(bundle.version)}${typeof bundle.commit === 'string' ? ` @ ${bundle.commit}` : ''})`;
console.log(`OK   four-supertools claude-plugin${window}`);
