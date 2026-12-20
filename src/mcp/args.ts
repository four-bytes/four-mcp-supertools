// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * CLI arguments for the four-opencode-supertools MCP server (#186).
 *
 * No argument-parser dependency: every flag must fail loudly instead of being
 * silently ignored. Unknown flags and positional arguments are usage errors
 * (exit 2).
 */

import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ModuleId } from '../lib/modules/detect';
import { isKnownModuleId, KNOWN_MODULE_IDS } from '../lib/modules/registry';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export type McpGroups = { kind: 'auto' } | { kind: 'list'; ids: ModuleId[] };

export interface McpArgs {
  /** Absolute project root the server owns. `undefined` only for `--help`/`--list-tools`. */
  readonly root: string | undefined;
  /** Requested tool groups; defaults to `gate`. */
  readonly groups: McpGroups;
  readonly listTools: boolean;
  readonly help: boolean;
}

function readFlag(
  argv: string[],
  index: number,
  flag: string
): { value: string; nextIndex: number } {
  const arg = argv[index]!;
  if (arg === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new UsageError(`${flag} needs a value.`);
    }
    return { value: next, nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (value === '') throw new UsageError(`${flag} needs a value.`);
  return { value, nextIndex: index };
}

export function parseGroups(value: string): McpGroups {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new UsageError('--groups needs at least one module id.');
  }
  if (trimmed === 'auto') return { kind: 'auto' };

  const ids: ModuleId[] = [];
  for (const raw of trimmed.split(',')) {
    const token = raw.trim();
    if (token === '') {
      throw new UsageError('--groups contains an empty module id.');
    }
    if (token === 'auto') {
      throw new UsageError('--groups "auto" must be used alone.');
    }
    if (!isKnownModuleId(token)) {
      throw new UsageError(
        `Unknown module group "${token}". Known module ids: ${KNOWN_MODULE_IDS.join(', ')}.`
      );
    }
    if (!ids.includes(token)) ids.push(token);
  }
  return { kind: 'list', ids };
}

export function parseArgs(argv: string[]): McpArgs {
  let root: string | undefined;
  let groups: McpGroups = { kind: 'list', ids: ['gate'] };
  let listTools = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--list-tools') {
      listTools = true;
      continue;
    }
    if (arg === '--root' || arg.startsWith('--root=')) {
      const read = readFlag(argv, index, '--root');
      root = read.value;
      index = read.nextIndex;
      continue;
    }
    if (arg === '--groups' || arg.startsWith('--groups=')) {
      const read = readFlag(argv, index, '--groups');
      groups = parseGroups(read.value);
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new UsageError(`Unknown flag: ${arg}`);
    }
    throw new UsageError(`Unexpected argument: ${arg} (the server takes flags only).`);
  }

  return { root, groups, listTools, help };
}

/**
 * The two filesystem probes `assertRoot` needs, injectable so the
 * permission-denied path is testable without `chmod`.
 */
export interface RootFs {
  statSync(path: string): { isDirectory(): boolean };
  accessSync(path: string, mode: number): void;
}

const realRootFs: RootFs = { statSync, accessSync };

function fileSystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * `--root` is mandatory in server mode: every tool reads `ctx.directory`, and
 * starting without a root silently answers from the client's cwd. Refuse to
 * start instead, and require the root to be an existing, readable and
 * searchable directory before the transport opens.
 */
export function assertRoot(
  value: string | undefined,
  cwd = process.cwd(),
  fs: RootFs = realRootFs
): string {
  if (value === undefined || value.trim() === '') {
    throw new UsageError(
      '--root is required: the server must own the project directory it reports on.\n' +
        'Pass it explicitly, e.g. --root /path/to/project.'
    );
  }

  const absolute = resolve(cwd, value);
  try {
    if (!fs.statSync(absolute).isDirectory()) {
      throw new UsageError(`--root ${absolute} is not a directory.`);
    }
    // R_OK + X_OK: tools read files beneath the root and traverse into it.
    fs.accessSync(absolute, constants.R_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = fileSystemErrorCode(error);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new UsageError(`--root ${absolute} cannot be accessed: permission denied.`);
    }
    if (code === 'ENOENT') {
      throw new UsageError(`--root ${absolute} does not exist.`);
    }
    const suffix = code === undefined ? '' : ` (${code})`;
    throw new UsageError(`--root ${absolute} cannot be inspected as a directory${suffix}.`);
  }
  return absolute;
}

export const USAGE = `four-mcp-supertools MCP server — stdio (JSON-RPC)

Usage:
  four-mcp-supertools-mcp --root <dir> [--groups <list>]
  four-mcp-supertools-mcp --root <dir> --list-tools [--groups <list>]
  four-mcp-supertools-mcp --list-tools [--groups <list>]
  four-mcp-supertools-mcp --help

Flags:
  --root <dir>     Project root the server owns. Mandatory in server mode;
                   exit 2 when missing, inaccessible or not a directory.
  --groups <list>  Tool groups to expose (default: gate). Accepts "auto" (the
                   same module detection as opencode auto mode) alone, or a
                   comma-separated list of module ids (${KNOWN_MODULE_IDS.join(', ')}).
                   Unknown group ids are usage errors (exit 2).
  --list-tools     Print one tool name per line, then exit 0.
  -h, --help       Print this help, then exit 0.

Exit codes: 0 ok, 2 usage error.
stdout carries JSON-RPC only in server mode. All diagnostics go to stderr.
`;
