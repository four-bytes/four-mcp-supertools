// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool, type ToolContext } from '@opencode-ai/plugin';
import { relative, resolve } from 'node:path';
import type { RegistryLogger } from '../lib/modules/registry';
import { findCargoRootFromDir } from '../lib/rust-module';
import { outsideProjectHint, projectFilter } from '../lib/project-boundary';
import {
  buildSsrRule,
  collectRustFiles,
  defaultRustAnalyzerRunner,
  diffRustSnapshots,
  locateSearchMatches,
  mapRustAnalyzerFailure,
  restoreRustSnapshot,
  rustAnalyzerAvailable,
  type RawRustAnalyzerResult,
  type RestoreResult,
  type RustAnalyzerRunner,
  type RustSourceFile,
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
const REPLACE_TIMEOUT_MS = 180000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(value)));
}

function restoreSafely(
  before: RustSourceFile[],
  root: string,
  logger?: RegistryLogger
): RestoreResult | null {
  try {
    return restoreRustSnapshot(before, collectRustFiles(root));
  } catch (error) {
    // Best effort: a restore failure must never mask the original error.
    logger?.('warn', `rust_ssr restore failed: ${toMessage(error)}`);
    return null;
  }
}

const DESCRIPTION =
  'Rust structural search & replace via rust-analyzer. search: pattern → matches with path:line. replace: takes "pattern ==>> replacement" (or pattern + replacement) and returns a dry-run diff summary by default; pass dryRun:false to write. Failures are mapped (invalid-pattern, unresolved-pattern, no-project, internal-error). Requires rust-analyzer.';

export function createRustSsrTool(options: { logger?: RegistryLogger } = {}) {
  const { logger } = options;

  return tool({
    description: DESCRIPTION,

    args: {
      mode: tool.schema
        .enum(['search', 'replace'])
        .optional()
        .default('search')
        .describe('search: locate matches; replace: structural rewrite'),
      pattern: tool.schema
        .string()
        .describe('Search pattern, or a full "pattern ==>> replacement" rule'),
      replacement: tool.schema
        .string()
        .optional()
        .describe('Replacement for replace mode (unless pattern already contains "==>>")'),
      dryRun: tool.schema
        .boolean()
        .optional()
        .default(true)
        .describe('replace: restore the files afterwards, returning only the diff'),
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

        if (mode === 'search') {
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
        }

        let rule: string;
        try {
          rule = buildSsrRule(pattern, args.replacement);
        } catch (error) {
          return finish(
            {
              available: true,
              mode,
              root,
              error: 'invalid-pattern',
              message: toMessage(error),
            },
            { available: true, error: 'invalid-pattern' }
          );
        }

        const dryRun = args.dryRun ?? true;
        const timeoutMs = clampTimeout(args.timeoutMs, REPLACE_TIMEOUT_MS);

        let before: RustSourceFile[];
        try {
          before = collectRustFiles(root);
        } catch (error) {
          return finish(
            {
              available: true,
              mode,
              root,
              rule,
              dryRun,
              error: 'rust-analyzer-failed',
              message: toMessage(error),
            },
            { available: true, error: 'rust-analyzer-failed', dryRun }
          );
        }

        let raw: RawRustAnalyzerResult;
        try {
          raw = await activeRunner(['ssr', rule], { cwd: root, timeoutMs });
        } catch (error) {
          restoreSafely(before, root, logger);
          throw error;
        }

        let after: RustSourceFile[];
        try {
          after = collectRustFiles(root);
        } catch (error) {
          restoreSafely(before, root, logger);
          throw error;
        }

        const diff = diffRustSnapshots(before, after, root);
        // A failed ssr must leave the workspace untouched even without dryRun.
        const shouldRestore = dryRun || raw.exitCode !== 0;
        let restored: RestoreResult | undefined;
        if (shouldRestore) {
          try {
            restored = restoreRustSnapshot(before, after);
          } catch (error) {
            logger?.('warn', `rust_ssr restore failed: ${toMessage(error)}`);
          }
        }

        if (raw.exitCode !== 0) {
          const failure = mapRustAnalyzerFailure(raw.exitCode, raw.stderr);
          return finish(
            {
              available: true,
              mode,
              root,
              rule,
              dryRun,
              ...failure,
              ...(restored ? { restored: restored.restored, deleted: restored.deleted } : {}),
            },
            { available: true, error: failure.error, exitCode: raw.exitCode, dryRun }
          );
        }

        return finish(
          {
            available: true,
            mode,
            root,
            rule,
            dryRun,
            applied: !dryRun,
            files: diff.files,
            added: diff.added,
            removed: diff.removed,
            ...(restored ? { restored: restored.restored, deleted: restored.deleted } : {}),
          },
          { available: true, dryRun, applied: !dryRun, files: diff.files.length }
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
