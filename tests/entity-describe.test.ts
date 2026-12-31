// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeDoctrineEntity, fromConsoleJson } from '../src/lib/entity/doctrine';
import { renderEntity } from '../src/lib/entity/model';
import type { ConsoleRunner } from '../src/lib/framework/console';

const root = join(import.meta.dir, 'fixtures', 'doctrine-entity');
const consolePath = join(root, 'bin', 'console');

/** The shape of `doctrine:mapping:describe --format=json`, Doctrine 3. */
const DESCRIBED = {
  name: 'App\\Entity\\Order',
  customRepositoryClassName: 'App\\Repository\\OrderRepository',
  identifier: ['id'],
  table: {
    name: 'shop_order',
    indexes: { idx_state: { columns: ['state'] } },
  },
  fieldMappings: {
    id: { type: 'integer', columnName: 'id' },
    number: { type: 'string', columnName: 'number', length: 32, unique: true },
    createdAt: { type: 'datetime_immutable', columnName: 'created_at' },
  },
  associationMappings: {
    customer: {
      targetEntity: 'App\\Entity\\Customer',
      inversedBy: 'orders',
      joinColumns: [{ name: 'customer_id', nullable: false }],
    },
    lines: { targetEntity: 'App\\Entity\\Line', mappedBy: 'order', indexBy: null },
  },
};

const runner =
  (describeExit = 0): ConsoleRunner =>
  async (cmd) => {
    if (cmd[1] === 'doctrine:mapping:info') {
      return {
        exitCode: 0,
        stdout:
          ' Found 2 mapped entities:\n [OK]   App\\Entity\\Order\n [OK]   App\\Entity\\Customer\n',
        stderr: '',
      };
    }
    return describeExit
      ? { exitCode: describeExit, stdout: '', stderr: 'The "--format" option does not exist.' }
      : { exitCode: 0, stdout: JSON.stringify(DESCRIBED), stderr: '' };
  };

async function text(query: string, options: { runner?: ConsoleRunner } = {}): Promise<string> {
  const result = await describeDoctrineEntity(query, {
    root,
    consolePath: options.runner ? consolePath : null,
    ...options,
  });
  if (!result.found) return `${result.reason} | ${result.matches.join(' ')}`;
  return renderEntity(result.entity);
}

describe('entity_describe (Doctrine)', () => {
  it('reads attributes without a console and says it is incomplete', async () => {
    const out = await text('Order');

    expect(out).toContain('App\\Entity\\Order  src/Entity/Order.php:13');
    expect(out).toContain('table: shop_order');
    expect(out).toContain('repository: App\\Repository\\OrderRepository');
    expect(out).toContain('id: integer [id, generated]');
    expect(out).toContain('number: string [length 32, unique]');
    expect(out).toContain('state: string [nullable]');
    expect(out).toContain('createdAt (created_at): datetime_immutable');
    expect(out).toContain('paid: boolean');
    expect(out).not.toContain('notMapped');
    expect(out).toContain(
      'customer: ManyToOne → App\\Entity\\Customer (owning, inversedBy orders) [not null]'
    );
    expect(out).toContain(
      'lines: OneToMany → App\\Entity\\Line (inverse, mappedBy order) [orphanRemoval]'
    );
    expect(out).toContain('idx_state: state');
    expect(out).toContain('unique uniq_number: number');
    expect(out).toContain('source: static, incomplete');
  });

  it('finds an entity by table name and by class', async () => {
    expect(await text('shop_order')).toStartWith('App\\Entity\\Order');
    expect(await text('\\App\\Entity\\Customer')).toStartWith('App\\Entity\\Customer');
  });

  it('offers the closest names for an unknown entity', async () => {
    const out = await text('Ordr');

    expect(out).toContain('no entity "Ordr"');
    expect(out.split('| ')[1]).toStartWith('App\\Entity\\Order');
  });

  it('prefers the console and takes the kind of a to-many from the attribute', async () => {
    const out = await text('Order', { runner: runner() });

    expect(out).toContain('source: runtime');
    expect(out).not.toContain('incomplete');
    expect(out).toContain('src/Entity/Order.php:13');
    expect(out).toContain('[column customer_id, not null]');
    expect(out).toContain('lines: OneToMany');
    expect(out).toContain('createdAt (created_at)');
  });

  it('falls back to the attributes when describe fails, and says why', async () => {
    const out = await text('Order', { runner: runner(1) });

    expect(out).toContain('source: static, incomplete');
    expect(out).toContain('--format');
  });

  it('knows the kind numbers of Doctrine 2 and the shapes of Doctrine 3', () => {
    const entity = fromConsoleJson({
      name: 'A',
      associationMappings: {
        old: { type: 8, targetEntity: 'B' },
        tags: { targetEntity: 'B', joinTable: { name: 'a_b' } },
        profile: { targetEntity: 'B', joinColumns: [{ name: 'p', unique: true }] },
        items: { targetEntity: 'B', mappedBy: 'a', orderBy: [] },
      },
    });

    expect(entity.associations.map((link) => link.kind)).toEqual([
      'ManyToMany',
      'ManyToMany',
      'OneToOne',
      'ToMany',
    ]);
  });
});

/** A throwaway project: `files` maps a path to its content. */
async function inProject(
  files: Record<string, string>,
  query: string,
  console?: ConsoleRunner
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'entity-'));
  try {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'console'), '');
    const composer = JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } });
    for (const [path, content] of Object.entries({ 'composer.json': composer, ...files })) {
      writeFileSync(join(dir, path), content);
    }
    const result = await describeDoctrineEntity(query, {
      root: dir,
      consolePath: console ? join(dir, 'bin', 'console') : null,
      runner: console,
    });
    return result.found
      ? renderEntity(result.entity)
      : `${result.reason} | ${result.matches.join(' ')}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NODE = `<?php
namespace App;
use Doctrine\\DBAL\\Types\\Types;
use Doctrine\\ORM\\Mapping as ORM;
#[ORM\\Entity]
#[ORM\\Index(columns: ['a', // first
  'b'])]
class Node {
  #[ORM\\Column(type: Types::DATETIME_MUTABLE)] private $at;
  #[ORM\\ManyToOne] private ?self $parent = null;
}`;

describe('entity_describe (Doctrine, difficult input)', () => {
  it('reads comments in arrays, mutable type constants and self targets', async () => {
    const out = await inProject({ 'src/Node.php': NODE }, 'Node');

    expect(out).toContain('(unnamed): a, b');
    expect(out).toContain('at: datetime\n');
    expect(out).toContain('parent: ManyToOne → App\\Node');
  });

  it('survives a broken composer.json and names a file that does not parse', async () => {
    expect(await inProject({ 'composer.json': '{ broken' }, 'Node')).toContain('no entity');
    const out = await inProject(
      {
        'src/Node.php': NODE,
        'src/Bad.php': '<?php use Doctrine\\ORM\\Mapping as ORM; #[ORM\\Entity] class {',
      },
      'Nod'
    );
    expect(out).toContain('src/Bad.php has a PHP syntax error');
  });

  it('still asks describe when one mapping is faulty, and reports the real error', async () => {
    const faulty =
      (describeExit: number): ConsoleRunner =>
      async (cmd) =>
        cmd[1] === 'doctrine:mapping:info'
          ? { exitCode: 1, stdout: ' [OK]   App\\Xml\n [FAIL] App\\Other\n', stderr: '' }
          : {
              exitCode: describeExit,
              stdout: JSON.stringify({
                name: 'App\\Xml',
                identifier: ['id'],
                generatorType: 4,
                fieldMappings: { id: { type: 'integer' } },
              }),
              stderr:
                'In Thing.php line 9:\n\n  Unknown column type "x"\n\n\ndoctrine:mapping:describe [--em EM] <entityName>\n',
            };

    expect(await inProject({}, 'Xml', faulty(0))).toContain('id: integer [id, generated]');
    const failed = await inProject({}, 'Xml', faulty(1));
    expect(failed).toContain('Unknown column type');
    expect(failed).not.toContain('[--em');
  });
});
