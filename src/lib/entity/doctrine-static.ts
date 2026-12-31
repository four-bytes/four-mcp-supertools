// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Doctrine entities read from their `#[ORM\…]` attributes, without PHP (#95).
 * Parent classes and traits are followed as far as composer's PSR-4 maps reach.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { childByType, namedChildren, nodeText, parsePhp, walkNodes } from '../php-parser';
import { shortName, type AssociationKind, type EntityModel } from './model';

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

interface ClassFile {
  fqcn: string;
  node: Node;
  source: string;
  uses: Map<string, string>;
  namespace: string;
}

function walkPhp(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'vendor' && entry.name !== 'node_modules') walkPhp(full, out);
    } else if (entry.name.endsWith('.php')) {
      out.push(full);
    }
  }
}

function psr4(root: string): [string, string][] {
  const file = join(root, 'composer.json');
  if (!existsSync(file)) return [];
  const json = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    { 'psr-4'?: Record<string, string | string[]> } | undefined
  >;
  return ['autoload', 'autoload-dev'].flatMap((key) =>
    Object.entries(json[key]?.['psr-4'] ?? {}).flatMap(([prefix, dirs]) =>
      [dirs].flat().map((dir): [string, string] => [prefix, dir])
    )
  );
}

function classPath(root: string, fqcn: string): string | null {
  for (const [prefix, dir] of psr4(root)) {
    if (!fqcn.startsWith(prefix)) continue;
    const file = join(root, dir, `${fqcn.slice(prefix.length).replaceAll('\\', '/')}.php`);
    if (existsSync(file)) return file;
  }
  return null;
}

async function readClass(path: string): Promise<ClassFile | null> {
  const source = readFileSync(path, 'utf8');
  const tree = await parsePhp(source);
  let namespace = '';
  let found: Node | null = null;
  const uses = new Map<string, string>();

  walkNodes(tree.rootNode, (node) => {
    if (node.type === 'namespace_definition') {
      const name = node.childForFieldName('name');
      if (name) namespace = nodeText(source, name);
    } else if (node.type === 'namespace_use_declaration') {
      const group = childByType(node, 'namespace_use_group');
      const head = childByType(node, 'namespace_name');
      const prefix = group && head ? `${nodeText(source, head)}\\` : '';
      walkNodes(group ?? node, (clause) => {
        if (clause.type !== 'namespace_use_clause') return;
        const alias = clause.childForFieldName('alias');
        const target = namedChildren(clause).find((child) => child.id !== alias?.id);
        if (!target) return;
        const fqcn = prefix + nodeText(source, target).replace(/^\\/, '');
        uses.set(alias ? nodeText(source, alias) : shortName(fqcn), fqcn);
      });
    } else if (!found && (node.type === 'class_declaration' || node.type === 'trait_declaration')) {
      found = node;
    }
  });

  const node = found as Node | null;
  const name = node?.childForFieldName('name');
  if (!node || !name) return null;
  const short = nodeText(source, name);
  return { fqcn: namespace ? `${namespace}\\${short}` : short, node, source, uses, namespace };
}

/** Resolves a class name as written in this file. */
function resolveName(file: ClassFile, written: string): string {
  const name = written.replace(/::class$/, '');
  if (name.startsWith('\\')) return name.slice(1);
  const [head, ...rest] = name.split('\\');
  const used = file.uses.get(head!);
  if (used) return [used, ...rest].join('\\');
  return file.namespace ? `${file.namespace}\\${name}` : name;
}

function value(file: ClassFile, node: Node): Value {
  if (node.type === 'string' || node.type === 'encapsed_string') {
    return nodeText(file.source, node).slice(1, -1);
  }
  if (node.type === 'boolean') return nodeText(file.source, node).toLowerCase() === 'true';
  if (node.type === 'array_creation_expression') {
    return namedChildren(node).map((element) => value(file, namedChildren(element).at(-1)!));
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
  namedChildren(list).forEach((argument, position) => {
    if (argument.type !== 'argument') return;
    const name = argument.childForFieldName('name');
    const expression = namedChildren(argument).at(-1)!;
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
    const name = namedChildren(node)[0];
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
    // A `Types::STRING` constant reads as its lower-case name.
    type: type
      ? String(type).replace(/^.*::/, '').toLowerCase()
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
  root: string,
  file: ClassFile,
  seen: Set<string>
): Promise<void> {
  seen.add(file.fqcn);
  const inherited: string[] = [];
  const parent = childByType(file.node, 'base_clause');
  if (parent) inherited.push(...namedChildren(parent).map((node) => nodeText(file.source, node)));

  for (const member of namedChildren(file.node.childForFieldName('body') ?? file.node)) {
    if (member.type === 'use_declaration') {
      inherited.push(...namedChildren(member).map((node) => nodeText(file.source, node)));
    } else if (member.type === 'property_declaration') {
      const attrs = attributes(file, member);
      for (const element of namedChildren(member)) {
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
    const path = classPath(root, fqcn);
    const next = path ? await readClass(path) : null;
    if (next) await addMembers(model, root, next, seen);
    else model.notes.push(`${fqcn} is not in the project's PSR-4 paths and was not read`);
  }
}

/** Every class below the PSR-4 paths that is marked as an entity. */
export async function findStaticEntities(root: string): Promise<StaticEntity[]> {
  const files: string[] = [];
  for (const [, dir] of psr4(root)) walkPhp(join(root, dir), files);

  const entities: StaticEntity[] = [];
  for (const path of new Set(files)) {
    if (!/ORM\\(Entity|MappedSuperclass|Embeddable)|Mapping\\/.test(readFileSync(path, 'utf8')))
      continue;
    const file = await readClass(path);
    if (!file) continue;
    const attrs = attributes(file, file.node);
    if (!attrs.some((a) => ['Entity', 'MappedSuperclass', 'Embeddable'].includes(a.name))) continue;
    const table = attrs.find((attr) => attr.name === 'Table')?.args.get('name');
    entities.push({
      class: file.fqcn,
      ...(table === undefined ? {} : { table: String(table) }),
      file: path,
      // The declaration starts at its attributes; the name is on the class line.
      line: file.node.childForFieldName('name')!.startPosition.row + 1,
    });
  }
  return entities.sort((a, b) => a.class.localeCompare(b.class));
}

export async function describeStatic(root: string, entity: StaticEntity): Promise<EntityModel> {
  const file = (await readClass(entity.file))!;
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
    location: `${relative(root, entity.file)}:${entity.line}`,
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

  await addMembers(model, root, file, new Set());
  return model;
}
