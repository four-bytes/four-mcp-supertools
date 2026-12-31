// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderEntity } from '../src/lib/entity/model';
import { describeShopwareEntity } from '../src/lib/entity/shopware-lookup';
import type { ConsoleRunner } from '../src/lib/framework/console';

const definition = `<?php
namespace Shopware\\Core\\Content\\Widget;

class WidgetDefinition extends EntityDefinition
{
    public const ENTITY_NAME = 'widget';

    public function getEntityName(): string
    {
        return self::ENTITY_NAME;
    }

    public function getEntityClass(): string
    {
        return WidgetEntity::class;
    }

    protected function defineFields(): FieldCollection
    {
        return new FieldCollection([
            (new IdField('id', 'id'))->addFlags(new PrimaryKey(), new Required()),
            new VersionField(), // the version
            (new FkField('maker_id', 'makerId', MakerDefinition::class))->addFlags(new ApiAware()),
            new ReferenceVersionField(MakerDefinition::class),
            (new JsonField('config', 'config', [new StringField('inner', 'inner')]))->addFlags(new Runtime(['id'])),
            new TranslatedField('name'),
            new ManyToOneAssociationField('maker', 'maker_id', MakerDefinition::class, 'id', false),
            new ManyToManyAssociationField('tags', TagDefinition::class, WidgetTagDefinition::class, 'widget_id', 'tag_id'),
            new TranslationsAssociationField(WidgetTranslationDefinition::class, 'widget_id'),
        ]);
    }
}
`;

const extension = (field: string, names: string): string => `<?php
namespace Invented\\${field};

use Shopware\\Core\\Content\\Widget\\WidgetDefinition;

class WidgetExtension extends EntityExtension
{
    public function extendFields(FieldCollection $collection): void
    {
        $collection->add(
            (new StringField('${field.toLowerCase()}_code', '${field.toLowerCase()}Code'))->addFlags(new ApiAware())
        );
    }

    ${names}
}
`;

const byName = extension(
  'Alpha',
  'public function getEntityName(): string { return WidgetDefinition::ENTITY_NAME; }'
);
const byClass = extension(
  'Beta',
  'public function getDefinitionClass(): string { return WidgetDefinition::class; }'
);

let root: string;
function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dal-'));
  write('composer.json', '{ "require": { "shopware/core": "*" } }');
  write('bin/console', '');
  write('vendor/shopware/core/Content/Widget/WidgetDefinition.php', definition);
  for (const [name, source] of [
    ['AlphaPlugin', byName],
    ['BetaPlugin', byClass],
  ]) {
    write(
      `custom/plugins/${name}/composer.json`,
      '{ "type": "shopware-platform-plugin", "version": "1.0.0" }'
    );
    write(`custom/plugins/${name}/src/WidgetExtension.php`, source!);
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Alpha is active, Beta is not; the list carries no paths, like a text table. */
const runner: ConsoleRunner = async () => ({
  exitCode: 0,
  stdout: JSON.stringify([
    { name: 'AlphaPlugin', active: true },
    { name: 'BetaPlugin', active: false },
  ]),
  stderr: '',
});

async function text(query: string, console?: ConsoleRunner): Promise<string> {
  const result = await describeShopwareEntity(query, {
    root,
    consolePath: console ? join(root, 'bin', 'console') : null,
    runner: console,
  });
  return result.found
    ? renderEntity(result.entity)
    : `${result.reason} | ${result.matches.join(' ')}`;
}

describe('entity_describe (Shopware DAL)', () => {
  it('shows core fields with flags and associations', async () => {
    const out = await text('widget');

    expect(out).toContain(
      'Shopware\\Core\\Content\\Widget\\WidgetDefinition  vendor/shopware/core/'
    );
    expect(out).toContain('table: widget [entity Shopware\\Core\\Content\\Widget\\WidgetEntity]');
    expect(out).toContain('id: Id [PrimaryKey, Required]');
    expect(out).toContain('versionId (version_id): Version');
    expect(out).toContain(
      'makerId (maker_id): Fk → Shopware\\Core\\Content\\Widget\\MakerDefinition [ApiAware]'
    );
    expect(out).toContain('makerVersionId: ReferenceVersion');
    expect(out).toContain("config: Json [Runtime(['id'])]");
    expect(out).not.toContain('inner');
    expect(out).toContain('name: Translated');
    expect(out).toContain('createdAt (created_at): CreatedAt');
    expect(out).toContain('maker: ManyToOne → Shopware\\Core\\Content\\Widget\\MakerDefinition');
    expect(out).toContain('tags: ManyToMany → Shopware\\Core\\Content\\Widget\\TagDefinition');
    expect(out).toContain('translations: OneToMany');
  });

  it('marks every extension field with its plugin when the state is unknown', async () => {
    const out = await text('WidgetDefinition');

    expect(out).toContain(
      'alphaCode (alpha_code): String [ApiAware, from AlphaPlugin, active state unknown]'
    );
    expect(out).toContain('from BetaPlugin, active state unknown');
  });

  it('leaves out the extension of an inactive plugin', async () => {
    const out = await text('Widget', runner);

    expect(out).toContain('alphaCode (alpha_code): String [ApiAware, from AlphaPlugin]');
    expect(out).not.toContain('betaCode');
  });

  it('offers close names for an unknown entity', async () => {
    expect(await text('widgt')).toBe('no entity "widgt" | widget');
  });
});
