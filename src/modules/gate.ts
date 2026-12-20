// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ModuleDefinition } from '../lib/modules/registry';

export const gateModule: ModuleDefinition = {
  id: 'gate',
  requires: [],
  tools: async () => {
    const [{ gateRunTool }, { gateVerifyTool }, { lintFileTool }, { runTestsTool }] =
      await Promise.all([
        import('../tools/gate-run'),
        import('../tools/gate-verify'),
        import('../tools/lint-file'),
        import('../tools/run-tests'),
      ]);

    return {
      gate_run: gateRunTool,
      gate_verify: gateVerifyTool,
      lint_file: lintFileTool,
      run_tests: runTestsTool,
    };
  },
};
