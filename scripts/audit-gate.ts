#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Gate step around `bun audit`.
//
//   exit 0   a report was read and has no critical or high advisory
//   exit 1   critical or high advisories
//   exit 75  SKIPPED: no report (no network, registry error). The gate only
//            knows passed and failed, and an unchecked tree must not pass.

import { resolve } from 'node:path';
import { evaluateAudit } from './lib/audit-report';

const ROOT = resolve(import.meta.dir, '..');

const run = Bun.spawnSync(['bun', 'audit', '--json'], {
  cwd: ROOT,
  stdout: 'pipe',
  stderr: 'pipe',
  // Without a route to the registry bun retries for a long time.
  timeout: 60_000,
});

const verdict = evaluateAudit(run.exitCode, run.stdout.toString(), run.stderr.toString());
console.log(verdict.message);
process.exit(verdict.exitCode);
