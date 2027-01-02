// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromMissingPackage, unresolvedPackages } from '../src/lib/php-missing-packages';

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project(composer: object, installed: string[] = []): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'php-missing-')));
  made.push(dir);
  writeFileSync(join(dir, 'composer.json'), JSON.stringify(composer));
  for (const path of installed) mkdirSync(join(dir, path), { recursive: true });
  return dir;
}

const MODULE = {
  require: { php: '*', 'magento/framework': '*', 'psr/log-implementation': '*' },
  autoload: { 'psr-4': { 'Ex\\': 'src/' }, classmap: ['lib/'] },
};

const undefinedType = (type: string, code = 'P1009') => ({
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  severity: 1 as const,
  code,
  message: `Undefined type '${type}'.`,
});

const look = (dir: string, file = 'src/A.php') => unresolvedPackages(join(dir, file), dir);

describe('missing PHP packages (#218)', () => {
  test('leaves out types of the missing framework and what it brings, nothing else', () => {
    const found = look(project(MODULE, ['vendor/psr']))!;
    expect(found.missing).toEqual(['magento/framework']);
    const left = (type: string) => fromMissingPackage(undefinedType(type), found);
    expect(left('Magento\\Catalog\\Model\\Product')).toBe(true);
    expect(left('Symfony\\Component\\Console\\Command')).toBe(true);
    expect(left('Psr\\Log\\Typo')).toBe(false);
    expect(left('Ex\\Typo')).toBe(false);
    expect(left('App\\Servce')).toBe(false);
    expect(fromMissingPackage(undefinedType('Magento\\A', 'P1013'), found)).toBe(false);
  });

  test('nothing is left out while the framework is installed, here or further up', () => {
    expect(look(project(MODULE, ['vendor/magento']))).toBeNull();
    expect(look(project({ require: { 'laravel/pint': '*' } }, ['vendor/illuminate']))).toBeNull();
    expect(
      look(project({ ...MODULE, config: { 'vendor-dir': 'deps' } }, ['deps/magento']))
    ).toBeNull();
    const mono = project({ require: {} }, ['vendor/symfony', 'packages/a']);
    writeFileSync(
      join(mono, 'packages/a/composer.json'),
      JSON.stringify({ require: { 'symfony/console': '*' } })
    );
    expect(look(mono, 'packages/a/src/A.php')).toBeNull();
    expect(
      look(project({ require: { 'psr/log-implementation': '*' } }, ['vendor/psr']))
    ).toBeNull();
    const broken = project({});
    writeFileSync(join(broken, 'composer.json'), 'null');
    expect(look(broken)).toBeNull();
  });
});
