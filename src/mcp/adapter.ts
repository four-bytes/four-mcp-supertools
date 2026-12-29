// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * `ToolDefinition` → MCP adapter (#186).
 *
 * In-repo on purpose: Zod 4 stores `.describe()` text in a module-level WeakMap
 * keyed by schema identity, so the adapter must share the tool modules'
 * `@opencode-ai/plugin` instance (and its zod copy).
 */

import { tool } from '@opencode-ai/plugin';
import type { ToolContext, ToolDefinition, ToolResult } from '@opencode-ai/plugin';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toJsonSchema } from '../lib/v2-adapter';

/** MCP `inputSchema` for one tool: the V2 JSON Schema, unchanged (no `$schema`). */
export function toInputSchema(definition: ToolDefinition): Record<string, unknown> {
  return toJsonSchema(definition.args);
}

/** Names callers send instead of the real one; used only to word the refusal. */
const NAME_HINTS: Readonly<Record<string, readonly string[]>> = {
  cwd: ['directory'],
  dir: ['directory'],
  file: ['file_path', 'filePath', 'path'],
  filePath: ['file_path', 'path'],
  file_path: ['filePath', 'path'],
  path: ['file_path', 'filePath'],
  limit: ['max_results'],
  max_results: ['limit'],
  search: ['query'],
  old: ['old_string'],
  new: ['new_string'],
};

/**
 * Refuses an argument the tool does not declare (#190). Zod would drop it, and
 * the call would run with other behaviour than the caller asked for. Nothing is
 * accepted under another name.
 */
function assertKnownArguments(definition: ToolDefinition, rawArguments: unknown): void {
  if (typeof rawArguments !== 'object' || rawArguments === null) return;
  const declared = Object.keys(definition.args);
  const problems = Object.keys(rawArguments)
    .filter((key) => !declared.includes(key))
    .map((key) => {
      const hint = (Object.hasOwn(NAME_HINTS, key) ? NAME_HINTS[key]! : []).find((name) =>
        declared.includes(name)
      );
      return `unknown argument "${key}"${hint ? `, did you mean "${hint}"?` : ''}`;
    });
  if (problems.length === 0) return;
  const valid = declared.length > 0 ? `Valid: ${declared.join(', ')}.` : 'It takes no arguments.';
  throw new Error(`${problems.join('; ')}. ${valid} Nothing was run.`);
}

/**
 * Re-parses a call's arguments through the tool's original Zod object, so
 * defaults and coercion behave exactly as in opencode. Throws on invalid input;
 * the caller maps that to a JSON-RPC `-32602`.
 */
export function parseToolInput(
  definition: ToolDefinition,
  rawArguments: unknown
): Parameters<typeof definition.execute>[0] {
  assertKnownArguments(definition, rawArguments);
  const schema = tool.schema.object(definition.args);
  return schema.parse(rawArguments ?? {}) as Parameters<typeof definition.execute>[0];
}

/** MCP `tools/call` result shape. */
export type McpCallToolResult = CallToolResult;

export interface CallToolResultOptions {
  readonly isError?: boolean;
}

/** True when a tool's returned text reports a failure (gate tools return `Error: …`). */
export function isFailureText(text: string): boolean {
  return text.startsWith('Error');
}

/**
 * Maps a `ToolResult` to MCP content blocks.
 *
 * `isError` is only written when true, so a successful result keeps the plain
 * `{ content: [...] }` shape every MCP client already understands.
 */
export function toCallToolResult(
  result: ToolResult,
  options: CallToolResultOptions = {}
): CallToolResult {
  const text = typeof result === 'string' ? result : result.output;
  const mapped: CallToolResult = { content: [{ type: 'text', text }] };
  if (options.isError === true) mapped.isError = true;
  return mapped;
}

/** Builds the V1 `ToolContext` the tools expect, pinned to the server root. */
export function makeToolContext(root: string, signal?: AbortSignal): ToolContext {
  const abortSignal = signal ?? new AbortController().signal;
  return {
    sessionID: 'mcp',
    messageID: 'mcp',
    agent: 'mcp',
    directory: root,
    worktree: root,
    // Lazy getter, matching the V2 adapter: only tools that read `abort` see it.
    get abort() {
      return abortSignal;
    },
    metadata: () => {},
    ask: async () => {},
  };
}
