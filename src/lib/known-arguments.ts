// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { ToolDefinition } from '@opencode-ai/plugin';

/** Old or common names callers send; used only to word the refusal, never accepted. */
const NAME_HINTS: Readonly<Record<string, readonly string[]>> = {
  cwd: ['directory'],
  dir: ['directory'],
  file: ['file_path', 'path'],
  filePath: ['file_path', 'path'],
  file_path: ['path'],
  path: ['file_path'],
  max_results: ['limit'],
  count: ['limit'],
  timeout_ms: ['timeout_s'],
  search: ['query'],
  old: ['old_string'],
  new: ['new_string'],
};

/** Added to the refusal where the new name also changes the unit. */
const NOTES: Readonly<Record<string, string>> = {
  timeout_ms: 'in seconds',
};

/**
 * Refuses an argument the tool does not declare. Zod would drop it, and the call
 * would run with other behaviour than the caller asked for.
 */
export function assertKnownArguments(
  definition: ToolDefinition,
  rawArguments: unknown,
  alsoKnown: readonly string[] = [],
): void {
  if (typeof rawArguments !== 'object' || rawArguments === null) return;
  const declared = Object.keys(definition.args);
  const known = [...new Set([...declared, ...alsoKnown])];
  const problems = Object.keys(rawArguments)
    .filter((key) => !known.includes(key))
    .map((key) => {
      const hint = (Object.hasOwn(NAME_HINTS, key) ? NAME_HINTS[key]! : []).find((name) =>
        declared.includes(name),
      );
      const note = hint && Object.hasOwn(NOTES, key) ? ` (${NOTES[key]})` : '';
      return `unknown argument "${key}"${hint ? `, did you mean "${hint}"?${note}` : ''}`;
    });
  if (problems.length === 0) return;
  const valid = known.length > 0 ? `Valid: ${known.join(', ')}.` : 'It takes no arguments.';
  throw new Error(`${problems.join('; ')}. ${valid} Nothing was run.`);
}
