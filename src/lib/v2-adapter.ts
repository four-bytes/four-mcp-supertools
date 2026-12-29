// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { assertKnownArguments } from './known-arguments';
import type { ToolContext, ToolDefinition, ToolResult } from '@opencode-ai/plugin';

/**
 * Structural view of the OpenCode V2 `ToolEditor`.
 *
 * Taken from `ToolEditor` of `@opencode/plugin` 2.6.7, reduced to `add`. That
 * package is not a dependency, so nothing checks this against upstream.
 */
export interface V2ToolRegistration {
  name: string;
  description: string;
  input: unknown;
  execute: (input: unknown, context: V2ExecuteContext) => Promise<V2ToolResult>;
}

export interface V2ToolEditor {
  add(tool: V2ToolRegistration): void;
}

/**
 * Narrow copy of `Context` from `@opencode/plugin` 2.6.7
 * (`dist/promise/plugin.d.ts`), reduced to what `setup` reads. It is not checked
 * against upstream: compare it by hand when OpenCode changes its plugin API.
 */
export interface V2PluginContext {
  readonly options: Readonly<Record<string, unknown>>;
  readonly location: {
    readonly directory: string;
    readonly project: { readonly directory: string };
  };
  readonly tool: {
    readonly transform: (callback: (editor: V2ToolEditor) => void) => Promise<unknown>;
  };
}

/** Subset of the V2 tool context the adapter maps onto the V1 tool context. */
export interface V2ExecuteContext {
  readonly sessionID: string;
  readonly messageID: string;
  readonly agent: string;
  readonly signal: AbortSignal;
}

export interface V2ToolResult {
  content: string;
  metadata?: Record<string, unknown>;
}

/** Directory/worktree captured once per V2 plugin instance. */
export interface ToolLocation {
  directory: string;
  worktree: string;
}

/**
 * Converts a V1 zod-style argument shape to a JSON Schema for the V2 tool API.
 *
 * `io: 'input'` is required: it keeps optional and defaulted fields out of
 * `required`, so the model may omit them exactly like in V1.
 */
export function toJsonSchema(args: ToolDefinition['args']): Record<string, unknown> {
  const json = tool.schema.toJSONSchema(tool.schema.object(args), {
    io: 'input',
  }) as Record<string, unknown>;
  // The V2 tool API rejects the dialect marker; `io: 'input'` already pins
  // optional/defaulted fields as non-required.
  delete json.$schema;
  if (typeof json.type !== 'string') json.type = 'object';
  if (!json.properties || typeof json.properties !== 'object') json.properties = {};
  return json;
}

/** Normalises a V1 tool result (string or `{ output, ... }`) into a V2 result. */
export function toV2Result(result: ToolResult): V2ToolResult {
  if (typeof result === 'string') return { content: result };

  const metadata = result.metadata as Record<string, unknown> | undefined;
  return { content: result.output, ...(metadata ? { metadata } : {}) };
}

/**
 * Wraps one V1 tool definition as a V2 registration.
 *
 * The V2 `execute` re-parses the input through the original zod object so that
 * defaults and coercion behave exactly as they do in V1, then calls the shared
 * V1 execute with a reconstructed tool context.
 */
export function toV2Registration(
  name: string,
  definition: ToolDefinition,
  location: ToolLocation
): V2ToolRegistration {
  const schema = tool.schema.object(definition.args);
  const input = toJsonSchema(definition.args);
  // Only a schema without required fields genuinely accepts a zero-argument
  // call, so only there may `undefined` stand in for `{}`.
  const required = Array.isArray(input.required) ? input.required : [];
  const acceptsNoArguments = required.length === 0;

  return {
    name,
    description: definition.description,
    input,
    execute: async (rawInput, context) => {
      // V2 passes `undefined` when the model calls a tool without arguments.
      // Everything else — `null` included — reaches the zod object untouched so
      // an invalid payload fails validation exactly as it does in V1.
      const payload = rawInput === undefined && acceptsNoArguments ? {} : rawInput;
      assertKnownArguments(definition, payload);
      const args = schema.parse(payload) as Parameters<typeof definition.execute>[0];
      const v1Context: ToolContext = {
        sessionID: context.sessionID,
        messageID: context.messageID,
        agent: context.agent,
        directory: location.directory,
        worktree: location.worktree,
        // Lazy getter: only tools that read `abort` opt into the V2 cooperative stop.
        get abort() {
          return context.signal;
        },
        metadata: () => {},
        ask: async () => {},
      };
      return toV2Result(await definition.execute(args, v1Context));
    },
  };
}
