// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #190 — the old names are refused and name the new one.

import { describe, expect, test } from 'bun:test';
import { assertKnownArguments } from '../src/lib/known-arguments';
import { buildGroupToolMap, KNOWN_MODULE_IDS } from '../src/lib/modules/registry';

const tools = await buildGroupToolMap([...KNOWN_MODULE_IDS], { directory: process.cwd() });

describe('renamed arguments', () => {
  test.each([
    ['rename_symbol', 'filePath', 'file_path'],
    ['lsp_code_action', 'filePath', 'file_path'],
    ['extract_method', 'filePath', 'file_path'],
    ['lsp_references', 'max_results', 'limit'],
    ['lsp_diagnostics', 'max_results', 'limit'],
  ])('%s refuses %s and names %s', (name, old, now) => {
    expect(() => assertKnownArguments(tools[name]!, { [old]: 'x' })).toThrow(
      `unknown argument "${old}", did you mean "${now}"?`
    );
  });

  test('timeout_ms says that the new name counts seconds', () => {
    expect(() => assertKnownArguments(tools.lsp_diagnostics!, { timeout_ms: 5000 })).toThrow(
      'did you mean "timeout_s"? (in seconds)'
    );
  });
});
