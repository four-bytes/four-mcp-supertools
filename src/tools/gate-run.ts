// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { logDebugEvent } from '../lib/debug-logger';
import { loadSupertoolsConfig } from '../lib/framework/config';
import { detectGate, runGate } from '../lib/gate';

export const gateRunTool = tool({
  description: `Run the project's full local quality gate once and record the result in .git/four-gate.json.

Detected order: lockfile (bun install --frozen-lockfile, only with bun.lock) → lint → static analysis (phpstan / typecheck / go build + go vet + golangci-lint / cargo clippy / deno check) → framework gate (Symfony bin/console commands it lists) → tests. Stops at the first failing step. PHP steps run with XDEBUG_MODE=off.

Tests auto-detection: PHPUnit / deno test (deno.json(c), or for a project without one and without a Bun/Node project marker a Deno test-file heuristic scanning for _test.ts/.test.ts files with a line starting with Deno.test() / go test -race (plain go test where the race detector does not work, reported as "no race run") / cargo test / Vitest / Jest / bun test with a Bun/Node project marker (package.json, bun.lock, bun.lockb, bunfig.toml; marker checked first and wins over the Deno heuristic). With no test runner detected, the tests step is skipped with the reason "no test runner detected — set .supertools.json gate.steps" and the overall result is incomplete (red stamp → gate_verify fresh-red).

A non-empty .supertools.json "gate.steps" replaces auto-detection. A step stopped at its time limit (timeoutMs, default 600000) is marked "timeout", not "fail". "not run" names: no race run, no golangci-lint run, no static analysis (PHP without phpstan), no typecheck (Deno without an entry file), no Go checks, no Rust checks or no package.json typecheck or tests where another language takes precedence, no tests (no test runner detected), and steps not reached after a failure; with configured gate.steps only the last applies. The stamp records the working-tree fingerprint, per-step commands and results, what was not run and the tool version, so gate_verify can check it without re-running. Returns one compact line per executed step plus failures only. Each executed step's complete combined stdout+stderr is written to <gitDir>/four-gate/<step>.log inside the resolved git directory (absolute path, same base as the stamp; overwritten on every run, green steps included); a failed step prints one extra line "    log: <absolute path> (N lines)" after its tail detail, or "    log not written: <reason>" when the log could not be written.`,

  args: {
    directory: tool.schema
      .string()
      .optional()
      .describe(
        'Project directory to gate (defaults to the tool context directory). Use to gate a foreign repo.'
      ),
  },

  async execute(args, ctx) {
    const directory = (args.directory as string | undefined) ?? ctx.directory;
    logDebugEvent('gate_run.start', { directory });

    try {
      const loaded = loadSupertoolsConfig(directory);
      if (!loaded.ok) {
        return `Error: ${loaded.error}`;
      }

      const detection = await detectGate(directory, loaded.config.gate.steps);
      const result = await runGate(detection.steps, {
        cwd: directory,
        testsSkipped: detection.testsSkipped,
        notRun: detection.notRun,
      });

      if (result.error) return `Error: ${result.error}`;

      const width = Math.max(
        4,
        ...result.steps.map((step) => step.name.length),
        ...(result.testsSkipped ? ['tests'.length] : [])
      );
      const lines: string[] = [];
      for (const step of result.steps) {
        const seconds = (step.durationMs / 1000).toFixed(1);
        const status = step.ok ? 'ok' : step.timedOut ? 'timeout' : 'fail';
        lines.push(`  ${step.name.padEnd(width)}  ${status}  ${seconds}s`);
        if (!step.ok && step.detail) {
          for (const detailLine of step.detail.split('\n').slice(-20)) {
            lines.push(`    ${detailLine}`);
          }
        }
        if (!step.ok && step.log) {
          lines.push(`    log: ${step.log} (${step.logLines ?? 0} lines)`);
        }
        if (!step.ok && step.logError) {
          lines.push(`    log not written: ${step.logError}`);
        }
      }

      if (result.testsSkipped) {
        lines.push(`  ${'tests'.padEnd(width)}  skipped  (${result.testsSkipped})`);
      }

      // The skipped-tests line above already says that one.
      for (const entry of result.notRun ?? []) {
        if (entry !== `no tests: ${result.testsSkipped}`) lines.push(`not run: ${entry}`);
      }

      lines.push(`overall: ${result.overall}`);
      if (result.stampPath) lines.push(`stamp: ${result.stampPath}`);
      if (result.stamp) lines.push(`fingerprint: ${result.stamp.fingerprint.slice(0, 12)}`);

      logDebugEvent('gate_run.complete', {
        directory,
        overall: result.overall,
        steps: result.steps.length,
      });
      return lines.join('\n');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logDebugEvent('gate_run.error', { directory, error: message });
      return `Error: ${message}`;
    }
  },
});
