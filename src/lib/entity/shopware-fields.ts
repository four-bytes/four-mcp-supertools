// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/** `new XyField(...)` expressions of the Shopware DAL, read into the entity model (#96). */

import { readFileSync } from 'node:fs';
import type { Node } from 'web-tree-sitter';
import { childByType, nodeText } from '../php-parser';
import { children, resolveName, type ClassFile, type PhpClasses } from './php-class';
import { shortName, type AssociationKind, type EntityModel } from './model';
import { entityName, stringValue } from './shopware-source';

export interface FieldCall {
  node: Node;
  flags: string[];
}

/** How a field expression is read: by the file it stands in, for one entity. */
export interface FieldContext {
  classes: PhpClasses;
  file: ClassFile;
  /** The definition class that `self` means. */
  owner: string;
  /** The plugin an extension field comes from. */
  origin?: string;
}

const ASSOCIATIONS: Record<string, AssociationKind> = {
  ManyToOneAssociationField: 'ManyToOne',
  OneToOneAssociationField: 'OneToOne',
  OneToManyAssociationField: 'OneToMany',
  ManyToManyAssociationField: 'ManyToMany',
  TranslationsAssociationField: 'OneToMany',
  ChildrenAssociationField: 'OneToMany',
  ParentAssociationField: 'ManyToOne',
};

/** Fields whose constructor fixes the column and property name. */
const FIXED: Record<string, [string, string]> = {
  VersionField: ['version_id', 'versionId'],
  ParentFkField: ['parent_id', 'parentId'],
  AutoIncrementField: ['auto_increment', 'autoIncrement'],
  ChildCountField: ['child_count', 'childCount'],
  CustomFields: ['custom_fields', 'customFields'],
  LockedField: ['locked', 'locked'],
  CreatedByField: ['created_by_id', 'createdById'],
  UpdatedByField: ['updated_by_id', 'updatedById'],
  CreatedAtField: ['created_at', 'createdAt'],
  UpdatedAtField: ['updated_at', 'updatedAt'],
  BreadcrumbField: ['breadcrumb', 'breadcrumb'],
};

export const camel = (column: string): string =>
  column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

function className(file: ClassFile, creation: Node): string {
  const name = children(creation).find((c) => c.type === 'name' || c.type === 'qualified_name');
  return name ? shortName(nodeText(file.source, name)) : '';
}

/** A flag as written, on one line and not longer than it helps. */
function flagText(file: ClassFile, argument: Node): string {
  const text = nodeText(file.source, argument)
    .replace(/\s+/g, ' ')
    .replace(/^new |\(\s*\)$/g, '');
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** Whether the expression only runs on some condition, such as a feature flag. */
function conditional(node: Node, within: Node): boolean {
  for (let up = node.parent; up && up.id !== within.id; up = up.parent) {
    if (/^(if_statement|conditional_expression|switch_statement)$/.test(up.type)) return true;
  }
  return false;
}

/** `new XyField(...)` calls with the arguments of the `addFlags` around them. */
export function fieldCalls(file: ClassFile, within: Node): FieldCall[] {
  const out: FieldCall[] = [];
  const flags = new Map<number, string[]>();

  const collectFlags = (call: Node): void => {
    const name = call.childForFieldName('name');
    if (!name || nodeText(file.source, name) !== 'addFlags') return;
    let target = call.childForFieldName('object');
    while (target && target.type !== 'object_creation_expression') {
      target = target.childForFieldName('object') ?? children(target)[0] ?? null;
    }
    const list = call.childForFieldName('arguments');
    if (!target || !list) return;
    const written = children(list).map((argument) => flagText(file, argument));
    flags.set(target.id, [...written, ...(flags.get(target.id) ?? [])]);
  };

  const visit = (node: Node): void => {
    if (node.type === 'member_call_expression') collectFlags(node);
    // A field's own arguments (the parts of a JsonField) are not fields of the entity.
    if (node.type === 'object_creation_expression' && /Fields?$/.test(className(file, node))) {
      const when = conditional(node, within) ? ['conditional'] : [];
      out.push({ node, flags: [...(flags.get(node.id) ?? []), ...when] });
      return;
    }
    for (const child of children(node)) visit(child);
  };
  visit(within);
  return out;
}

interface Arguments {
  /** The string behind argument `i`, or what is written there. */
  text(i: number): string | undefined;
  /** The class argument `i` names. */
  target(i: number): string;
}

function readArguments(context: FieldContext, creation: Node): Arguments {
  const { classes, file, owner } = context;
  const list = childByType(creation, 'arguments');
  const written = list ? children(list).map((argument) => nodeText(file.source, argument)) : [];
  const text = (i: number): string | undefined => {
    const value = written[i];
    return value === undefined ? undefined : (stringValue(classes, file.source, value) ?? value);
  };
  return {
    text,
    target: (i) => {
      const value = written[i];
      // Without `::class` it is an entity name, often given as a constant.
      if (!value?.endsWith('::class')) return text(i) ?? '?';
      const name = value.slice(0, -'::class'.length);
      return name === 'self' || name === 'static' ? owner : resolveName(file, name);
    },
  };
}

function addAssociation(model: EntityModel, type: string, args: Arguments, flags: string[]): void {
  // [argument of the property name or a fixed name, argument of the target]
  const layout: Record<string, [number | string, number]> = {
    ManyToOneAssociationField: [0, 2],
    OneToOneAssociationField: [0, 3],
    TranslationsAssociationField: [2, 0],
    ChildrenAssociationField: [1, 0],
    ParentAssociationField: ['parent', 0],
  };
  const [nameAt, targetAt] = layout[type] ?? [0, 1];
  const fallback = type === 'ChildrenAssociationField' ? 'children' : 'translations';
  model.associations.push({
    name: typeof nameAt === 'string' ? nameAt : (args.text(nameAt) ?? fallback),
    kind: ASSOCIATIONS[type]!,
    target: args.target(targetAt),
    owning:
      /^(ManyToOne|Parent|ManyToMany)/.test(type) ||
      (type === 'OneToOneAssociationField' && args.text(1) !== 'id'),
    flags,
  });
}

/** `<entity>_version_id` of the definition a ReferenceVersionField points at. */
function versionColumn(context: FieldContext, definition: string): string {
  const path = context.classes.pathOf(definition);
  const entity = path ? entityName(context.classes, readFileSync(path, 'utf8')) : null;
  const guessed = shortName(definition)
    .replace(/Definition$/, '')
    .replace(/(?<!^)([A-Z])/g, '_$1')
    .toLowerCase();
  return `${entity ?? guessed}_version_id`;
}

export function addField(model: EntityModel, context: FieldContext, call: FieldCall): void {
  const type = className(context.file, call.node);
  const args = readArguments(context, call.node);
  const flags = [...call.flags, ...(context.origin ? [`from ${context.origin}`] : [])];
  if (ASSOCIATIONS[type]) {
    addAssociation(model, type, args, flags);
    return;
  }

  let [column, name]: (string | undefined)[] = FIXED[type] ?? [args.text(0), args.text(1)];
  if (type === 'TranslatedField') [column, name] = [undefined, args.text(0)];
  if (type === 'ReferenceVersionField') {
    column = args.text(1) ?? versionColumn(context, args.target(0));
    name = camel(column);
  }
  const at = type === 'FkField' ? 2 : type === 'ParentFkField' ? 0 : null;
  model.fields.push({
    // Some fields take no argument and name themselves after their class.
    name: name ?? type.replace(/Field$/, '').replace(/^./, (c) => c.toLowerCase()),
    ...(column ? { column } : {}),
    type: `${type.replace(/Field$/, '')}${at === null ? '' : ` → ${args.target(at)}`}`,
    flags,
  });
}
