// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Plan → apply for PHP rewrites (#79): a preview keeps the new file contents
 * together with a hash of what they were made from. Applying writes exactly
 * those, and nothing at all when one of the files has changed since.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { validatePhp } from './php-parser';
import { isInProject, outsideProjectHint } from './project-boundary';

export interface PlannedChange {
  path: string;
  before: string;
  after: string;
}

/** Plans live as long as the server process; the oldest makes room for a new one. */
const MAX_PLANS = 20;

const plans = new Map<string, { path: string; hash: string; after: string }[]>();

const sha256 = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex');

export function createPlan(changes: PlannedChange[]): string {
  const id = randomBytes(4).toString('hex');
  if (plans.size >= MAX_PLANS) plans.delete(plans.keys().next().value!);
  plans.set(
    id,
    changes.map(({ path, before, after }) => ({ path, hash: sha256(before), after }))
  );
  return id;
}

/** Why a planned file may not be written now, or `null`. */
async function conflict(root: string, path: string, hash: string): Promise<string | null> {
  if (!isInProject(root, path)) return outsideProjectHint(path);
  try {
    return sha256(await readFile(path)) === hash ? null : `${path} changed since the preview`;
  } catch {
    return `${path} cannot be read any more`;
  }
}

/** Writes a plan and returns the files written. A plan is used once, whatever the outcome. */
export async function applyPlan(id: string, root: string): Promise<string[]> {
  const plan = plans.get(id);
  if (!plan) throw new Error(`unknown plan '${id}': run the preview again`);
  plans.delete(id);

  const conflicts: string[] = [];
  for (const file of plan) {
    const found = await conflict(root, file.path, file.hash);
    if (found) conflicts.push(found);
    else await validatePhp(file.after, file.path);
  }
  if (conflicts.length) {
    throw new Error(`nothing written, run the preview again: ${conflicts.join('; ')}`);
  }

  const originals: [string, Buffer][] = [];
  try {
    for (const file of plan) {
      const original = await readFile(file.path);
      // Checked again: another writer may have come in since the check above.
      if (sha256(original) !== file.hash) throw new Error(`${file.path} changed since the preview`);
      originals.push([file.path, original]);
      await writeFile(file.path, file.after, 'utf-8');
    }
  } catch (err) {
    const stuck: string[] = [];
    for (const [path, content] of originals) {
      // A file the failed write never touched needs nothing.
      const now = await readFile(path).catch(() => null);
      if (now?.equals(content)) continue;
      await writeFile(path, content).catch(() => stuck.push(path));
    }
    const state = stuck.length ? `left changed: ${stuck.join(', ')}` : 'all files restored';
    throw new Error(`writing failed, ${state}: ${(err as Error).message}`, { cause: err });
  }
  return plan.map((file) => file.path);
}
