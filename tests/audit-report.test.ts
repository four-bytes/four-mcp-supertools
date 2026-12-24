// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, expect, it } from 'bun:test';
import { evaluateAudit } from '../scripts/lib/audit-report';

const report = (severity: string): string => JSON.stringify({ somepkg: [{ severity }] });

describe('evaluateAudit', () => {
  it('passes a clean report and one with only minor findings', () => {
    expect(evaluateAudit(0, '{}', '').exitCode).toBe(0);
    expect(evaluateAudit(1, report('moderate'), '').exitCode).toBe(0);
    expect(evaluateAudit(1, report('low'), '').exitCode).toBe(0);
  });

  it('fails on critical, high and unknown severities', () => {
    for (const severity of ['critical', 'high', 'something-new']) {
      const verdict = evaluateAudit(1, report(severity), '');
      expect(verdict.exitCode).toBe(1);
      expect(verdict.message).toContain('somepkg');
    }
  });

  it('never passes when there is no report', () => {
    const offline = evaluateAudit(1, '', 'ConnectionRefused: audit request failed\n');
    expect(offline.exitCode).toBe(75);
    expect(offline.message).toContain('SKIPPED');
    expect(offline.message).toContain('ConnectionRefused');
    const banner = '\u001b[1mbun audit \u001b[0m\u001b[2mv1.3.14\u001b[0m\n';
    expect(evaluateAudit(1, '', banner).message).toContain('(bun audit exit 1)');
    expect(evaluateAudit(null, '{}', '').exitCode).toBe(75);
    expect(evaluateAudit(1, '{}', '').exitCode).toBe(75);
    expect(evaluateAudit(0, '<html>', '').exitCode).toBe(75);
  });
});
