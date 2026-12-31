// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('a test run leaves nothing in the temp directory, also when a test fails', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cleanup-check-'));
  try {
    const run = Bun.spawnSync([process.execPath, 'test', './tests/fixtures-leaves-folders.ts'], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, TMPDIR: temp },
      stderr: 'pipe',
    });
    expect(run.stderr.toString()).toContain('1 fail');
    expect(readdirSync(temp)).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
