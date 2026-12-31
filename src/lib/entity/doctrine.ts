// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * entity_describe for Doctrine ORM (#95): find the entity by class, short name
 * or table, ask `doctrine:mapping:describe --format=json`, and fall back to the
 * attributes when the console cannot answer.
 */

import { relative } from 'node:path';
import {
  defaultConsoleRunner,
  runConsole,
  runConsoleJson,
  type ConsoleRunner,
} from '../framework/console';
import { describeStatic, findStaticEntities, type StaticEntity } from './doctrine-static';
import { shortName, type AssociationKind, type EntityAssociation, type EntityModel } from './model';
import { PhpClasses } from './php-class';

export interface DescribeOptions {
  root: string;
  consolePath?: string | null;
  runner?: ConsoleRunner;
  timeoutMs?: number;
}

export type DescribeResult =
  { found: true; entity: EntityModel } | { found: false; reason: string; matches: string[] };

type Raw = Record<string, unknown>;
const object = (value: unknown): Raw => (value && typeof value === 'object' ? (value as Raw) : {});
const list = (value: unknown): unknown[] => Object.values(object(value));

/** Doctrine 2 sends the kind as a number, Doctrine 3 only what the mapping holds. */
function associationKind(raw: Raw): AssociationKind {
  const byNumber: Record<number, AssociationKind> = {
    1: 'OneToOne',
    2: 'ManyToOne',
    4: 'OneToMany',
    8: 'ManyToMany',
  };
  if (typeof raw.type === 'number' && byNumber[raw.type]) return byNumber[raw.type]!;
  if ('joinTable' in raw && raw.joinTable) return 'ManyToMany';
  const joins = list(raw.joinColumns);
  if (joins.length) return joins.some((join) => object(join).unique) ? 'OneToOne' : 'ManyToOne';
  return 'indexBy' in raw || 'orderBy' in raw ? 'ToMany' : 'OneToOne';
}

export function fromConsoleJson(data: unknown): EntityModel {
  const raw = object(data);
  const table = object(raw.table);
  const identifier = list(raw.identifier).map(String);

  const associations = Object.entries(object(raw.associationMappings)).map(
    ([name, entry]): EntityAssociation => {
      const link = object(entry);
      const other = link.mappedBy ?? link.inversedBy;
      return {
        name,
        kind: associationKind(link),
        target: String(link.targetEntity),
        owning: !link.mappedBy,
        ...(other ? { other: String(other) } : {}),
        flags: [
          ...(identifier.includes(name) ? ['id'] : []),
          ...list(link.joinColumns).flatMap((join) => [
            `column ${String(object(join).name)}`,
            ...(object(join).nullable === false ? ['not null'] : []),
          ]),
          ...(link.orphanRemoval ? ['orphanRemoval'] : []),
        ],
      };
    }
  );

  return {
    class: String(raw.name),
    ...(table.name ? { table: String(table.name) } : {}),
    ...(raw.customRepositoryClassName ? { repository: String(raw.customRepositoryClassName) } : {}),
    flags: [
      ...(raw.isMappedSuperclass ? ['mapped superclass'] : []),
      ...(raw.isEmbeddedClass ? ['embeddable'] : []),
      ...(raw.isReadOnly ? ['read only'] : []),
    ],
    fields: Object.entries(object(raw.fieldMappings)).map(([name, entry]) => {
      const field = object(entry);
      return {
        name,
        ...(field.columnName ? { column: String(field.columnName) } : {}),
        type: String(field.type),
        flags: [
          ...(identifier.includes(name) ? ['id'] : []),
          // 5 is ClassMetadata::GENERATOR_TYPE_NONE.
          ...(identifier.includes(name) && raw.generatorType && raw.generatorType !== 5
            ? ['generated']
            : []),
          ...(['length', 'precision', 'scale'] as const).flatMap((key) =>
            field[key] ? [`${key} ${String(field[key])}`] : []
          ),
          ...(field.nullable ? ['nullable'] : []),
          ...(field.unique ? ['unique'] : []),
        ],
      };
    }),
    associations,
    indexes: (['indexes', 'uniqueConstraints'] as const).flatMap((key) =>
      Object.entries(object(table[key])).map(([name, entry]) => ({
        ...(/^\d+$/.test(name) ? {} : { name }),
        columns: list(object(entry).columns ?? object(entry).fields).map(String),
        unique: key === 'uniqueConstraints',
      }))
    ),
    source: 'runtime',
    notes: [],
  };
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const change = row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, change));
    }
    row = next;
  }
  return row[b.length]!;
}

function closest(query: string, classes: string[]): string[] {
  const wanted = shortName(query).toLowerCase();
  return classes
    .map((name) => {
      const short = shortName(name).toLowerCase();
      return { name, score: short.includes(wanted) ? 0 : distance(wanted, short) };
    })
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, 5)
    .map((entry) => entry.name);
}

/** The classes a query names: the full class wins over the short name and the table. */
function select(query: string, classes: string[], statics: StaticEntity[]): string[] {
  const wanted = query.replace(/^\\/, '').toLowerCase();
  const full = classes.filter((name) => name.toLowerCase() === wanted);
  if (full.length) return full;
  return classes.filter(
    (name) =>
      shortName(name).toLowerCase() === wanted ||
      statics.find((entity) => entity.class === name)?.table?.toLowerCase() === wanted
  );
}

/** The telling lines of a console error: Symfony puts the command synopsis after them. */
function cause(failure: { reason: string; message: string }): string {
  const lines = failure.message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^In .+ line \d+:$/.test(line) && !/^doctrine:[\w:]+ \[/.test(line));
  return `${failure.reason}: ${lines.slice(0, 2).join(' ')}`;
}

export async function describeDoctrineEntity(
  query: string,
  options: DescribeOptions
): Promise<DescribeResult> {
  const classes = new PhpClasses(options.root);
  try {
    return await describeWith(classes, query, options);
  } finally {
    classes.release();
  }
}

async function describeWith(
  classes: PhpClasses,
  query: string,
  options: DescribeOptions
): Promise<DescribeResult> {
  const statics = await findStaticEntities(classes);
  const unparsed = [...classes.broken].map(
    (path) => `${relative(options.root, path)} has a PHP syntax error`
  );
  // `mapping:info` exits 1 as soon as one mapping is faulty, but still lists them all.
  let listing = '';
  const consoleOptions = { runner: options.runner, timeoutMs: options.timeoutMs };
  const info = await runConsole(options.consolePath ?? null, ['doctrine:mapping:info'], {
    ...consoleOptions,
    runner: async (cmd, opts) => {
      const result = await (options.runner ?? defaultConsoleRunner)(cmd, opts);
      listing = result.stdout;
      return result;
    },
  });
  const mapped = [...listing.matchAll(/\[(?:OK|FAIL)\]\s+([\p{L}\p{N}_\\]+)/gu)].map(
    (match) => match[1]!
  );
  let why = info.ok ? '' : cause(info);

  const names = [...new Set([...mapped, ...statics.map((entity) => entity.class)])];
  const matches = select(query, names, statics);
  if (matches.length !== 1) {
    const notes = [...(why ? [`console: ${why}`] : []), ...unparsed];
    const reason = matches.length
      ? `"${query}" names more than one entity`
      : `no entity "${query}"${notes.length ? ` (${notes.join('; ')})` : ''}`;
    return { found: false, reason, matches: matches.length ? matches : closest(query, names) };
  }

  const name = matches[0]!;
  const fromSource = statics.find((entity) => entity.class === name);
  const attributes = fromSource ? await describeStatic(classes, fromSource) : null;

  if (info.ok || mapped.includes(name)) {
    const described = await runConsoleJson(
      options.consolePath ?? null,
      ['doctrine:mapping:describe', name],
      consoleOptions
    );
    if (described.ok) {
      const entity = fromConsoleJson(described.data);
      // Doctrine 3 does not say which kind of to-many the inverse side is.
      for (const link of entity.associations) {
        const written = attributes?.associations.find((other) => other.name === link.name);
        if (written) link.kind = written.kind;
      }
      if (attributes?.location) entity.location = attributes.location;
      return { found: true, entity };
    }
    why = cause(described);
  }

  if (!attributes) {
    const reason = `${name} has no attribute mapping (console: ${why})`;
    return { found: false, reason, matches: [] };
  }
  attributes.notes.push(`console: ${why}`, ...unparsed);
  return { found: true, entity: attributes };
}
