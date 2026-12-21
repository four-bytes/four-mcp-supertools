#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// Local gate for the Claude Code plugin `four-supertools` (#190, #206).
//
//   bun scripts/check-claude-plugin.ts             the gate
//   bun scripts/check-claude-plugin.ts --selftest negative tests of the gate
//
// Thin wrapper around `@four-bytes/four-ai-coreset/claude-plugin`: the shared
// library owns the checks (manifest, `.mcp.json`, bundle hashes, freshness
// build, `--list-tools` vector, live stdio sessions) and the selftest harness.

import {
  checkPluginLive,
  runSelftestLive,
  type CheckOptions,
  type LiveToolCallResult,
  type SelftestScenario,
} from '@four-bytes/four-ai-coreset/claude-plugin';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');

function resultText(result: LiveToolCallResult): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .filter(
      (entry): entry is { type: 'text'; text: string } =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { type?: unknown }).type === 'text' &&
        typeof (entry as { text?: unknown }).text === 'string',
    )
    .map((entry) => entry.text)
    .join('');
}

const OPTIONS: CheckOptions = {
  pluginDir: join(ROOT, 'claude-plugin'),
  expectedName: 'four-supertools',
  expectedAuthor: 'Four Bytes',
  expectedLicense: 'Apache-2.0',
  listToolsFormat: 'names',
  expectedLaunch: {
    command: 'bun',
    args: ['${CLAUDE_PLUGIN_ROOT}/server/mcp.js', '--root', '${CLAUDE_PROJECT_DIR}'],
  },
  toolVector: join(ROOT, 'tests', 'fixtures', 'claude-plugin-tools.txt'),
  listToolsArgs: ['--root', '${CLAUDE_PROJECT_DIR}', '--list-tools'],
  bundleFiles: ['mcp.js', 'web-tree-sitter.wasm', 'tree-sitter-php.wasm'],
  liveSession: {
    expectedTools: ['gate_run', 'gate_verify', 'lint_file', 'run_tests'],
    expectedServerName: 'four-mcp-supertools',
    call: {
      name: 'gate_verify',
      arguments: {},
      cwd: 'tempGitRepo',
      expect: (result) => {
        const text = resultText(result);
        if (result.isError === true) {
          return `gate_verify returned an error result (isError: true); text: ${JSON.stringify(text)}`;
        }
        return text.startsWith('missing')
          ? undefined
          : `gate_verify text is ${JSON.stringify(text)} (expected it to start with "missing")`;
      },
    },
  },
};

function mutateMcpJson(pluginDir: string, change: (args: string[]) => void): void {
  const file = join(pluginDir, '.mcp.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { args: string[] }>;
  change(parsed['four-supertools']!.args);
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
}

const SCENARIOS: SelftestScenario[] = [
  {
    name: 'tampered bundle',
    marker: 'bundle hash mismatch',
    what: 'a one-byte change',
    root: ROOT,
    check: OPTIONS,
    mutate: (pluginDir) => {
      const file = join(pluginDir, 'server', 'mcp.js');
      const bytes = readFileSync(file);
      const at = Math.floor(bytes.length / 2);
      bytes[at] = bytes[at]! ^ 0x01;
      writeFileSync(file, bytes);
    },
  },
  {
    name: 'absolute launch path',
    marker: 'args[0] is',
    what: 'an absolute args[0]',
    root: ROOT,
    check: OPTIONS,
    mutate: (pluginDir) => {
      mutateMcpJson(pluginDir, (args) => {
        args[0] = join(pluginDir, 'server', 'mcp.js');
      });
    },
  },
  {
    name: 'groups override',
    marker: '--groups',
    what: 'a --groups launch',
    root: ROOT,
    check: OPTIONS,
    mutate: (pluginDir) => {
      mutateMcpJson(pluginDir, (args) => {
        args.push('--groups', 'auto');
      });
    },
  },
  {
    name: 'extra --root',
    marker: 'args are exactly',
    what: 'extra --root args',
    root: ROOT,
    check: OPTIONS,
    mutate: (pluginDir) => {
      mutateMcpJson(pluginDir, (args) => {
        args.push('--root', '${CLAUDE_PROJECT_DIR}');
      });
    },
  },
];

if (process.argv.includes('--selftest')) {
  process.exit(await runSelftestLive(SCENARIOS));
}

process.exit(await checkPluginLive(OPTIONS));
