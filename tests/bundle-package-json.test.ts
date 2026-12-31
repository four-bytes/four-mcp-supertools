// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #199 — the server bundle carries the version, not the rest of package.json.

import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('the built server holds nothing else of package.json', async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, '../src/mcp.ts')],
    target: 'bun',
  });
  const bundle = await build.outputs[0]!.text();
  // the code itself reads other projects' devDependencies; a literal table must not be there
  expect(bundle).not.toMatch(/devDependencies: \{\s*"/);
}, 30_000);
