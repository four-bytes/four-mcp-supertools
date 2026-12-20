// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ToolDefinition } from '@opencode-ai/plugin';
import { resolve } from 'node:path';
import type { ModuleId } from './detect';
import { detectModules } from './detect';
import { loadSupertoolsConfig } from '../framework/config';
import { coreModule } from '../../modules/core';
import { gateModule } from '../../modules/gate';
import { searchModule } from '../../modules/search';
import { lspModule } from '../../modules/lsp';
import { phpModule } from '../../modules/php';
import { typescriptModule } from '../../modules/typescript';
import { goModule } from '../../modules/go';
import { rustModule } from '../../modules/rust';
import { symfonyModule } from '../../modules/symfony';
import { doctrineModule } from '../../modules/doctrine';
import { shopwareModule } from '../../modules/shopware';
import { termlabModule } from '../../modules/termlab';
import { imagelabModule } from '../../modules/imagelab';

export interface ModuleToolsContext {
  /** All resolved active module ids (after dependency expansion). */
  modules: ModuleId[];
  /** Plugin logger, forwarded so tools can report start/complete without console output. */
  logger?: RegistryLogger;
}

export interface ModuleDefinition {
  id: ModuleId;
  requires: ModuleId[];
  tools: (ctx: ModuleToolsContext) => Promise<Record<string, ToolDefinition>>;
}

export interface RegistryLogger {
  (level: 'warn' | 'info' | 'debug', message: string): void;
}

export interface BuildToolsInput {
  directory?: string;
  worktree?: string;
  logger?: RegistryLogger;
}

const CANONICAL_ORDER: ModuleId[] = [
  'core',
  'gate',
  'search',
  'lsp',
  'php',
  'go',
  'typescript',
  'rust',
  'symfony',
  'doctrine',
  'shopware',
  'termlab',
  'imagelab',
];

/** All known module ids in canonical order (for argument validation / help). */
export const KNOWN_MODULE_IDS: readonly ModuleId[] = CANONICAL_ORDER;

const MODULE_DEFINITIONS: Record<ModuleId, ModuleDefinition> = {
  core: coreModule,
  gate: gateModule,
  search: searchModule,
  lsp: lspModule,
  php: phpModule,
  go: goModule,
  typescript: typescriptModule,
  rust: rustModule,
  symfony: symfonyModule,
  doctrine: doctrineModule,
  shopware: shopwareModule,
  termlab: termlabModule,
  imagelab: imagelabModule,
};

const KNOWN_MODULE_ID_SET = new Set<string>(CANONICAL_ORDER);

export function isKnownModuleId(value: string): value is ModuleId {
  return KNOWN_MODULE_ID_SET.has(value);
}

function autoModules(input: BuildToolsInput): ModuleId[] {
  return ['core', 'gate', 'search', 'lsp', ...detectModules(input)];
}

function projectRoots(input: BuildToolsInput): string[] {
  const roots: string[] = [];
  for (const candidate of [input.directory, input.worktree]) {
    if (!candidate) continue;
    const resolved = resolve(candidate);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

/**
 * Parses an option array of module names, warning for unknown ids.
 * Returns null when the option is absent.
 */
function collectModules(raw: unknown, label: string, input: BuildToolsInput): ModuleId[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || !raw.every((value) => typeof value === 'string')) {
    input.logger?.('warn', `Invalid "${label}" option (expected string[])`);
    return [];
  }

  const ids: ModuleId[] = [];
  for (const name of raw as string[]) {
    if (!isKnownModuleId(name)) {
      input.logger?.('warn', `Unknown module "${name}" ignored`);
    } else if (!ids.includes(name)) {
      ids.push(name);
    }
  }
  return ids;
}

interface ProjectModuleSelection {
  include: ModuleId[];
  exclude: Set<ModuleId>;
}

/**
 * Merges `.supertools.json` `modules.include`/`modules.exclude` for every project root.
 *
 * Module selection is evaluated once when the plugin starts and the resulting tool
 * set is fixed for the process lifetime: changing the `modules` section of
 * `.supertools.json` takes effect only after a restart. Other config sections
 * (twig, lsp, gate) are revalidated on every call.
 */
function projectModuleSelection(input: BuildToolsInput): ProjectModuleSelection {
  const include: ModuleId[] = [];
  const exclude = new Set<ModuleId>();

  for (const root of projectRoots(input)) {
    const loaded = loadSupertoolsConfig(root);
    if (!loaded.ok) {
      input.logger?.('warn', loaded.error);
      continue;
    }
    for (const name of loaded.config.modules.include) {
      if (!isKnownModuleId(name)) {
        input.logger?.('warn', `Unknown module "${name}" in ${root}/.supertools.json ignored`);
      } else if (!include.includes(name)) {
        include.push(name);
      }
    }
    for (const name of loaded.config.modules.exclude) {
      if (!isKnownModuleId(name)) {
        input.logger?.('warn', `Unknown module "${name}" in ${root}/.supertools.json ignored`);
      } else {
        exclude.add(name);
      }
    }
  }

  return { include, exclude };
}

function withDependencies(ids: ModuleId[]): ModuleId[] {
  const active = new Set<ModuleId>(ids);
  const stack = [...ids];
  while (stack.length > 0) {
    const id = stack.pop() as ModuleId;
    for (const dependency of MODULE_DEFINITIONS[id].requires) {
      if (!active.has(dependency)) {
        active.add(dependency);
        stack.push(dependency);
      }
    }
  }
  return CANONICAL_ORDER.filter((id) => active.has(id));
}

/**
 * Resolves the active module ids once at plugin start.
 *
 * The tool set built from this result is fixed for the process lifetime, so a
 * changed `.supertools.json` `modules` selection takes effect only on restart.
 */
export async function resolveModuleIds(
  options: Record<string, unknown> | undefined,
  input: BuildToolsInput
): Promise<ModuleId[]> {
  const raw = options?.modules;
  let requested: ModuleId[];

  if (raw === undefined || raw === 'auto') {
    requested = autoModules(input);
  } else if (Array.isArray(raw) && raw.every((value) => typeof value === 'string')) {
    requested = collectModules(raw, 'modules', input) ?? [];
  } else {
    input.logger?.('warn', 'Invalid "modules" option, falling back to core');
    requested = ['core'];
  }

  // Plugin-level "include": added on top of auto detection or an explicit list.
  for (const id of collectModules(options?.include, 'include', input) ?? []) {
    if (!requested.includes(id)) requested.push(id);
  }

  // Per-project ".supertools.json" selection: include first, then exclude.
  const project = projectModuleSelection(input);
  for (const id of project.include) {
    if (!requested.includes(id)) requested.push(id);
  }
  requested = requested.filter((id) => !project.exclude.has(id));

  // core is the safety net: it is always present, whatever the configuration.
  if (!requested.includes('core')) requested.push('core');

  // gate is an always-on companion like core, but a project `.supertools.json`
  // may explicitly exclude it. Auto mode already includes it.
  if (!requested.includes('gate') && !project.exclude.has('gate')) requested.push('gate');

  const resolved = withDependencies(requested);
  return resolved.length > 0 ? resolved : ['core'];
}

async function loadModuleTools(
  ids: ModuleId[],
  input: BuildToolsInput
): Promise<Record<string, ToolDefinition>> {
  const merged: Record<string, ToolDefinition> = {};

  for (const id of ids) {
    const tools = await MODULE_DEFINITIONS[id].tools({ modules: ids, logger: input.logger });
    // rename_symbol is registered by php/go/rust/typescript. Every one of them
    // builds the identical tool from the same resolved module list, so the
    // last-wins Object.assign collision is intentional and harmless.
    Object.assign(merged, tools);
  }

  return merged;
}

export async function buildToolMap(
  options: Record<string, unknown> | undefined,
  input: BuildToolsInput
): Promise<Record<string, ToolDefinition>> {
  const ids = await resolveModuleIds(options, input);
  const roots = projectRoots(input);
  const scope = roots.length > 0 ? ` for ${roots.join(', ')}` : '';
  input.logger?.('info', `Resolved modules${scope}: ${ids.join(', ')}`);
  const merged = await loadModuleTools(ids, input);

  const disable = options?.disable;
  if (disable !== undefined) {
    if (!Array.isArray(disable) || !disable.every((value) => typeof value === 'string')) {
      input.logger?.('warn', 'Invalid "disable" option (expected string[])');
    } else {
      for (const name of disable as string[]) {
        if (Object.prototype.hasOwnProperty.call(merged, name)) {
          delete merged[name];
        } else {
          input.logger?.('warn', `Cannot disable unknown or inactive tool "${name}"`);
        }
      }
    }
  }

  return merged;
}

/**
 * Explicit group selection for MCP / CLI flags: exactly the requested groups
 * plus their `requires` dependencies, with no core/gate safety net and no
 * auto-detection or project `.supertools.json` selection.
 */
export async function buildGroupToolMap(
  groups: readonly ModuleId[],
  input: BuildToolsInput
): Promise<Record<string, ToolDefinition>> {
  const requested = [...new Set(groups)];
  const ids = withDependencies(requested);
  return loadModuleTools(ids, input);
}
