// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Entity model shared by the ORM backends of entity_describe (#95), and its
 * compact text rendering.
 */

export type AssociationKind = 'ManyToOne' | 'OneToOne' | 'OneToMany' | 'ManyToMany' | 'ToMany';

export interface EntityField {
  name: string;
  column?: string;
  type?: string;
  flags: string[];
}

export interface EntityAssociation {
  name: string;
  kind: AssociationKind;
  target: string;
  owning: boolean;
  /** The property on the other side (`mappedBy` or `inversedBy`). */
  other?: string;
  flags: string[];
}

export interface EntityIndex {
  name?: string;
  columns: string[];
  unique: boolean;
}

export interface EntityModel {
  class: string;
  table?: string;
  repository?: string;
  flags: string[];
  fields: EntityField[];
  associations: EntityAssociation[];
  indexes: EntityIndex[];
  /** `path:line` of the class, relative to the project. */
  location?: string;
  source: 'runtime' | 'static';
  /** Why the result may lack something; empty for a complete runtime answer. */
  notes: string[];
}

export function shortName(fqcn: string): string {
  return fqcn.slice(fqcn.lastIndexOf('\\') + 1);
}

const suffix = (flags: string[]): string => (flags.length ? ` [${flags.join(', ')}]` : '');

export function renderEntity(entity: EntityModel): string {
  const lines = [
    `${entity.class}${entity.location ? `  ${entity.location}` : ''}`,
    `table: ${entity.table ?? '(naming strategy default)'}${suffix(entity.flags)}`,
  ];
  if (entity.repository) lines.push(`repository: ${entity.repository}`);
  if (entity.fields.length) {
    lines.push('', 'fields:');
    for (const field of entity.fields) {
      const column = field.column && field.column !== field.name ? ` (${field.column})` : '';
      lines.push(`  ${field.name}${column}: ${field.type ?? '?'}${suffix(field.flags)}`);
    }
  }
  if (entity.associations.length) {
    lines.push('', 'associations:');
    for (const link of entity.associations) {
      const side = link.owning ? 'owning' : 'inverse';
      const other = link.other ? `, ${link.owning ? 'inversedBy' : 'mappedBy'} ${link.other}` : '';
      lines.push(
        `  ${link.name}: ${link.kind} → ${link.target} (${side}${other})${suffix(link.flags)}`
      );
    }
  }
  if (entity.indexes.length) {
    lines.push('', 'indexes:');
    for (const index of entity.indexes) {
      const kind = index.unique ? 'unique ' : '';
      lines.push(`  ${kind}${index.name ?? '(unnamed)'}: ${index.columns.join(', ')}`);
    }
  }
  lines.push('', `source: ${entity.source}${entity.notes.length ? ', incomplete' : ''}`);
  for (const note of entity.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}
