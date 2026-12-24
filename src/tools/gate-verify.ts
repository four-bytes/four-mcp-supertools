// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import type { GateStamp, GateVerifyState } from '../lib/gate';
import { logDebugEvent } from '../lib/debug-logger';
import { verifyStamp } from '../lib/gate';

/** What a current stamp covers and what it does not. */
function coverage(stamp: GateStamp): string[] {
  return [
    ...stamp.steps.map((step) => {
      const status = step.ok ? 'ok' : step.timedOut ? 'timeout' : 'fail';
      const command = step.command ? ` (${step.command.join(' ')})` : '';
      return `  ran: ${step.name} ${status}${command}`;
    }),
    ...(stamp.notRun ?? []).map((entry) => `  not run: ${entry}`),
  ];
}

/** Shared state-text formatting for the `gate_verify` tool and the CLI. */
export function formatGateVerifyResult(state: GateVerifyState, stamp: GateStamp | null): string {
  const prefix = stamp ? stamp.fingerprint.slice(0, 12) : '';

  switch (state) {
    case 'fresh-green':
    case 'fresh-red':
      return [
        `${state} — fingerprint ${prefix}, gated ${stamp?.gatedAt}`,
        ...(stamp ? coverage(stamp) : []),
      ].join('\n');
    case 'stale':
      return `stale — working tree changed since ${stamp?.gatedAt} (stamp ${prefix})`;
    default:
      return 'missing — no valid .git/four-gate.json stamp';
  }
}

export const gateVerifyTool = tool({
  description: `Verify a gate_run stamp without running the gate.

Recomputes the working-tree fingerprint and compares it with .git/four-gate.json. The first word of the result is the state: fresh-green, fresh-red, stale or missing. A fresh result then lists what the stamp covers ("ran:" with the command) and what it does not ("not run:"). Corrupt or absent stamps report missing.`,

  args: {
    directory: tool.schema
      .string()
      .optional()
      .describe(
        'Project directory to verify (defaults to the tool context directory). Use to verify a foreign repo.'
      ),
  },

  async execute(args, ctx) {
    const directory = (args.directory as string | undefined) ?? ctx.directory;
    logDebugEvent('gate_verify.start', { directory });

    const { state, stamp } = await verifyStamp(directory);
    return formatGateVerifyResult(state, stamp);
  },
});
