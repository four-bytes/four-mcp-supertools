// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/** Suggestions for a name that matched nothing. */

import { shortName } from './model';

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const change = row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, change));
    }
    row = next;
  }
  return row[b.length]!;
}

export function closest(query: string, classes: string[]): string[] {
  const wanted = shortName(query).toLowerCase();
  return classes
    .map((name) => {
      const short = shortName(name).toLowerCase();
      return { name, score: short.includes(wanted) ? 0 : distance(wanted, short) };
    })
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, 5)
    .map((entry) => entry.name);
}
