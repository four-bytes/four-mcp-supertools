// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { Plugin } from '@opencode-ai/plugin';
import { logDebugEvent } from './lib/debug-logger';
import type { RegistryLogger } from './lib/modules/registry';
import { buildToolMap } from './lib/modules/registry';
import { peekLspRegistry } from './lib/lsp-registry';
import type { ToolLocation, V2PluginContext } from './lib/v2-adapter';
import { toV2Registration } from './lib/v2-adapter';

const PLUGIN_ID = 'four-mcp-supertools';

const disposeLspRegistry = async (): Promise<void> => {
  await peekLspRegistry()?.dispose();
};

/**
 * Diagnostics sink for the V2 setup.
 *
 * V2 exposes no `client.app.log` endpoint (@opencode/plugin 2.6.7: `Context.app`
 * is `{ name, version, channel }`) and console output breaks the TUI, so the
 * JSONL debug log is the plugin's only non-console channel. Without a logger the
 * registry silently drops invalid options, unknown modules and a malformed
 * `.supertools.json`.
 */
const v2Logger: RegistryLogger = (level, message) => {
  logDebugEvent('modules.diagnostic', { level, message });
};

/**
 * V1 entrypoint — OpenCode calls this as a plugin function or via `server`.
 *
 * Still the source of truth for the tool map: the V2 adapter in `setup`
 * rebuilds the same tools from the same `buildToolMap`.
 */
const server: Plugin = async (ctx, options) => {
  const logger = (level: 'warn' | 'info' | 'debug', message: string) => {
    try {
      void ctx?.client?.app
        ?.log({ body: { service: PLUGIN_ID, level, message } })
        ?.catch?.(() => {});
    } catch {
      // never throw from logging
    }
  };

  const tool = await buildToolMap(options, {
    directory: ctx?.directory,
    worktree: ctx?.worktree,
    logger,
  });

  return { tool, dispose: disposeLspRegistry };
};

/**
 * Dual-support default export.
 *
 * - V2 (OpenCode ≥ 2) picks up `setup` and registers the tools via
 *   `ctx.tool.transform`, returning the cleanup that used to be `dispose`.
 * - V1 (OpenCode ≥ 1.18.29) picks up `server` and gets the classic tool map.
 */
export default {
  id: PLUGIN_ID,
  async setup(ctx: V2PluginContext) {
    const directory = ctx.location?.directory ?? process.cwd();
    const worktree = ctx.location?.project?.directory ?? directory;
    const location: ToolLocation = { directory, worktree };

    const tools = await buildToolMap(ctx.options, {
      ...location,
      logger: v2Logger,
    });

    await ctx.tool.transform((editor) => {
      for (const [name, definition] of Object.entries(tools)) {
        editor.add(toV2Registration(name, definition, location));
      }
    });

    return disposeLspRegistry;
  },
  server,
};
