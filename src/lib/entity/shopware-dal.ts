// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * entity_describe for the Shopware DAL (#96): read `defineFields()` of an
 * EntityDefinition and add what the EntityExtensions of the project and its
 * active plugins put on top. Everything comes from source, no PHP runs.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { ConsoleRunner } from '../framework/console';
import { childByType, nodeText, walkNodes } from '../php-parser';
import { listPlugins } from '../shopware/plugins';
import { children, PhpClasses, resolveName, type ClassFile } from './php-class';
import { shortName, type AssociationKind, type EntityModel } from './model';

export interface DalOptions {
  root: string;
  consolePath?: string | null;
  runner?: ConsoleRunner;
}

/** A definition as found by reading the text; it is only parsed when asked for. */
export interface Definition {
  class: string;
  entity: string;
  path: string;
}

interface Extension {
  path: string;
  origin: string;
  /** `null` when the console could not say whether the plugin is active. */
  active: boolean | null;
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

const camel = (column: string): string =>
  column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

function phpFiles(dir: string, wanted: (name: string) => boolean, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['vendor', 'node_modules', 'tests', 'Test'].includes(entry.name))
        phpFiles(full, wanted, out);
    } else if (entry.name.endsWith('.php') && wanted(entry.name)) {
      out.push(full);
    }
  }
}

function method(file: ClassFile, name: string): Node | null {
  const body = file.node.childForFieldName('body');
  return (
    children(body ?? file.node).find((member) => {
      const id = member.childForFieldName('name');
      return member.type === 'method_declaration' && id && nodeText(file.source, id) === name;
    }) ?? null
  );
}

/** The expression of the first `return` in a method, as written. */
function returned(file: ClassFile, name: string): string | null {
  const declaration = method(file, name);
  if (!declaration) return null;
  let expression: string | null = null;
  walkNodes(declaration, (node) => {
    if (node.type !== 'return_statement') return;
    const value = children(node)[0];
    if (value) expression ??= nodeText(file.source, value);
  });
  return expression;
}

const constantValue = (source: string, constant: string): string | null =>
  new RegExp(`const\\s+(?:string\\s+)?${constant}\\s*=\\s*['"]([^'"]+)['"]`).exec(source)?.[1] ??
  null;

/** What `getEntityName()` returns, read from the text of a definition. */
function entityName(classes: PhpClasses, source: string): string | null {
  const written = /function\s+getEntityName\s*\([^)]*\)[^{]*\{\s*return\s+([^;]+);/.exec(
    source
  )?.[1];
  if (!written) return null;
  const literal = /^['"]([^'"]+)['"]$/.exec(written);
  if (literal) return literal[1]!;
  const constant = /^([\\\w]+)::(\w+)$/.exec(written);
  if (!constant) return null;
  if (constant[1] === 'self' || constant[1] === 'static')
    return constantValue(source, constant[2]!);
  const namespace = /^namespace\s+([^;\s]+)\s*;/m.exec(source)?.[1] ?? '';
  const used = new RegExp(`^use\\s+([\\w\\\\]+\\\\${constant[1]})\\s*;`, 'm').exec(source)?.[1];
  const path = classes.pathOf(used ?? `${namespace}\\${constant[1]}`);
  return path ? constantValue(readFileSync(path, 'utf8'), constant[2]!) : null;
}

/** `new XyField(...)` calls with the arguments of the `addFlags` around them. */
function fieldCalls(file: ClassFile, within: Node): { node: Node; flags: string[] }[] {
  const out: { node: Node; flags: string[] }[] = [];
  const flags = new Map<number, string[]>();

  const visit = (node: Node): void => {
    if (node.type === 'member_call_expression') {
      const name = node.childForFieldName('name');
      if (name && nodeText(file.source, name) === 'addFlags') {
        let target = node.childForFieldName('object');
        while (target && target.type !== 'object_creation_expression') {
          target = target.childForFieldName('object') ?? children(target)[0] ?? null;
        }
        const list = node.childForFieldName('arguments');
        if (target && list) {
          const written = children(list).map((argument) =>
            nodeText(file.source, argument).replace(/^new\s+|\(\s*\)$/g, '')
          );
          flags.set(target.id, [...written, ...(flags.get(target.id) ?? [])]);
        }
      }
    }
    if (node.type === 'object_creation_expression') {
      const type = className(file, node);
      // A field's own arguments (the parts of a JsonField) are not fields of the entity.
      if (/Fields?$/.test(type)) {
        out.push({ node, flags: flags.get(node.id) ?? [] });
        return;
      }
    }
    for (const child of children(node)) visit(child);
  };
  visit(within);
  return out;
}

function className(file: ClassFile, creation: Node): string {
  const name = children(creation).find((c) => c.type === 'name' || c.type === 'qualified_name');
  return name ? shortName(nodeText(file.source, name)) : '';
}

function argumentTexts(file: ClassFile, creation: Node): string[] {
  const list = childByType(creation, 'arguments');
  return list ? children(list).map((argument) => nodeText(file.source, argument)) : [];
}

const literal = (text: string | undefined): string | undefined =>
  text && /^['"].*['"]$/s.test(text) ? text.slice(1, -1) : undefined;

function classArgument(file: ClassFile, text: string | undefined, own: string): string {
  if (!text?.endsWith('::class')) return text ?? '?';
  const name = text.slice(0, -'::class'.length);
  return name === 'self' || name === 'static' ? own : resolveName(file, name);
}

function addField(
  model: EntityModel,
  file: ClassFile,
  owner: string,
  call: { node: Node; flags: string[] },
  origin: string | null
): void {
  const type = className(file, call.node);
  const args = argumentTexts(file, call.node);
  const flags = [...call.flags, ...(origin ? [`from ${origin}`] : [])];
  const target = (index: number): string => classArgument(file, args[index], owner);
  const kind = ASSOCIATIONS[type];

  if (kind) {
    const owning =
      type === 'ManyToOneAssociationField' ||
      type === 'ParentAssociationField' ||
      type === 'ManyToManyAssociationField' ||
      (type === 'OneToOneAssociationField' && literal(args[1]) !== 'id');
    let name = literal(args[0]) ?? '?';
    let to = target(1);
    if (type === 'ManyToOneAssociationField') to = target(2);
    if (type === 'OneToOneAssociationField') to = target(3);
    if (type === 'TranslationsAssociationField') {
      name = literal(args[2]) ?? 'translations';
      to = target(0);
    }
    if (type === 'ChildrenAssociationField') {
      name = literal(args[1]) ?? 'children';
      to = target(0);
    }
    if (type === 'ParentAssociationField') {
      name = 'parent';
      to = target(0);
    }
    model.associations.push({ name, kind, target: to, owning, flags });
    return;
  }

  let column = literal(args[0]);
  let name = literal(args[1]);
  const fixed = FIXED[type];
  if (fixed) [column, name] = fixed;
  if (type === 'TranslatedField') {
    name = literal(args[0]);
    column = undefined;
  }
  if (type === 'ReferenceVersionField') {
    const referenced = shortName(target(0)).replace(/Definition$/, '');
    column = literal(args[1]);
    name = column
      ? camel(column)
      : `${referenced.charAt(0).toLowerCase()}${referenced.slice(1)}VersionId`;
  }
  const reference =
    type === 'FkField' ? ` → ${target(2)}` : type === 'ParentFkField' ? ` → ${target(0)}` : '';
  model.fields.push({
    // Some fields take no argument and name themselves after their class.
    name: name ?? args[1] ?? type.replace(/Field$/, '').replace(/^./, (c) => c.toLowerCase()),
    ...(column ? { column } : {}),
    type: `${type.replace(/Field$/, '')}${reference}`,
    flags,
  });
}

/** Active state per plugin directory. */
async function pluginDirs(
  options: DalOptions
): Promise<{ dir: string; name: string; active: boolean | null }[]> {
  const result = await listPlugins(options);
  // A text table from the console has no paths; the directories fill them in.
  const found = await listPlugins({ root: options.root });
  const paths = new Map(found.plugins.map((plugin) => [plugin.name, plugin.path]));
  return result.plugins.flatMap((plugin) => {
    const dir = plugin.path ?? paths.get(plugin.name);
    const active = result.source === 'runtime' ? plugin.active : null;
    return dir ? [{ dir, name: plugin.name, active }] : [];
  });
}

/** Every entity definition of the project, its plugins and the Shopware core. */
export function findDefinitions(classes: PhpClasses): Definition[] {
  const files: string[] = [];
  const isDefinition = (name: string): boolean => name.endsWith('Definition.php');
  for (const dir of ['src', 'custom/plugins', 'custom/static-plugins', 'vendor/shopware']) {
    phpFiles(join(classes.root, dir), isDefinition, files);
  }

  const out: Definition[] = [];
  for (const path of files) {
    const source = readFileSync(path, 'utf8');
    if (!source.includes('function defineFields')) continue;
    const name = /^(?:final\s+)?class\s+(\w+)/m.exec(source)?.[1];
    const entity = entityName(classes, source);
    if (!name || !entity) continue;
    const namespace = /^namespace\s+([^;\s]+)\s*;/m.exec(source)?.[1];
    out.push({ class: namespace ? `${namespace}\\${name}` : name, entity, path });
  }
  return out.sort((a, b) => a.class.localeCompare(b.class));
}

async function findExtensions(options: DalOptions): Promise<Extension[]> {
  const places = new Map<string, { name: string; active: boolean | null }>();
  places.set(join(options.root, 'src'), { name: 'project', active: true });
  for (const plugin of await pluginDirs(options)) places.set(plugin.dir, plugin);

  const out = new Map<string, Extension>();
  for (const [dir, plugin] of places) {
    const files: string[] = [];
    phpFiles(dir, () => true, files);
    for (const path of files) {
      if (!/extends\s+\\?[\w\\]*EntityExtension\b/.test(readFileSync(path, 'utf8'))) continue;
      out.set(path, { path, origin: plugin.name, active: plugin.active });
    }
  }
  return [...out.values()];
}

/** Whether an extension names this definition, by entity name or by class. */
function extendsDefinition(file: ClassFile, definition: Definition): boolean {
  // Up to 6.5 an extension names the definition class instead of the entity.
  for (const name of ['getEntityName', 'getDefinitionClass']) {
    const written = returned(file, name);
    if (!written) continue;
    if (written === `'${definition.entity}'` || written === `"${definition.entity}"`) return true;
    const owner = /^([\\\w]+)::(?:class|ENTITY_NAME)$/.exec(written)?.[1];
    if (owner && resolveName(file, owner) === definition.class) return true;
  }
  return false;
}

export async function describeDalEntity(
  definition: Definition,
  options: DalOptions
): Promise<EntityModel> {
  const classes = new PhpClasses(options.root);
  try {
    const file = (await classes.read(definition.path))!;
    const model: EntityModel = {
      class: definition.class,
      table: definition.entity,
      flags: [],
      fields: [],
      associations: [],
      indexes: [],
      location: `${relative(options.root, definition.path)}:${
        file.node.childForFieldName('name')!.startPosition.row + 1
      }`,
      source: 'static',
      notes: ['read from source: fields added at run time or by modifyFields() are not shown'],
    };
    for (const [name, label] of [
      ['getEntityClass', 'entity'],
      ['getCollectionClass', 'collection'],
    ] as const) {
      const written = returned(file, name);
      if (written?.endsWith('::class')) model.flags.push(`${label} ${resolveName(file, written)}`);
    }

    const define = method(file, 'defineFields');
    for (const call of define ? fieldCalls(file, define) : []) {
      addField(model, file, definition.class, call, null);
    }
    // EntityDefinition adds these two itself.
    for (const name of ['createdAt', 'updatedAt']) {
      if (model.fields.some((field) => field.name === name)) continue;
      const column = name === 'createdAt' ? 'created_at' : 'updated_at';
      model.fields.push({
        name,
        column,
        type: name.replace(/^./, (c) => c.toUpperCase()),
        flags: [],
      });
    }

    for (const found of await findExtensions(options)) {
      if (found.active === false) continue;
      const extension = await classes.read(found.path);
      const extend = extension ? method(extension, 'extendFields') : null;
      if (!extension || !extend || !extendsDefinition(extension, definition)) continue;
      const unknown = found.active === null ? ', active state unknown' : '';
      for (const call of fieldCalls(extension, extend)) {
        addField(model, extension, definition.class, call, `${found.origin}${unknown}`);
      }
    }
    return model;
  } finally {
    classes.release();
  }
}
