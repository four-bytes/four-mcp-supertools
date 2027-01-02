#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * four-mcp-supertools MCP entry point (#186) — stdio, JSON-RPC.
 *
 * stdout is the protocol channel and carries JSON-RPC only. Every diagnostic,
 * including the startup line, goes to stderr. `--help` and `--list-tools` are
 * terminal modes that print to stdout and return before the transport opens.
 */

// Load the adapter (and with it `@opencode-ai/plugin`/zod) first: the SDK
// bundle reads zod schemas at module init, before zod's lazy init otherwise runs.
import './mcp/adapter';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { refuseNewChildren, stopChildren, useProcessGroups } from './lib/children';
import { peekLspRegistry } from './lib/lsp-registry';
import type { RegistryLogger } from './lib/modules/registry';
import { assertRoot, parseArgs, USAGE, UsageError } from './mcp/args';
import type { McpArgs, RootFs } from './mcp/args';
import { buildMcpServer, resolveToolMap } from './mcp/server';

const PREFIX = 'four-mcp-supertools-mcp';

export interface CliIO {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIO: CliIO = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

export interface MainOptions {
  /** Filesystem accessor `assertRoot` checks the root with; defaults to the real one. */
  readonly rootFs?: RootFs;
}

/** How long a running call may hold up the exit (#214). */
const IN_FLIGHT_GRACE_MS = 150;
/** Hard limit for the shutdown once no write is running (#214). */
const SHUTDOWN_DEADLINE_MS = 2500;
/** A call that writes is finished first: half a batch is worse than a late exit. */
const WRITE_LIMIT_MS = 60000;

/** Waits for `work`, at most `ms`. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Runs the MCP entry and returns the process exit code.
 *
 * Returning 0 for a server run does not exit: the transport keeps the process
 * alive until stdin closes or a signal arrives. Shutdown finishes running writes,
 * gives other calls a moment, stops the commands and language servers it started
 * and exits within a bounded time (#214).
 */
export async function main(
  argv: string[],
  io: CliIO = defaultIO,
  options: MainOptions = {}
): Promise<number> {
  let args: McpArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${PREFIX}: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  if (args.help) {
    io.stdout(USAGE);
    return 0;
  }

  const logger: RegistryLogger = (level, message) => {
    io.stderr(`${PREFIX}: ${level}: ${message}\n`);
  };

  if (args.listTools) {
    let root: string;
    try {
      root =
        args.root !== undefined
          ? assertRoot(args.root, process.cwd(), options.rootFs)
          : process.cwd();
    } catch (error) {
      if (error instanceof UsageError) {
        io.stderr(`${PREFIX}: ${error.message}\n`);
        return 2;
      }
      throw error;
    }

    const tools = await resolveToolMap(args.groups, { root, logger });
    io.stdout(`${Object.keys(tools).join('\n')}\n`);
    return 0;
  }

  let root: string;
  try {
    root = assertRoot(args.root, process.cwd(), options.rootFs);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${PREFIX}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  useProcessGroups();
  const built = await buildMcpServer({ root, groups: args.groups, logger });
  await built.server.connect(new StdioServerTransport());

  io.stderr(
    `${PREFIX}: server ready (root ${root}, ${built.registered.length} tools registered)\n`
  );

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    built.inFlight.close();

    void (async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await within(built.inFlight.settled(), IN_FLIGHT_GRACE_MS);
        if (built.inFlight.writing() > 0) await within(built.inFlight.written(), WRITE_LIMIT_MS);

        refuseNewChildren();
        deadline = setTimeout(() => process.exit(0), SHUTDOWN_DEADLINE_MS);
        stopChildren('SIGTERM');
        const lspShutdown =
          peekLspRegistry()
            ?.shutdownAll()
            .catch(() => undefined) ?? Promise.resolve();
        await Promise.allSettled([built.server.close().catch(() => undefined), lspShutdown]);
      } finally {
        clearTimeout(deadline);
        process.exit(0);
      }
    })();
  };

  // Whatever ignored the request to stop goes with the process.
  process.on('exit', () => stopChildren('SIGKILL'));
  // A client that is gone breaks the pipe; unhandled, that ends the process mid-write.
  process.stdout.on('error', shutdown);
  process.stderr.on('error', () => {});
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  if (process.stdin.readableEnded) shutdown();

  return 0;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
