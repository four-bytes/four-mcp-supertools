// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Doctrine entities read from their `#[ORM\…]` attributes, without PHP (#95).
 * Parent classes and traits are followed as far as composer's PSR-4 maps reach.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { childByType, nodeText, walkNodes } from '../php-parser';
import { shortName, type AssociationKind, type EntityModel } from './model';
import { children, resolveName, type ClassFile, type PhpClasses } from './php-class';

export interface StaticEntity {
  class: string;
  table?: string;
  file: string;
  line: number;
}

const ASSOCIATIONS = new Set(['ManyToOne', 'OneToOne', 'OneToMany', 'ManyToMany']);
const SCALAR_TYPES: Record<string, string> = {
  string: 'string',
  int: 'integer',
  bool: 'boolean',
  float: 'float',
  array: 'json',
  DateTime: 'datetime',
  DateTimeImmutable: 'datetime_immutable',
};

type Value = string | boolean | Value[];
interface Attribute {
  name: string;
  args: Map<string, Value>;
}

function walkPhp(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['vendor', 'node_modules', 'var'].includes(entry.name)) walkPhp(full, out);
    } else if (entry.name.endsWith('.php')) {
      out.push(full);
    }
  }
}

function value(file: ClassFile, node: Node): Value {
  if (node.type === 'string' || node.type === 'encapsed_string') {
    return nodeText(file.source, node).slice(1, -1);
  }
  if (node.type === 'boolean') return nodeText(file.source, node).toLowerCase() === 'true';
  if (node.type === 'array_creation_expression') {
    return children(node).map((element) => value(file, children(element).at(-1)!));
  }
  if (node.type === 'object_creation_expression') {
    // `new ORM\Index(columns: [...], name: '...')` inside #[ORM\Table]
    const args = argumentMap(file, childByType(node, 'arguments'));
    return [String(args.get('name') ?? ''), ...[args.get('columns') ?? []].flat().map(String)];
  }
  return nodeText(file.source, node);
}

function argumentMap(file: ClassFile, list: Node | null): Map<string, Value> {
  const args = new Map<string, Value>();
  if (!list) return args;
  children(list).forEach((argument, position) => {
    if (argument.type !== 'argument') return;
    const name = argument.childForFieldName('name');
    const expression = children(argument).at(-1)!;
    args.set(name ? nodeText(file.source, name) : String(position), value(file, expression));
  });
  return args;
}

/** The ORM attributes of a declaration, by their short name. */
function attributes(file: ClassFile, declaration: Node): Attribute[] {
  const list = declaration.childForFieldName('attributes');
  if (!list) return [];
  const out: Attribute[] = [];
  walkNodes(list, (node) => {
    if (node.type !== 'attribute') return;
    const name = children(node)[0];
    if (!name) return;
    const fqcn = resolveName(file, nodeText(file.source, name));
    if (!fqcn.startsWith('Doctrine\\ORM\\Mapping\\')) return;
    out.push({
      name: shortName(fqcn),
      args: argumentMap(file, node.childForFieldName('parameters')),
    });
  });
  return out;
}

const flag = (args: Map<string, Value>, key: string): string[] =>
  args.has(key) && args.get(key) !== false
    ? [args.get(key) === true ? key : `${key} ${String(args.get(key))}`]
    : [];

function addProperty(
  model: EntityModel,
  file: ClassFile,
  declaration: Node,
  variable: Node,
  attrs: Attribute[]
): void {
  const name = nodeText(file.source, variable).replace(/^\$/, '');
  const typeNode = declaration.childForFieldName('type');
  const phpType = typeNode
    ? nodeText(file.source, typeNode).replace(/^\?|\|null$|^null\|/, '')
    : '';
  const link = attrs.find((attr) => ASSOCIATIONS.has(attr.name));

  if (link) {
    const mappedBy = link.args.get('mappedBy');
    const other = mappedBy ?? link.args.get('inversedBy');
    const target = link.args.get('targetEntity');
    const join = attrs.find((attr) => attr.name === 'JoinColumn')?.args;
    model.associations.push({
      name,
      kind: link.name as AssociationKind,
      target: resolveName(file, String(target ?? phpType)),
      owning: mappedBy === undefined && link.name !== 'OneToMany',
      ...(other === undefined ? {} : { other: String(other) }),
      flags: [
        ...(attrs.some((attr) => attr.name === 'Id') ? ['id'] : []),
        ...(join?.has('name') ? [`column ${String(join.get('name'))}`] : []),
        ...(join?.get('nullable') === false ? ['not null'] : []),
        ...flag(link.args, 'orphanRemoval'),
      ],
    });
    return;
  }

  const column = attrs.find((attr) => attr.name === 'Column');
  const embedded = attrs.find((attr) => attr.name === 'Embedded');
  if (embedded) {
    const target = resolveName(file, String(embedded.args.get('class') ?? phpType));
    model.fields.push({ name, type: `embedded ${target}`, flags: [] });
    return;
  }
  if (!column && !attrs.some((attr) => attr.name === 'Id')) return;

  const args = column?.args ?? new Map<string, Value>();
  const type = args.get('type');
  model.fields.push({
    name,
    ...(args.has('name') ? { column: String(args.get('name')) } : {}),
    // A `Types::STRING` constant reads as its lower-case name; only the
    // immutable variants keep their suffix.
    type: type
      ? String(type)
          .replace(/^.*::/, '')
          .replace(/_MUTABLE$/, '')
          .toLowerCase()
      : (SCALAR_TYPES[phpType.replace(/^\\/, '')] ?? (phpType || undefined)),
    flags: [
      ...(attrs.some((attr) => attr.name === 'Id') ? ['id'] : []),
      ...(attrs.some((attr) => attr.name === 'GeneratedValue') ? ['generated'] : []),
      ...flag(args, 'length'),
      ...flag(args, 'precision'),
      ...flag(args, 'scale'),
      ...flag(args, 'nullable'),
      ...flag(args, 'unique'),
    ],
  });
}

async function addMembers(
  model: EntityModel,
  classes: PhpClasses,
  file: ClassFile,
  seen: Set<string>
): Promise<void> {
  seen.add(file.fqcn);
  const inherited: string[] = [];
  const parent = childByType(file.node, 'base_clause');
  if (parent) inherited.push(...children(parent).map((node) => nodeText(file.source, node)));

  for (const member of children(file.node.childForFieldName('body') ?? file.node)) {
    if (member.type === 'use_declaration') {
      inherited.push(...children(member).map((node) => nodeText(file.source, node)));
    } else if (member.type === 'property_declaration') {
      const attrs = attributes(file, member);
      for (const element of children(member)) {
        if (element.type !== 'property_element') continue;
        const variable = element.childForFieldName('name');
        if (variable) addProperty(model, file, member, variable, attrs);
      }
    } else if (member.type === 'method_declaration') {
      walkNodes(member, (node) => {
        if (node.type !== 'property_promotion_parameter') return;
        const variable = node.childForFieldName('name');
        if (variable) addProperty(model, file, node, variable, attributes(file, node));
      });
    }
  }

  for (const written of inherited) {
    const fqcn = resolveName(file, written);
    if (seen.has(fqcn)) continue;
    const path = classes.pathOf(fqcn);
    const next = path ? await classes.read(path) : null;
    if (next) await addMembers(model, classes, next, seen);
    else model.notes.push(`${fqcn} is not in the project's PSR-4 paths and was not read`);
  }
}

/** Every class below the PSR-4 paths that is marked as an entity. */
export async function findStaticEntities(classes: PhpClasses): Promise<StaticEntity[]> {
  const files: string[] = [];
  for (const [, dir] of classes.psr4) walkPhp(join(classes.root, dir), files);

  const entities: StaticEntity[] = [];
  for (const path of new Set(files)) {
    if (!/ORM\\(Entity|MappedSuperclass|Embeddable)|Mapping\\/.test(readFileSync(path, 'utf8')))
      continue;
    const file = await classes.read(path);
    const attrs = file ? attributes(file, file.node) : [];
    if (attrs.some((a) => ['Entity', 'MappedSuperclass', 'Embeddable'].includes(a.name))) {
      const table = attrs.find((attr) => attr.name === 'Table')?.args.get('name');
      entities.push({
        class: file!.fqcn,
        ...(table === undefined ? {} : { table: String(table) }),
        file: path,
        // The declaration starts at its attributes; the name is on the class line.
        line: file!.node.childForFieldName('name')!.startPosition.row + 1,
      });
    }
    classes.release();
  }
  return entities.sort((a, b) => a.class.localeCompare(b.class));
}

export async function describeStatic(
  classes: PhpClasses,
  entity: StaticEntity
): Promise<EntityModel> {
  const file = (await classes.read(entity.file))!;
  const attrs = attributes(file, file.node);
  const repository = attrs.find((attr) => attr.name === 'Entity')?.args.get('repositoryClass');
  const table = attrs.find((attr) => attr.name === 'Table')?.args;
  const model: EntityModel = {
    class: entity.class,
    ...(entity.table === undefined ? {} : { table: entity.table }),
    ...(repository === undefined ? {} : { repository: resolveName(file, String(repository)) }),
    flags: attrs.flatMap((a) =>
      a.name === 'MappedSuperclass'
        ? ['mapped superclass']
        : a.name === 'Embeddable'
          ? ['embeddable']
          : []
    ),
    fields: [],
    associations: [],
    indexes: [],
    location: `${relative(classes.root, entity.file)}:${entity.line}`,
    source: 'static',
    notes: ['read from attributes only: no XML/YAML mapping, naming defaults or runtime changes'],
  };

  for (const attr of attrs) {
    if (attr.name !== 'Index' && attr.name !== 'UniqueConstraint') continue;
    const name = attr.args.get('name');
    model.indexes.push({
      ...(name === undefined ? {} : { name: String(name) }),
      columns: [attr.args.get('columns') ?? attr.args.get('fields') ?? []].flat().map(String),
      unique: attr.name === 'UniqueConstraint',
    });
  }
  for (const [key, unique] of [
    ['indexes', false],
    ['uniqueConstraints', true],
  ] as const) {
    for (const entry of [table?.get(key) ?? []].flat()) {
      const [name, ...columns] = [entry].flat().map(String);
      model.indexes.push({ ...(name ? { name } : {}), columns, unique });
    }
  }

  await addMembers(model, classes, file, new Set());
  return model;
}
