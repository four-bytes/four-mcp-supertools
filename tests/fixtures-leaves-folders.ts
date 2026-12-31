// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// Run by tmp-cleanup.test.ts only: a test that fails and leaves its folder behind.

import { expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('leaves a folder and fails', () => {
  writeFileSync(join(mkdtempSync(join(tmpdir(), 'left-behind-')), 'file'), 'x');
  expect(1).toBe(2);
});
