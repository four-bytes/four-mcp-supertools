// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { diagnosticsAfterWrite } from '../lib/write-diagnostics';
import { logDebugEvent } from '../lib/debug-logger';

type HunkLine = { kind: 'context' | 'add' | 'del'; text: string };
type Hunk = { lines: HunkLine[] };

/** Simple unified diff parser — keeps the line order of each hunk. */
function parseSimpleDiff(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  const lines = patch.split('\n');
  let current: Hunk | null = null;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (current) hunks.push(current);
      current = { lines: [] };
    } else if (current) {
      if (line.startsWith(' ')) current.lines.push({ kind: 'context', text: line.substring(1) });
      else if (line.startsWith('+')) current.lines.push({ kind: 'add', text: line.substring(1) });
      else if (line.startsWith('-')) current.lines.push({ kind: 'del', text: line.substring(1) });
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

export const smartPatchTool = tool({
  description: `Apply a unified diff patch to a file using context-anchored matching (ignores line numbers). Scans the file for the best match of context lines. Use when native patch fails due to line number drift.`,

  args: {
    file_path: tool.schema.string().describe('Absolute path to the file'),
    patch: tool.schema.string().describe('Unified diff patch to apply'),
    fuzz: tool.schema
      .number()
      .optional()
      .describe('Maximum mismatched lines allowed in context match (default: 3)'),
  },

  async execute(args, ctx) {
    const { file_path, patch, fuzz: fuzzRaw } = args;
    const fuzz = fuzzRaw ?? 3;

    logDebugEvent('smart_patch.start', { file_path, patch_length: patch.length, fuzz });

    if (!existsSync(file_path)) {
      throw new Error(`File not found: ${file_path}`);
    }

    const content = readFileSync(file_path, 'utf-8');
    const fileLines = content.split('\n');

    const hunks = parseSimpleDiff(patch);
    if (hunks.length === 0) {
      throw new Error('No hunks found in patch');
    }

    // Process hunks in reverse (bottom-up) to avoid offset cascade
    const reversedHunks = [...hunks].reverse();
    const offsets: number[] = [];

    for (const hunk of reversedHunks) {
      const oldSide = hunk.lines.filter((line) => line.kind !== 'add');

      if (oldSide.length === 0) {
        // Pure addition — append to end
        offsets.unshift(fileLines.length);
        fileLines.push(
          ...hunk.lines.filter((line) => line.kind === 'add').map((line) => line.text)
        );
        continue;
      }

      // Sliding window search for the whole old side (context and deletions in order)
      let bestMatch = -1;
      let bestMismatches = Infinity;

      const maxStart = fileLines.length - oldSide.length;

      for (let i = 0; i <= maxStart; i++) {
        let mismatches = 0;
        let valid = true;

        for (let j = 0; j < oldSide.length; j++) {
          const expected = oldSide[j];
          const actual = fileLines[i + j];
          if (expected.kind === 'del') {
            // Deletions must match exactly
            if (actual !== expected.text) {
              valid = false;
              break;
            }
          } else if (actual !== expected.text) {
            mismatches++;
            if (mismatches > fuzz) {
              valid = false;
              break;
            }
          }
        }

        if (!valid) continue;

        if (mismatches < bestMismatches) {
          bestMismatches = mismatches;
          bestMatch = i;
          if (mismatches === 0) break; // Perfect match
        }
      }

      if (bestMatch === -1) {
        throw new Error(
          `Could not match hunk context (${oldSide.length} old-side lines). ` +
            `Best mismatch: ${bestMismatches === Infinity ? 'none found' : bestMismatches} (fuzz=${fuzz})`
        );
      }

      // Replace the matched old side with the new side, keeping file lines for context
      const replacement: string[] = [];
      let oldIndex = 0;
      for (const line of hunk.lines) {
        if (line.kind === 'add') {
          replacement.push(line.text);
        } else if (line.kind === 'context') {
          replacement.push(fileLines[bestMatch + oldIndex]);
          oldIndex++;
        } else {
          oldIndex++;
        }
      }

      fileLines.splice(bestMatch, oldSide.length, ...replacement);
      offsets.unshift(bestMatch);
    }

    writeFileSync(file_path, fileLines.join('\n'), 'utf-8');
    logDebugEvent('smart_patch.complete', { file_path, hunks: hunks.length });
    return {
      title: `Patched ${file_path.split('/').pop()}`,
      output:
        `Applied ${hunks.length} hunk(s) to ${file_path}` +
        (await diagnosticsAfterWrite([file_path], ctx)),
      metadata: { applied: true, hunks: hunks.length, offsets },
    };
  },
});
