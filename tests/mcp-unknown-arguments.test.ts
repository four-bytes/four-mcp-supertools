// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #190 — an argument a tool does not declare is refused before the tool runs.

import { describe, expect, test } from 'bun:test';
import { parseToolInput } from '../src/mcp/adapter';
import { buildGroupToolMap, KNOWN_MODULE_IDS } from '../src/lib/modules/registry';

const all = async () =>
  Object.entries(await buildGroupToolMap([...KNOWN_MODULE_IDS], { directory: process.cwd() }));

describe('unknown arguments', () => {
  test('every tool refuses one and lists its own', async () => {
    const tools = await all();
    expect(tools.length).toBeGreaterThan(20);
    for (const [name, definition] of tools) {
      let message = '';
      try {
        parseToolInput(definition, { no_such_argument: 1 });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(`${name}: ${message}`).toContain('unknown argument "no_such_argument"');
      for (const key of Object.keys(definition.args)) expect(message).toContain(key);
    }
  });

  test.each([
    ['smart_edit', 'filePath', 'file_path'],
    ['smart_edit', 'path', 'file_path'],
    ['rename_symbol', 'file_path', 'filePath'],
  ])('%s names the argument meant by %s', async (name, sent, meant) => {
    const definition = (await all()).find(([toolName]) => toolName === name)![1];
    expect(() => parseToolInput(definition, { [sent]: 'x' })).toThrow(
      `unknown argument "${sent}", did you mean "${meant}"?`
    );
  });
});
