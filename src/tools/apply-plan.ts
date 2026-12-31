// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { logDebugEvent } from '../lib/debug-logger';
import { applyPlan } from '../lib/php-plan';

const z = tool.schema;

export const applyPlanTool = tool({
  description:
    'Write the changes of an earlier preview (its `plan` id), exactly as previewed. Writes nothing when a file changed in the meantime; a plan works once.',
  args: {
    plan: z.string().describe('Plan id returned by a preview'),
  },
  execute: async (args, ctx) => {
    let result: { success: boolean; written?: string[]; error?: string };
    try {
      result = {
        success: true,
        written: await applyPlan(args.plan, ctx.directory ?? process.cwd()),
      };
    } catch (err) {
      result = { success: false, error: (err as Error).message };
    }
    logDebugEvent('apply_plan', { plan: args.plan, ...result });
    return JSON.stringify(result, null, 2);
  },
});
