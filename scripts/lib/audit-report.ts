// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { stripVTControlCharacters } from 'node:util';

export interface AuditVerdict {
  readonly exitCode: 0 | 1 | 75;
  readonly message: string;
}

const TOLERATED = new Set(['low', 'moderate', 'info']);

function parseReport(stdout: string): Array<[string, Array<{ severity?: unknown }>]> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const entries = Object.entries(parsed);
  return entries.every(([, list]) => Array.isArray(list))
    ? (entries as Array<[string, Array<{ severity?: unknown }>]>)
    : undefined;
}

/** `exitCode` is that of `bun audit`; null when it was killed. */
export function evaluateAudit(
  exitCode: number | null,
  stdout: string,
  stderr: string,
): AuditVerdict {
  const report = parseReport(stdout);
  // A failing run without a single finding is an error, not a clean report.
  if (!report || exitCode === null || (exitCode !== 0 && report.length === 0)) {
    // Bun prints a coloured banner; only an error line says why.
    const lines = stripVTControlCharacters(stderr).split('\n').map((line) => line.trim());
    const reason =
      lines.filter((line) => line && !line.startsWith('bun audit v')).pop() ||
      `bun audit exit ${exitCode}`;
    return {
      exitCode: 75,
      message: `audit SKIPPED: no report from the registry, dependencies NOT checked (${reason})`,
    };
  }

  // An unknown severity blocks: only what is known to be minor passes.
  const blocking = report.filter(([, list]) =>
    list.some((entry) => !TOLERATED.has(String(entry.severity))),
  );
  if (blocking.length > 0) {
    const names = blocking.map(([name]) => name).join(', ');
    return {
      exitCode: 1,
      message: `audit FAILED: critical or high advisories in ${names} — see \`bun audit\``,
    };
  }
  return { exitCode: 0, message: 'audit passed: no critical or high advisory' };
}
