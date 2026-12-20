// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GateStep } from '../gate';
import type { RootStrategy } from '../lsp-roots';

export interface LspServerOverride {
  /** Stable server identifier, e.g. "typescript", "deno", "gopls". */
  id: string;
  command?: string[];
  languageId?: string;
  extensions?: string[];
  /** Files that select this server (nearest marker wins). */
  markers?: string[];
  /** Files that mark the project root. */
  rootMarkers?: string[];
  rootStrategy?: RootStrategy;
  installHint?: string;
  disable?: boolean;
}

export interface LspConfig {
  /** Idle shutdown in ms: 0/absent = default, negative = disabled. */
  idleTimeoutMs: number | null;
  servers: LspServerOverride[];
}

export interface TwigDiscoveryConfig {
  /** Include `<root>/vendor` in custom tag auto-detection. */
  vendor: boolean;
  /** Maximum PHP files inspected during discovery. */
  maxFiles: number;
}

export interface ModuleSelectionConfig {
  /** Module ids added on top of the plugin-level selection for this root. */
  include: string[];
  /** Module ids removed from the selection for this root. */
  exclude: string[];
}

export interface GateConfig {
  /** Custom gate steps; a non-empty list replaces auto-detection. */
  steps: GateStep[];
}

export interface SupertoolsConfig {
  twig: { tags: Record<string, string>; discovery: TwigDiscoveryConfig };
  lsp: LspConfig;
  modules: ModuleSelectionConfig;
  gate: GateConfig;
}

export const DEFAULT_TWIG_MAX_FILES = 3000;

export type ConfigLoadResult =
  | { ok: true; config: SupertoolsConfig; path: string | null } // path null = no file, defaults
  | { ok: false; error: string; key?: string; path: string };

type ParseOk<T> = { ok: true; value: T };
type ParseFailure = { ok: false; error: string; key?: string; path: string };

const ROOT_STRATEGIES: ReadonlySet<string> = new Set(['nearest', 'cargo-workspace', 'go-work']);

type ConfigFileIdentity = 'missing' | { mtimeMs: number; size: number };

interface ConfigCacheEntry {
  identity: ConfigFileIdentity;
  result: ConfigLoadResult;
}

const cache = new Map<string, ConfigCacheEntry>();

export function clearConfigCache(): void {
  cache.clear();
}

function configFileIdentity(path: string): ConfigFileIdentity {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) return 'missing';
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    // FS errors (EACCES, ENOTDIR, ...) mean "no readable config" -> missing -> defaults.
    return 'missing';
  }
}

function sameConfigIdentity(a: ConfigFileIdentity, b: ConfigFileIdentity): boolean {
  if (a === 'missing' || b === 'missing') return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function defaultDiscovery(): TwigDiscoveryConfig {
  return { vendor: false, maxFiles: DEFAULT_TWIG_MAX_FILES };
}

function defaultModules(): ModuleSelectionConfig {
  return { include: [], exclude: [] };
}

function defaults(): SupertoolsConfig {
  return deepFreeze({
    twig: { tags: {}, discovery: defaultDiscovery() },
    lsp: { idleTimeoutMs: null, servers: [] },
    modules: defaultModules(),
    gate: { steps: [] },
  });
}

function fail(path: string, key: string, message: string): ParseFailure {
  return { ok: false, error: `${message} in ${path}`, key, path };
}

function parseStringArray(
  value: unknown,
  key: string,
  path: string
): ParseOk<string[]> | ParseFailure {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    return fail(path, key, `Expected "${key}" to be a string array`);
  }
  return { ok: true, value: [...(value as string[])] };
}

function parseOptionalString(
  raw: Record<string, unknown>,
  field: string,
  key: string,
  path: string,
  entry: Record<string, unknown>
): ParseOk<string | undefined> | ParseFailure {
  const value = raw[field];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string') {
    return fail(path, `${key}.${field}`, `Expected "${key}.${field}" to be a string`);
  }
  entry[field] = value;
  return { ok: true, value };
}

function parseOptionalStringArray(
  raw: Record<string, unknown>,
  field: string,
  key: string,
  path: string,
  entry: Record<string, unknown>
): ParseOk<string[] | undefined> | ParseFailure {
  const value = raw[field];
  if (value === undefined) return { ok: true, value: undefined };
  const parsed = parseStringArray(value, `${key}.${field}`, path);
  if (!parsed.ok) return parsed;
  entry[field] = parsed.value;
  return parsed;
}

function parseServerOverride(
  raw: unknown,
  index: number,
  path: string
): ParseOk<LspServerOverride> | ParseFailure {
  const key = `lsp.servers[${index}]`;
  if (!isPlainObject(raw)) return fail(path, key, `Expected "${key}" to be a JSON object`);
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return fail(path, `${key}.id`, `Expected "${key}.id" to be a non-empty string`);
  }

  const entry: Record<string, unknown> = { id: raw.id };

  for (const field of ['languageId', 'installHint'] as const) {
    const parsed = parseOptionalString(raw, field, key, path, entry);
    if (!parsed.ok) return parsed;
  }
  for (const field of ['command', 'extensions', 'markers', 'rootMarkers'] as const) {
    const parsed = parseOptionalStringArray(raw, field, key, path, entry);
    if (!parsed.ok) return parsed;
  }

  if (raw.rootStrategy !== undefined) {
    if (typeof raw.rootStrategy !== 'string' || !ROOT_STRATEGIES.has(raw.rootStrategy)) {
      return fail(
        path,
        `${key}.rootStrategy`,
        `Expected "${key}.rootStrategy" to be "nearest", "cargo-workspace" or "go-work"`
      );
    }
    entry.rootStrategy = raw.rootStrategy;
  }

  if (raw.disable !== undefined) {
    if (typeof raw.disable !== 'boolean') {
      return fail(path, `${key}.disable`, `Expected "${key}.disable" to be a boolean`);
    }
    entry.disable = raw.disable;
  }

  if (Array.isArray(entry.command) && entry.command.length === 0) {
    return fail(path, `${key}.command`, `Expected "${key}.command" to be a non-empty string array`);
  }

  return { ok: true, value: entry as unknown as LspServerOverride };
}

function parseLsp(value: unknown, path: string): ParseOk<LspConfig> | ParseFailure {
  if (!isPlainObject(value)) return fail(path, 'lsp', 'Expected "lsp" to be a JSON object');

  let idleTimeoutMs: number | null = null;
  if (value.idleTimeoutMs !== undefined) {
    if (typeof value.idleTimeoutMs !== 'number' || !Number.isFinite(value.idleTimeoutMs)) {
      return fail(path, 'lsp.idleTimeoutMs', 'Expected "lsp.idleTimeoutMs" to be a finite number');
    }
    idleTimeoutMs = Math.floor(value.idleTimeoutMs);
  }

  const servers: LspServerOverride[] = [];
  if (value.servers !== undefined) {
    if (!Array.isArray(value.servers)) {
      return fail(path, 'lsp.servers', 'Expected "lsp.servers" to be an array');
    }
    for (let index = 0; index < value.servers.length; index++) {
      const parsed = parseServerOverride(value.servers[index], index, path);
      if (!parsed.ok) return parsed;
      servers.push(parsed.value);
    }
  }

  return { ok: true, value: { idleTimeoutMs, servers } };
}

function parseTwigTags(
  value: unknown,
  path: string
): ParseOk<Record<string, string>> | ParseFailure {
  const tags: Record<string, string> = {};
  if (value === undefined) return { ok: true, value: tags };
  if (!isPlainObject(value)) return fail(path, 'twig', 'Expected "twig" to be a JSON object');

  const rawTags = value.tags;
  if (rawTags === undefined) return { ok: true, value: tags };
  if (!isPlainObject(rawTags))
    return fail(path, 'twig.tags', 'Expected "twig.tags" to be a JSON object');

  for (const [name, tagValue] of Object.entries(rawTags)) {
    if (typeof tagValue !== 'string') {
      return fail(path, `twig.tags.${name}`, `Expected "twig.tags.${name}" to be a string`);
    }
    tags[name] = tagValue;
  }
  return { ok: true, value: tags };
}

function parseTwigDiscovery(
  value: unknown,
  path: string
): ParseOk<TwigDiscoveryConfig> | ParseFailure {
  const discovery = defaultDiscovery();
  if (value === undefined) return { ok: true, value: discovery };
  if (!isPlainObject(value)) {
    return fail(path, 'twig.discovery', 'Expected "twig.discovery" to be a JSON object');
  }

  if (value.vendor !== undefined) {
    if (typeof value.vendor !== 'boolean') {
      return fail(
        path,
        'twig.discovery.vendor',
        'Expected "twig.discovery.vendor" to be a boolean'
      );
    }
    discovery.vendor = value.vendor;
  }

  if (value.maxFiles !== undefined) {
    if (
      typeof value.maxFiles !== 'number' ||
      !Number.isFinite(value.maxFiles) ||
      value.maxFiles <= 0
    ) {
      return fail(
        path,
        'twig.discovery.maxFiles',
        'Expected "twig.discovery.maxFiles" to be a positive number'
      );
    }
    discovery.maxFiles = Math.floor(value.maxFiles);
  }

  return { ok: true, value: discovery };
}

function parseModules(value: unknown, path: string): ParseOk<ModuleSelectionConfig> | ParseFailure {
  const selection = defaultModules();
  if (value === undefined) return { ok: true, value: selection };
  if (!isPlainObject(value)) return fail(path, 'modules', 'Expected "modules" to be a JSON object');

  if (value.include !== undefined) {
    const parsed = parseStringArray(value.include, 'modules.include', path);
    if (!parsed.ok) return parsed;
    selection.include = parsed.value;
  }
  if (value.exclude !== undefined) {
    const parsed = parseStringArray(value.exclude, 'modules.exclude', path);
    if (!parsed.ok) return parsed;
    selection.exclude = parsed.value;
  }

  return { ok: true, value: selection };
}

function parseGateStep(
  raw: unknown,
  index: number,
  path: string
): ParseOk<GateStep> | ParseFailure {
  const key = `gate.steps[${index}]`;
  if (!isPlainObject(raw)) return fail(path, key, `Expected "${key}" to be a JSON object`);
  if (typeof raw.name !== 'string' || raw.name.length === 0) {
    return fail(path, `${key}.name`, `Expected "${key}.name" to be a non-empty string`);
  }

  const command = parseStringArray(raw.command, `${key}.command`, path);
  if (!command.ok) return command;
  if (command.value.length === 0) {
    return fail(path, `${key}.command`, `Expected "${key}.command" to be a non-empty string array`);
  }

  const step: GateStep = { name: raw.name, command: command.value };

  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string') {
      return fail(path, `${key}.cwd`, `Expected "${key}.cwd" to be a string`);
    }
    step.cwd = raw.cwd;
  }

  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      return fail(path, `${key}.env`, `Expected "${key}.env" to be a JSON object`);
    }
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw.env)) {
      if (typeof value !== 'string') {
        return fail(path, `${key}.env.${name}`, `Expected "${key}.env.${name}" to be a string`);
      }
      env[name] = value;
    }
    step.env = env;
  }

  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number' ||
      !Number.isFinite(raw.timeoutMs) ||
      raw.timeoutMs <= 0
    ) {
      return fail(path, `${key}.timeoutMs`, `Expected "${key}.timeoutMs" to be a positive number`);
    }
    step.timeoutMs = Math.floor(raw.timeoutMs);
  }

  return { ok: true, value: step };
}

function parseGate(value: unknown, path: string): ParseOk<GateConfig> | ParseFailure {
  if (value === undefined) return { ok: true, value: { steps: [] } };
  if (!isPlainObject(value)) return fail(path, 'gate', 'Expected "gate" to be a JSON object');

  const steps: GateStep[] = [];
  if (value.steps !== undefined) {
    if (!Array.isArray(value.steps)) {
      return fail(path, 'gate.steps', 'Expected "gate.steps" to be an array');
    }
    for (let index = 0; index < value.steps.length; index++) {
      const parsed = parseGateStep(value.steps[index], index, path);
      if (!parsed.ok) return parsed;
      steps.push(parsed.value);
    }
  }

  return { ok: true, value: { steps } };
}

function load(root: string, path: string, identity: ConfigFileIdentity): ConfigLoadResult {
  if (identity === 'missing') {
    return { ok: true, config: defaults(), path: null };
  }

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    return { ok: false, error: `Invalid JSON in ${path}: ${errorMessage(error)}`, path };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `Invalid JSON in ${path}: ${errorMessage(error)}`, path };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: `Expected a JSON object in ${path}`, key: '(root)', path };
  }

  const twig = parseTwigTags(parsed.twig, path);
  if (!twig.ok) return twig;

  const discovery = parseTwigDiscovery(
    isPlainObject(parsed.twig) ? parsed.twig.discovery : undefined,
    path
  );
  if (!discovery.ok) return discovery;

  const lsp =
    parsed.lsp === undefined
      ? ({ ok: true, value: { idleTimeoutMs: null, servers: [] } } as ParseOk<LspConfig>)
      : parseLsp(parsed.lsp, path);
  if (!lsp.ok) return lsp;

  const modules = parseModules(parsed.modules, path);
  if (!modules.ok) return modules;

  const gate = parseGate(parsed.gate, path);
  if (!gate.ok) return gate;

  return {
    ok: true,
    config: deepFreeze({
      twig: { tags: twig.value, discovery: discovery.value },
      lsp: lsp.value,
      modules: modules.value,
      gate: gate.value,
    }),
    path,
  };
}

export function loadSupertoolsConfig(root: string): ConfigLoadResult {
  const resolved = resolve(root);
  const path = join(resolved, '.supertools.json');
  const identity = configFileIdentity(path);
  const cached = cache.get(resolved);
  if (cached && sameConfigIdentity(cached.identity, identity)) return cached.result;
  const result = load(resolved, path, identity);
  cache.set(resolved, { identity, result });
  return result;
}
