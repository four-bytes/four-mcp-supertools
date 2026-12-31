// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * entity_describe for the Shopware DAL (#96): read `defineFields()` of an
 * EntityDefinition and add what the EntityExtensions of the core, the project
 * and its plugins put on top. Everything comes from source, no PHP runs.
 */

import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { nodeText, walkNodes } from '../php-parser';
import { children, PhpClasses, resolveName, type ClassFile } from './php-class';
import type { EntityModel } from './model';
import { addField, camel, fieldCalls } from './shopware-fields';
import {
  entityName,
  findExtensions,
  openProject,
  resolveInSource,
  stringValue,
  type DalOptions,
  type Definition,
  type Extension,
} from './shopware-source';

export { findDefinitions, type DalOptions, type Definition } from './shopware-source';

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

/** What EntityTranslationDefinition adds by itself: the two keys and their associations. */
function addTranslationBase(model: EntityModel, classes: PhpClasses, file: ClassFile): void {
  const written = returned(file, 'getParentDefinitionClass');
  const parent = written ? resolveName(file, written) : null;
  const path = parent ? classes.pathOf(parent) : null;
  const source = path ? readFileSync(path, 'utf8') : null;
  const entity = source ? entityName(classes, source) : null;
  if (!parent || !source || !entity) {
    model.notes.push('the keys of the translated entity could not be determined');
    return;
  }
  const property = camel(entity);
  const key = (name: string, column: string, type: string): void => {
    model.fields.push({ name, column, type, flags: ['PrimaryKey', 'Required'] });
  };
  key(`${property}Id`, `${entity}_id`, `Fk → ${parent}`);
  key('languageId', 'language_id', 'Fk → language');
  if (source.includes('new VersionField')) {
    key(`${property}VersionId`, `${entity}_version_id`, 'ReferenceVersion');
  }
  const links: [string, string][] = [
    [property, parent],
    ['language', 'language'],
  ];
  for (const [name, target] of links) {
    model.associations.push({
      name,
      kind: 'ManyToOne',
      target,
      owning: true,
      flags: [],
    });
  }
}

/** Fields the base classes add without them appearing in `defineFields()`. */
function addBaseFields(model: EntityModel, classes: PhpClasses, file: ClassFile): void {
  const base = /\bclass\s+\w+\s+extends\s+\\?([\w\\]+)/.exec(file.source)?.[1] ?? '';
  if (base.endsWith('MappingEntityDefinition')) return;
  if (base.endsWith('EntityTranslationDefinition')) addTranslationBase(model, classes, file);
  // Some definitions switch the timestamps off.
  if (/function\s+defaultFields\s*\([^)]*\)[^{]*\{\s*return\s*\[\s*\];/.test(file.source)) return;
  for (const [name, column] of [
    ['createdAt', 'created_at'],
    ['updatedAt', 'updated_at'],
  ]) {
    if (model.fields.some((field) => field.name === name)) continue;
    const type = name!.replace(/^./, (c) => c.toUpperCase());
    model.fields.push({ name: name!, column, type, flags: [] });
  }
}

/** Whether an expression for an entity name means this definition. */
function namesEntity(
  classes: PhpClasses,
  file: ClassFile,
  written: string,
  definition: Definition
): boolean | null {
  // Its own constant needs no look into the file.
  const owner = /^([\\\w]+)::ENTITY_NAME$/.exec(written)?.[1];
  if (owner && resolveInSource(file.source, owner) === definition.class) return true;
  const entity = stringValue(classes, file.source, written);
  return entity === null ? null : entity === definition.entity;
}

/** The part of a bulk extension's `collect()` that is meant for this entity. */
function bulkParts(
  classes: PhpClasses,
  file: ClassFile,
  collect: Node,
  definition: Definition
): Node[] {
  const parts: Node[] = [];
  walkNodes(collect, (node) => {
    if (node.type !== 'yield_expression') return;
    const [first, second] = children(node);
    const pair = first?.type === 'array_element_initializer' ? children(first) : [first, second];
    const [key, value] = pair;
    if (key && value && namesEntity(classes, file, nodeText(file.source, key), definition))
      parts.push(value);
  });
  return parts;
}

/** The expressions of an extension that add fields to the definition. */
function extensionParts(
  model: EntityModel,
  classes: PhpClasses,
  file: ClassFile,
  definition: Definition
): Node[] {
  const collect = method(file, 'collect');
  if (collect) return bulkParts(classes, file, collect, definition);
  const extend = method(file, 'extendFields');
  if (!extend) return [];

  const named = returned(file, 'getEntityName');
  const same = named ? namesEntity(classes, file, named, definition) : null;
  // Up to 6.5 an extension names the definition class instead of the entity.
  const old = returned(file, 'getDefinitionClass');
  const byClass = old ? resolveInSource(file.source, old.replace(/::class$/, '')) : null;
  if (same || byClass === definition.class) return [extend];
  // A name held in a variable belongs to a generic wrapper such as the filtered bulk one.
  if (same === null && byClass === null && !named?.includes('$')) {
    const path = relative(classes.root, file.path);
    model.notes.push(`could not tell which entity ${path} extends`);
  }
  return [];
}

async function addExtension(
  model: EntityModel,
  classes: PhpClasses,
  definition: Definition,
  found: Extension
): Promise<void> {
  const file = await classes.read(found.path);
  if (classes.broken.has(found.path)) {
    const path = relative(classes.root, found.path);
    model.notes.push(`${path} has a PHP syntax error, fields may be missing`);
  }
  if (!file) return;
  const unknown = found.active === null ? ', active state unknown' : '';
  const context = { classes, file, owner: definition.class, origin: `${found.origin}${unknown}` };
  for (const part of extensionParts(model, classes, file, definition)) {
    for (const call of fieldCalls(file, part)) addField(model, context, call);
  }
}

async function addDefinition(
  model: EntityModel,
  classes: PhpClasses,
  definition: Definition
): Promise<void> {
  const file = await classes.read(definition.path);
  if (classes.broken.has(definition.path)) {
    model.notes.push('the definition has a PHP syntax error, fields may be missing');
  }
  if (!file) return;
  model.location += `:${file.node.childForFieldName('name')!.startPosition.row + 1}`;
  for (const [name, label] of [
    ['getEntityClass', 'entity'],
    ['getCollectionClass', 'collection'],
  ] as const) {
    const written = returned(file, name);
    if (written?.endsWith('::class')) model.flags.push(`${label} ${resolveName(file, written)}`);
  }
  const define = method(file, 'defineFields');
  for (const call of define ? fieldCalls(file, define) : []) {
    addField(model, { classes, file, owner: definition.class }, call);
  }
  addBaseFields(model, classes, file);
}

export async function describeDalEntity(
  definition: Definition,
  options: DalOptions
): Promise<EntityModel> {
  const classes = new PhpClasses(options.root);
  openProject(classes);
  const model: EntityModel = {
    class: definition.class,
    table: definition.entity,
    flags: [],
    fields: [],
    associations: [],
    indexes: [],
    location: relative(options.root, definition.path),
    source: 'static',
    notes: ['read from source: fields added at run time or by modifyFields() are not shown'],
  };
  try {
    await addDefinition(model, classes, definition);
    const { extensions, notes } = await findExtensions(classes, options);
    model.notes.push(...notes);
    for (const found of extensions) {
      if (found.active !== false) await addExtension(model, classes, definition, found);
    }
    return model;
  } finally {
    classes.release();
  }
}
