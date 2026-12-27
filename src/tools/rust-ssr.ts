// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool, type ToolContext } from '@opencode-ai/plugin';
import { relative, resolve } from 'node:path';
import type { RegistryLogger } from '../lib/modules/registry';
import { findCargoRootFromDir } from '../lib/rust-module';
import { outsideProjectHint, projectFilter } from '../lib/project-boundary';
import {
  collectRustFiles,
  defaultRustAnalyzerRunner,
  locateSearchMatches,
  mapRustAnalyzerFailure,
  rustAnalyzerAvailable,
  type RawRustAnalyzerResult,
  type RustAnalyzerRunner,
} from '../lib/rust-ssr';

/**
 * Test seams: opencode never sets these fields; tests attach a fake runner and
 * an availability override so rust-analyzer is never spawned.
 */
type RustSsrContext = ToolContext & {
  rustAnalyzerRunner?: RustAnalyzerRunner;
  rustAnalyzerAvailable?: boolean;
};

type RustSsrMode = 'search' | 'replace';

const SEARCH_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(value)));
}

const DESCRIPTION =
  'Rust structural search via rust-analyzer: pattern → matches with path:line. Runs cargo check including the build scripts of the project (writes target/, a missing Cargo.lock may be created), so use it on trusted projects only. replace is disabled: a dry run could leave files changed.';

export function createRustSsrTool(options: { logger?: RegistryLogger } = {}) {
  const { logger } = options;

  return tool({
    description: DESCRIPTION,

    args: {
      mode: tool.schema
        .enum(['search', 'replace'])
        .optional()
        .default('search')
        .describe('search: locate matches. replace is disabled'),
      pattern: tool.schema.string().describe('Search pattern'),
      replacement: tool.schema.string().optional().describe('Unused while replace is disabled'),
      dryRun: tool.schema
        .boolean()
        .optional()
        .default(true)
        .describe('Unused while replace is disabled'),
      directory: tool.schema
        .string()
        .optional()
        .describe('Directory inside the project to inspect (defaults to the project directory).'),
      limit: tool.schema
        .number()
        .optional()
        .default(100)
        .describe('Maximum search matches to return (default: 100)'),
      timeoutMs: tool.schema
        .number()
        .optional()
        .describe(`Process timeout in ms (clamped to ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS})`),
    },

    async execute(args, ctx) {
      const mode: RustSsrMode = args.mode ?? 'search';
      const pattern = args.pattern ?? '';
      logger?.('info', `rust_ssr start mode=${mode}`);

      const finish = (payload: Record<string, unknown>, metadata: Record<string, unknown> = {}) => {
        logger?.('info', `rust_ssr ${mode} complete`);
        return {
          title: 'Rust SSR',
          output: JSON.stringify(payload),
          metadata: { mode, ...metadata },
        };
      };

      if (mode === 'replace') {
        return finish(
          {
            available: true,
            mode,
            error: 'replace-disabled',
            message: 'replace is disabled: a dry run could leave files changed. Use mode "search".',
          },
          { available: true, error: 'replace-disabled' }
        );
      }

      try {
        const runner = (ctx as RustSsrContext).rustAnalyzerRunner;
        const availability = (ctx as RustSsrContext).rustAnalyzerAvailable;
        if (!runner && (availability === false || !rustAnalyzerAvailable())) {
          return finish(
            {
              available: false,
              error: 'unavailable',
              hint: 'rustup component add rust-analyzer',
            },
            { available: false, error: 'unavailable' }
          );
        }
        const activeRunner = runner ?? defaultRustAnalyzerRunner;

        const context = ctx.directory ?? process.cwd();
        const inProject = projectFilter(context);
        const startDir = resolve(context, args.directory ?? '.');
        const refuse = (path: string) =>
          finish(
            { available: true, error: 'outside-project', message: outsideProjectHint(path) },
            { available: true, error: 'outside-project' }
          );
        if (!inProject(startDir)) return refuse(args.directory ?? startDir);
        const root = findCargoRootFromDir(startDir);
        // The Cargo root is searched upwards, so it needs its own check.
        if (root && !inProject(root)) return refuse(root);
        if (!root) {
          return finish(
            {
              available: true,
              error: 'no-project',
              message: `No Cargo.toml found at or above ${startDir}`,
            },
            { available: true, error: 'no-project' }
          );
        }

        const limit = args.limit ?? 100;
        const timeoutMs = clampTimeout(args.timeoutMs, SEARCH_TIMEOUT_MS);

        let raw: RawRustAnalyzerResult;
        try {
          raw = await activeRunner(['search', pattern], { cwd: root, timeoutMs });
        } catch (error) {
          return finish(
            {
              available: true,
              mode,
              root,
              pattern,
              error: 'rust-analyzer-failed',
              message: toMessage(error),
            },
            { available: true, error: 'rust-analyzer-failed' }
          );
        }

        if (raw.exitCode !== 0) {
          const failure = mapRustAnalyzerFailure(raw.exitCode, raw.stderr);
          return finish(
            { available: true, mode, root, pattern, ...failure },
            { available: true, error: failure.error, exitCode: raw.exitCode }
          );
        }

        let located;
        try {
          located = locateSearchMatches(raw.stdout, collectRustFiles(root), limit);
        } catch (error) {
          return finish(
            {
              available: true,
              mode,
              root,
              pattern,
              error: 'rust-analyzer-failed',
              message: toMessage(error),
            },
            { available: true, error: 'rust-analyzer-failed' }
          );
        }

        const matches = located.matches.map((match) => ({
          file: relative(root, match.file),
          line: match.line,
          text: match.text,
        }));

        return finish(
          {
            available: true,
            mode,
            root,
            pattern,
            count: matches.length,
            unlocated: located.unlocated,
            matches,
          },
          { available: true, count: matches.length, unlocated: located.unlocated }
        );
      } catch (error) {
        return finish(
          {
            available: true,
            error: 'rust-analyzer-failed',
            message: toMessage(error),
          },
          { available: true, error: 'rust-analyzer-failed' }
        );
      }
    },
  });
}

export const rustSsrTool = createRustSsrTool();
