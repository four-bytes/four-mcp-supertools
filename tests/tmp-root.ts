// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// One temp folder per run: whatever a test creates lands in it, and it goes away
// with the run, also when a test fails or never cleans up itself.

import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'four-supertools-test-'));
process.env.TMPDIR = root;

const remove = (): void => rmSync(root, { recursive: true, force: true });
// In a preloaded file this runs once, after the last test file.
afterAll(remove);
process.on('exit', remove);
