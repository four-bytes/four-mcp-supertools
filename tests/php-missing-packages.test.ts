// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromMissingPackage, unresolvedPackages } from '../src/lib/php-missing-packages';

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project(installed: boolean): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'php-missing-')));
  made.push(dir);
  writeFileSync(
    join(dir, 'composer.json'),
    JSON.stringify({
      require: { php: '*', 'acme/framework': '*' },
      autoload: { 'psr-4': { 'Ex\\': 'src/' } },
    })
  );
  if (installed) mkdirSync(join(dir, 'vendor/acme/framework'), { recursive: true });
  return dir;
}

const undefinedType = (type: string, code = 'P1009') => ({
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  severity: 1 as const,
  code,
  message: `Undefined type '${type}'.`,
});

describe('missing PHP packages (#218)', () => {
  test('leaves out foreign types only, and only while a package is missing', () => {
    const dir = project(false);
    const found = unresolvedPackages(join(dir, 'src/A.php'), dir);
    expect(found).toEqual({ missing: ['acme/framework'], own: ['Ex\\'] });
    expect(fromMissingPackage(undefinedType('Acme\\Helper'), found!)).toBe(true);
    expect(fromMissingPackage(undefinedType('Ex\\Typo'), found!)).toBe(false);
    expect(fromMissingPackage(undefinedType('Strin'), found!)).toBe(false);
    expect(fromMissingPackage(undefinedType('Acme\\Helper', 'P1013'), found!)).toBe(false);

    const complete = project(true);
    expect(unresolvedPackages(join(complete, 'src/A.php'), complete)).toBeNull();
  });
});
