// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #184 — a stopped step leaves no child behind and claims nothing it cannot know.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultGateRunner } from '../src/lib/gate';

const env = { PATH: process.env.PATH ?? '' };

describe.skipIf(process.platform === 'win32')('stopping a step', () => {
  test.each([
    ['holds the pipes', 'sh -c "sleep 3; touch late" & sleep 5'],
    ['closed the pipes', 'sh -c "sleep 3; touch late" >/dev/null 2>&1 & sleep 5'],
    ['ignores the first signal', 'trap "" TERM; sh -c "sleep 3; touch late" & sleep 5'],
  ])(
    'ends a child that %s',
    async (_name, script) => {
      const cwd = mkdtempSync(join(tmpdir(), 'gate-stop-'));
      const started = performance.now();
      const result = await defaultGateRunner(['sh', '-c', script], { cwd, env, timeoutMs: 200 });
      expect(result.timedOut).toBe(true);
      expect(performance.now() - started).toBeLessThan(2800);
      await Bun.sleep(3200);
      expect(existsSync(join(cwd, 'late'))).toBe(false);
      rmSync(cwd, { recursive: true, force: true });
    },
    10_000
  );
});
