// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * MCP server over stdio for the four-opencode-supertools tool groups (#186).
 *
 * Built on the SDK's low-level `Server` instead of `McpServer`, so each tool's
 * Zod schema is served through `toJSONSchema(…, { io: 'input' })` unchanged.
 */

import type { ToolDefinition, ToolResult } from '@opencode-ai/plugin';
import packageJson from '../../package.json';
import type { RegistryLogger } from '../lib/modules/registry';
import { buildGroupToolMap, buildToolMap } from '../lib/modules/registry';
import type { McpGroups } from './args';
import {
  isFailureText,
  makeToolContext,
  parseToolInput,
  toCallToolResult,
  toInputSchema,
} from './adapter';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export const SERVER_NAME = 'four-mcp-supertools';
/** Read from `package.json` instead of a hand-synced literal, bundled inline. */
export const SERVER_VERSION = packageJson.version;

const defaultLogger: RegistryLogger = (level, message) => {
  process.stderr.write(`four-mcp-supertools-mcp: ${level}: ${message}\n`);
};

export interface McpServerOptions {
  /** Absolute project root — becomes every tool's `ctx.directory`. */
  readonly root: string;
  /** Tool groups; defaults to the `gate` group. */
  readonly groups?: McpGroups;
  /** Injection point for tests; defaults to resolving tools from `groups`. */
  readonly registry?: Record<string, ToolDefinition>;
  /** Alias for `registry`. */
  readonly toolMap?: Record<string, ToolDefinition>;
  readonly logger?: RegistryLogger;
}

export interface BuiltMcpServer {
  readonly server: Server;
  /** Tool names in `tools/list`, in module order. */
  readonly registered: string[];
  readonly inFlight: InFlightTracker;
}

/**
 * Resolves the tool map for the requested groups: `auto` uses the same module
 * detection/config as opencode, an explicit list loads exactly those groups
 * (plus their dependencies) via `buildGroupToolMap`.
 */
export async function resolveToolMap(
  groups: McpGroups,
  options: { root: string; logger?: RegistryLogger }
): Promise<Record<string, ToolDefinition>> {
  const logger = options.logger ?? defaultLogger;
  if (groups.kind === 'auto') {
    return buildToolMap({ modules: 'auto' }, { directory: options.root, logger });
  }
  return buildGroupToolMap(groups.ids, { directory: options.root, logger });
}

// ────────────────────────────────────────────────────────────────
// In-flight bookkeeping
// ────────────────────────────────────────────────────────────────

/** Tracks running `tools/call` handlers so stdin EOF can wait for them. */
export class InFlightTracker {
  readonly #pending = new Set<Promise<unknown>>();

  /** Number of tracked promises that have not settled yet. */
  size(): number {
    return this.#pending.size;
  }

  /** Keeps `work` counted until it settles, then returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<T> = work.then(
      (value) => {
        this.#pending.delete(tracked);
        return value;
      },
      (error: unknown) => {
        this.#pending.delete(tracked);
        throw error;
      }
    );
    this.#pending.add(tracked);
    return tracked;
  }

  /** Resolves once nothing is pending, including work that starts while waiting. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }
}

export async function buildMcpServer(options: McpServerOptions): Promise<BuiltMcpServer> {
  const groups = options.groups ?? { kind: 'list', ids: ['gate'] };
  const tools =
    options.toolMap ??
    options.registry ??
    (await resolveToolMap(groups, { root: options.root, logger: options.logger }));

  const entries = Object.entries(tools);
  const byName = new Map<string, ToolDefinition>(entries);
  const listedTools: Tool[] = entries.map(([name, definition]) => ({
    name,
    description: definition.description,
    inputSchema: toInputSchema(definition) as Tool['inputSchema'],
  }));

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));

  const inFlight = new InFlightTracker();

  async function callTool(
    request: CallToolRequest,
    signal: AbortSignal | undefined
  ): Promise<CallToolResult> {
    const name = request.params.name;
    const definition = byName.get(name);
    if (definition === undefined) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    let input: Parameters<typeof definition.execute>[0];
    try {
      input = parseToolInput(definition, request.params.arguments);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for ${name}: ${message}`);
    }

    let result: ToolResult;
    try {
      result = await definition.execute(input, makeToolContext(options.root, signal));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return toCallToolResult(message, { isError: true });
    }

    const text = typeof result === 'string' ? result : result.output;
    return toCallToolResult(result, { isError: isFailureText(text) });
  }

  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    inFlight.track(callTool(request, extra.signal))
  );

  return {
    server,
    registered: entries.map(([name]) => name),
    inFlight,
  };
}
