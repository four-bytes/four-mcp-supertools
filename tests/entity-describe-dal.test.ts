// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const byNameMethod =
  'public function getEntityName(): string { return WidgetDefinition::ENTITY_NAME; }';
const byName = extension('Alpha', byNameMethod);
const CORE = { 'Shopware\\Core\\': 'vendor/shopware/core/' };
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

const dal = (name: string, body: string): string =>
  `<?php\nnamespace Invented\\More;\n\nuse Shopware\\Core\\Content\\Widget\\WidgetDefinition;\n\nclass ${name}\n{\n${body}\n}\n`;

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
    expect(out).toContain('makerVersionId (maker_version_id): ReferenceVersion');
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

describe('entity_describe (Shopware DAL, further sources)', () => {
  beforeAll(() => {
    write(
      'src/BulkExtension.php',
      dal(
        'BulkExtension extends BulkEntityExtension',
        `public function collect(): \\Generator {
          yield WidgetDefinition::ENTITY_NAME => [new StringField('bulk_code', 'bulkCode')];
          yield 'other' => [new StringField('foreign', 'foreign')];
        }`
      )
    );
    write(
      'src/ConstantExtension.php',
      dal(
        'ConstantExtension extends EntityExtension',
        `private const TARGET = 'widget';
        private const LINK = 'linked';
        public function extendFields(FieldCollection $c): void {
          $c->add(new OneToManyAssociationField(self::LINK . 'Items', Item::class, 'widget_id'));
          if (Feature::isActive('x')) { $c->add(new BoolField('flagged', 'flagged')); }
        }
        public function getEntityName(): string { return self::TARGET; }`
      )
    );
    // A plugin that composer installed, outside custom/plugins.
    write(
      'vendor/composer/installed.json',
      JSON.stringify({
        packages: [
          {
            type: 'shopware-platform-plugin',
            'install-path': '../invented/gamma',
            autoload: { 'psr-4': { 'Invented\\Gamma\\': 'src/' } },
            extra: { 'shopware-plugin-class': 'Invented\\Gamma\\GammaPlugin' },
          },
        ],
      })
    );
    write('vendor/invented/gamma/src/WidgetExtension.php', extension('Gamma', byNameMethod));
    write(
      'src/WidgetLinkDefinition.php',
      dal(
        'WidgetLinkDefinition extends MappingEntityDefinition',
        `public function getEntityName(): string { return 'widget' . '_link'; }
        protected function defineFields(): FieldCollection {
          return new FieldCollection([new FkField('widget_id', 'widgetId', WidgetDefinition::class)]);
        }`
      )
    );
    write(
      'src/WidgetTextDefinition.php',
      dal(
        'WidgetTextDefinition extends EntityTranslationDefinition',
        `public function getEntityName(): string { return 'widget_text'; }
        public function getParentDefinitionClass(): string { return WidgetDefinition::class; }
        protected function defineFields(): FieldCollection {
          return new FieldCollection([new StringField('label', 'label')]);
        }`
      )
    );
    write(
      'src/BrokenDefinition.php',
      `<?php\nclass BrokenDefinition { public function getEntityName(): string { return 'broken'; }\n function defineFields( { `
    );
  });

  it('reads bulk extensions, constants and composer plugins', async () => {
    const out = await text('widget');

    expect(out).toContain('bulkCode (bulk_code): String [from project]');
    expect(out).not.toContain('foreign');
    expect(out).toContain('linkedItems: OneToMany → Invented\\More\\Item');
    expect(out).toContain('flagged: Bool [conditional, from project]');
    expect(out).toContain('from GammaPlugin, active state unknown');
  });

  it('adds no timestamps to a mapping, and the keys to a translation', async () => {
    const mapping = await text('widget_link');
    expect(mapping).toContain('widgetId (widget_id): Fk');
    expect(mapping).not.toContain('createdAt');

    // The parent is found through the autoload map of an installed package.
    write('composer.json', JSON.stringify({ autoload: { 'psr-4': CORE } }));
    const translation = await text('widget_text');
    expect(translation).toContain('widgetId (widget_id): Fk →');
    expect(translation).toContain('widgetVersionId (widget_version_id): ReferenceVersion');
    expect(translation).toContain('languageId (language_id): Fk → language');
    expect(translation).toContain('widget: ManyToOne →');
  });

  it('finds a plugin once that is also installed as a package', async () => {
    const source = dal(
      'TwiceDefinition extends EntityDefinition',
      `public function getEntityName(): string { return 'twice'; }
      public function defaultFields(): array { return []; }
      protected function defineFields(): FieldCollection { return new FieldCollection([]); }`
    );
    write('custom/plugins/AlphaPlugin/src/TwiceDefinition.php', source);
    write('vendor/invented/gamma/src/TwiceDefinition.php', source);
    // Another version of a plugin that lies in custom/, installed as a package too.
    const installed = JSON.parse(
      readFileSync(join(root, 'vendor/composer/installed.json'), 'utf8')
    );
    installed.packages.push({
      type: 'shopware-platform-plugin',
      'install-path': '../invented/alpha',
      extra: { 'shopware-plugin-class': 'Invented\\Alpha\\AlphaPlugin' },
    });
    write('vendor/composer/installed.json', JSON.stringify(installed));
    write('vendor/invented/alpha/src/TwiceDefinition.php', source.replace('More', 'Older'));

    const out = await text('twice');

    expect(out).toContain('custom/plugins/AlphaPlugin/src/TwiceDefinition.php');
    expect(out).not.toContain('createdAt');
  });

  it('reads a linked plugin once, whether it is found by the link or the package', async () => {
    write('packages/delta/src/WidgetExtension.php', extension('Delta', byNameMethod));
    symlinkSync(join(root, 'packages/delta'), join(root, 'custom/plugins/DeltaPlugin'));
    symlinkSync(join(root, 'packages/delta'), join(root, 'vendor/invented/delta'));
    const installed = JSON.parse(
      readFileSync(join(root, 'vendor/composer/installed.json'), 'utf8')
    );
    installed.packages.push({
      type: 'shopware-platform-plugin',
      'install-path': '../invented/delta',
      extra: { 'shopware-plugin-class': 'Invented\\Delta\\DeltaPlugin' },
    });
    write('vendor/composer/installed.json', JSON.stringify(installed));

    const out = await text('widget');

    expect(out.match(/deltaCode/g)).toHaveLength(1);
  });

  it('answers for a file that does not parse, and says so', async () => {
    const out = await text('broken');

    expect(out).toContain('syntax error');
  });
});
