#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * four-mcp-supertools CLI (#186). Commands: `gate run`, `gate verify`,
 * `lint` and `test`. Exit codes: 0 pass, 1 failure, 2 usage error.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ToolContext, ToolResult } from '@opencode-ai/plugin';
import { verifyStamp } from './lib/gate';
import { detectFramework, runTestsTool } from './tools/run-tests';
import type { TestFramework } from './tools/run-tests';
import { gateRunTool } from './tools/gate-run';
import { formatGateVerifyResult } from './tools/gate-verify';
import { lintFileTool } from './tools/lint-file';

const PREFIX = 'four-mcp-supertools';

export interface CliIO {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIO: CliIO = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

export interface MainOptions {
  /** Working directory the command runs in; defaults to `process.cwd()`. */
  readonly cwd?: string;
}

export const USAGE = `${PREFIX} CLI

Usage:
  ${PREFIX} gate run [--json]
  ${PREFIX} gate verify [--json]
  ${PREFIX} lint <file> [--json]
  ${PREFIX} test [path] [--json]
  ${PREFIX} --help

Commands:
  gate run       Run the project's full local quality gate and write the stamp.
  gate verify    Verify .git/four-gate.json without running the gate.
  lint <file>    Run the auto-detected linter on one file.
  test [path]    Run tests for a file, or the whole project when omitted or a directory.

Options:
  --json         Print one single-line JSON result to stdout.
  -h, --help     Print this help, then exit 0.

Exit codes: 0 pass, 1 failure, 2 usage error.
`;

class UsageError extends Error {
  override readonly name = 'UsageError';
}

interface GlobalArgs {
  json: boolean;
  help: boolean;
  rest: string[];
}

type ParsedCommand =
  | { name: 'gate run' }
  | { name: 'gate verify' }
  | { name: 'lint'; file: string }
  | { name: 'test'; path?: string };

type CommandName = 'gate run' | 'gate verify' | 'lint' | 'test';

interface CommandOutcome {
  command: CommandName;
  exitCode: 0 | 1;
  output: string;
  extra: Record<string, unknown>;
}

function parseGlobal(argv: string[]): GlobalArgs {
  let json = false;
  let help = false;
  const rest: string[] = [];

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    rest.push(arg);
  }

  return { json, help, rest };
}

function parseCommand(rest: string[]): ParsedCommand {
  if (rest.length === 0) {
    throw new UsageError('No command given.');
  }

  const [command, ...args] = rest;
  switch (command) {
    case 'gate': {
      if (args.length === 0) {
        throw new UsageError('gate needs a subcommand: run or verify.');
      }
      const sub = args[0];
      if (sub !== 'run' && sub !== 'verify') {
        if (sub.startsWith('-')) throw new UsageError(`Unknown flag: ${sub}`);
        throw new UsageError(`Unknown gate subcommand: ${sub} (expected run or verify).`);
      }
      if (args.length > 1) {
        const extra = args[1];
        if (extra.startsWith('-')) throw new UsageError(`Unknown flag: ${extra}`);
        throw new UsageError(`Unexpected argument for gate ${sub}: ${extra}`);
      }
      return { name: sub === 'run' ? 'gate run' : 'gate verify' };
    }
    case 'lint': {
      if (args.length === 0) {
        throw new UsageError('lint needs a file argument.');
      }
      if (args[0].startsWith('-')) {
        throw new UsageError(`Unknown flag: ${args[0]}`);
      }
      if (args.length > 1) {
        const extra = args[1];
        if (extra.startsWith('-')) throw new UsageError(`Unknown flag: ${extra}`);
        throw new UsageError(`Unexpected argument for lint: ${extra}`);
      }
      return { name: 'lint', file: args[0] };
    }
    case 'test': {
      if (args.length > 1) {
        const extra = args[1];
        if (extra.startsWith('-')) throw new UsageError(`Unknown flag: ${extra}`);
        throw new UsageError(`Unexpected argument for test: ${extra}`);
      }
      if (args.length === 1 && args[0].startsWith('-')) {
        throw new UsageError(`Unknown flag: ${args[0]}`);
      }
      return args.length === 1 ? { name: 'test', path: args[0] } : { name: 'test' };
    }
    default: {
      if (command.startsWith('-')) {
        throw new UsageError(`Unknown flag: ${command}`);
      }
      throw new UsageError(`Unknown command: ${command}`);
    }
  }
}

function toolText(result: ToolResult): string {
  return typeof result === 'string' ? result : result.output;
}

function makeCliContext(cwd: string): ToolContext {
  const signal = new AbortController().signal;
  return {
    sessionID: 'cli',
    messageID: 'cli',
    agent: 'cli',
    directory: cwd,
    worktree: cwd,
    get abort() {
      return signal;
    },
    metadata: () => {},
    ask: async () => {},
  };
}

function wholeTestCommand(framework: TestFramework): string[] {
  switch (framework) {
    case 'phpunit':
      return ['php', 'vendor/bin/phpunit'];
    case 'go':
      return ['go', 'test', './...'];
    case 'cargo':
      return ['cargo', 'test'];
    case 'deno':
      return ['deno', 'test'];
    case 'jest':
      return ['bun', 'x', 'jest'];
    case 'vitest':
      return ['bun', 'x', 'vitest', 'run'];
    case 'bun':
    case 'auto':
    default:
      return ['bun', 'test'];
  }
}

async function runWholeProjectTests(cwd: string): Promise<CommandOutcome> {
  const framework = detectFramework(cwd);
  const command = wholeTestCommand(framework);
  const proc = Bun.spawn(command, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  const output = `${stdout}${stderr}`;
  return { command: 'test', exitCode: exitCode === 0 ? 0 : 1, output, extra: {} };
}

async function executeCommand(command: ParsedCommand, cwd: string): Promise<CommandOutcome> {
  const ctx = makeCliContext(cwd);

  switch (command.name) {
    case 'gate run': {
      const output = toolText(await gateRunTool.execute({}, ctx));
      const ok = output.includes('overall: green') && !output.includes('Error:');
      const overallMatch = output.match(/overall: (green|red|incomplete)/);
      const overall = overallMatch ? overallMatch[1] : 'red';
      return { command: 'gate run', exitCode: ok ? 0 : 1, output, extra: { overall } };
    }
    case 'gate verify': {
      const { state, stamp } = await verifyStamp(cwd);
      const output = formatGateVerifyResult(state, stamp);
      return {
        command: 'gate verify',
        exitCode: state === 'fresh-green' ? 0 : 1,
        output,
        extra: { state, stamp },
      };
    }
    case 'lint': {
      const file = resolve(cwd, command.file);
      const output = toolText(await lintFileTool.execute({ file_path: file, directory: cwd }, ctx));
      const ok =
        output.startsWith('✅') || (output.includes('Errors: 0') && !output.includes('Error:'));
      return { command: 'lint', exitCode: ok ? 0 : 1, output, extra: { file } };
    }
    case 'test': {
      if (command.path === undefined) {
        return runWholeProjectTests(cwd);
      }

      const target = resolve(cwd, command.path);
      let isDirectory = false;
      try {
        isDirectory = statSync(target).isDirectory();
      } catch {
        // target does not exist or cannot be stat'ed
      }

      if (isDirectory) {
        const outcome = await runWholeProjectTests(cwd);
        return { ...outcome, extra: { ...outcome.extra, path: target } };
      }

      const output = toolText(
        await runTestsTool.execute({ test_file: target, directory: cwd }, ctx)
      );
      const ok = output.startsWith('✅');
      return { command: 'test', exitCode: ok ? 0 : 1, output, extra: { path: target } };
    }
  }
}

function emit(io: CliIO, json: boolean, outcome: CommandOutcome): void {
  if (json) {
    const payload = {
      command: outcome.command,
      ok: outcome.exitCode === 0,
      exitCode: outcome.exitCode,
      output: outcome.output,
      ...outcome.extra,
    };
    io.stdout(`${JSON.stringify(payload)}\n`);
    return;
  }

  if (outcome.output.length === 0) return;
  io.stdout(outcome.output.endsWith('\n') ? outcome.output : `${outcome.output}\n`);
}

export async function main(
  argv: string[],
  io: CliIO = defaultIO,
  options: MainOptions = {}
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();

  try {
    const parsed = parseGlobal(argv);
    if (parsed.help) {
      io.stdout(USAGE);
      return 0;
    }
    const command = parseCommand(parsed.rest);
    const outcome = await executeCommand(command, cwd);
    emit(io, parsed.json, outcome);
    return outcome.exitCode;
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${PREFIX}: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`${PREFIX}: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
