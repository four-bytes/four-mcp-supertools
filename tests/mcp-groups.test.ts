// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect } from 'bun:test';
import { buildGroupToolMap, buildToolMap } from '../src/lib/modules/registry';

const fixture = (path: string) => new URL(`./fixtures/${path}`, import.meta.url).pathname;
const logger = () => {};

const BASE18 = [
  'append_file',
  'batch_edit',
  'batch_patch',
  'file_outline',
  'file_tree',
  'gate_run',
  'gate_verify',
  'lint_file',
  'lsp_code_action',
  'lsp_diagnostics',
  'lsp_hover',
  'lsp_references',
  'symbol_lookup',
  'run_tests',
  'smart_edit',
  'smart_patch',
  'solution_confidence',
  'sonar_search',
].sort();

const CORE7 = [
  'append_file',
  'batch_edit',
  'batch_patch',
  'file_tree',
  'smart_edit',
  'smart_patch',
  'solution_confidence',
].sort();

const GATE4 = ['gate_run', 'gate_verify', 'lint_file', 'run_tests'];

describe('gate module split — auto mode unchanged', () => {
  it('keeps the TypeScript fixture at base + rename_symbol', async () => {
    const tools = await buildToolMap(undefined, { directory: fixture('typescript'), logger });
    expect(Object.keys(tools).sort()).toEqual([...BASE18, 'rename_symbol'].sort());
    expect(Object.keys(tools)).toHaveLength(19);
  });

  it('keeps the PHP composer fixture at base + PHP refactoring tools', async () => {
    const tools = await buildToolMap(undefined, { directory: fixture('php/composer'), logger });
    expect(Object.keys(tools).sort()).toEqual(
      [
        ...BASE18,
        'apply_plan',
        'change_route_path',
        'extract_method',
        'move_class',
        'rename_symbol',
      ].sort()
    );
    expect(Object.keys(tools)).toHaveLength(23);
  });

  it('keeps the Go fixture at base + rename_symbol', async () => {
    const tools = await buildToolMap(undefined, { directory: fixture('go'), logger });
    expect(Object.keys(tools).sort()).toEqual([...BASE18, 'rename_symbol'].sort());
    expect(Object.keys(tools)).toHaveLength(19);
  });

  it('keeps the separate modules:["core"] opencode selection at 11 tools', async () => {
    const tools = await buildToolMap({ modules: ['core'] }, { logger });
    const names = Object.keys(tools);
    expect(names).toHaveLength(11);
    for (const name of [...CORE7, ...GATE4]) expect(names).toContain(name);
  });
});

describe('buildGroupToolMap — explicit groups without core/gate safety net', () => {
  it('returns exactly the 7 core tools for ["core"]', async () => {
    const tools = await buildGroupToolMap(['core'], { logger });
    expect(Object.keys(tools).sort()).toEqual(CORE7);
    expect(Object.keys(tools)).not.toContain('gate_run');
  });

  it('returns exactly the 4 gate tools for ["gate"]', async () => {
    const tools = await buildGroupToolMap(['gate'], { logger });
    expect(Object.keys(tools)).toEqual(GATE4);
  });

  it('resolves requires dependencies and ignores project .supertools.json', async () => {
    const tools = await buildGroupToolMap(['typescript'], {
      directory: fixture('php/composer'),
      logger,
    });
    const names = Object.keys(tools).sort();
    expect(names).toEqual(
      [
        'file_outline',
        'lsp_code_action',
        'lsp_diagnostics',
        'lsp_hover',
        'lsp_references',
        'rename_symbol',
        'symbol_lookup',
      ].sort()
    );
    expect(names).not.toContain('extract_method');
    expect(names).not.toContain('gate_run');
  });
});
