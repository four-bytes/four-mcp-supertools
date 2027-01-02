// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ModuleDefinition } from '../lib/modules/registry';

export const lspModule: ModuleDefinition = {
  id: 'lsp',
  requires: [],
  tools: async ({ logger }) => {
    const [
      { lspReferencesTool },
      { lspHoverTool },
      { fileOutlineTool },
      { lspCodeActionTool },
      { createLspDiagnosticsTool },
      { symbolLookupTool },
    ] = await Promise.all([
      import('../tools/lsp-references'),
      import('../tools/lsp-hover'),
      import('../tools/file-outline'),
      import('../tools/lsp-code-action'),
      import('../tools/lsp-diagnostics'),
      import('../tools/symbol-lookup'),
    ]);
    return {
      lsp_references: lspReferencesTool,
      symbol_lookup: symbolLookupTool,
      lsp_hover: lspHoverTool,
      file_outline: fileOutlineTool,
      lsp_code_action: lspCodeActionTool,
      lsp_diagnostics: createLspDiagnosticsTool({ logger }),
    };
  },
};
