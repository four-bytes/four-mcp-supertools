// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolDefinition } from '@opencode-ai/plugin';
import { isInProject, resolveInProject } from '../src/lib/project-boundary';
import { applyWorkspaceEdit } from '../src/lib/workspace-edit';
import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { lspHoverTool } from '../src/tools/lsp-hover';
import { lspReferencesTool } from '../src/tools/lsp-references';
import { createLspDiagnosticsTool } from '../src/tools/lsp-diagnostics';
import { createLspCodeActionTool } from '../src/tools/lsp-code-action';
import { createRenameSymbolTool } from '../src/tools/rename-symbol';
import { fileOutlineTool } from '../src/tools/file-outline';
import { toolString } from './helpers';

let base: string;
let project: string;
let outside: string;
let sibling: string;

let configHome: string | undefined;

beforeEach(() => {
  configHome = process.env.XDG_CONFIG_HOME;
  base = realpathSync(mkdtempSync(join(tmpdir(), 'supertools-boundary-')));
  project = join(base, 'app');
  outside = join(base, 'other');
  sibling = join(base, 'app-old');
  for (const dir of [project, outside, sibling]) mkdirSync(dir);
  writeFileSync(join(project, 'inside.ts'), 'export const inside = 1;\n');
  writeFileSync(join(outside, 'secret.ts'), 'export const secretName = 1;\n');
  writeFileSync(join(sibling, 'secret.ts'), 'export const secretName = 1;\n');
  symlinkSync(join(outside, 'secret.ts'), join(project, 'file-link.ts'));
  symlinkSync(outside, join(project, 'dir-link'));
  symlinkSync(join(outside, 'absent.ts'), join(project, 'dangling.ts'));
  resetLspRegistry();
  // The user's own allow list must not decide these tests.
  process.env.XDG_CONFIG_HOME = join(base, 'config');
});

afterEach(async () => {
  await getLspRegistry().shutdownAll();
  resetLspRegistry();
  rmSync(base, { recursive: true, force: true });
  if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = configHome;
});

const WAYS = [
  '".."',
  'absolute path',
  'symlinked file',
  'symlinked folder',
  'sibling with the same prefix',
  'new file behind a symlinked folder',
  'link to a missing file',
] as const;

/** Every way out of the project, as a tool argument. */
function outsidePaths(): Array<[(typeof WAYS)[number], string]> {
  return [
    ['".."', '../other/secret.ts'],
    ['absolute path', join(outside, 'secret.ts')],
    ['symlinked file', 'file-link.ts'],
    ['symlinked folder', 'dir-link/secret.ts'],
    ['sibling with the same prefix', join(sibling, 'secret.ts')],
    ['new file behind a symlinked folder', 'dir-link/new/later.ts'],
    ['link to a missing file', 'dangling.ts'],
  ];
}

function ctx() {
  return {
    sessionID: 's',
    messageID: 'm',
    agent: 'a',
    directory: project,
    worktree: project,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

async function run(tool: ToolDefinition, args: Record<string, unknown>): Promise<string> {
  return toolString(await tool.execute(args as never, ctx()));
}

describe('project boundary', () => {
  // One test per way, so each shows on its own when it gets through.
  for (const way of WAYS) {
    it(`refuses ${way}`, () => {
      const path = outsidePaths().find(([name]) => name === way)?.[1] as string;
      expect(resolveInProject(project, path)).toBeNull();
    });
  }

  it('accepts files inside, including ones that do not exist yet', () => {
    expect(resolveInProject(project, 'inside.ts')).toBe(join(project, 'inside.ts'));
    expect(resolveInProject(project, 'new/later.ts')).toBe(join(project, 'new/later.ts'));
    expect(isInProject(project, project)).toBe(true);
    expect(resolveInProject(project, '..data.ts')).toBe(join(project, '..data.ts'));
  });

  it('works when the root itself is reached through a link', () => {
    const alias = join(base, 'alias');
    symlinkSync(project, alias);
    expect(isInProject(alias, join(project, 'inside.ts'))).toBe(true);
    expect(isInProject(alias, join(outside, 'secret.ts'))).toBe(false);
  });
});

describe('links and unusual paths', () => {
  it('refuses a dangling link, also one that leaves through another link', () => {
    mkdirSync(join(outside, 'deep'));
    symlinkSync(join(outside, 'deep'), join(project, 'hop'));
    // Lexically this stays inside; followed physically it lands outside.
    symlinkSync('hop/../later.ts', join(project, 'sly.ts'));
    expect(resolveInProject(project, 'sly.ts')).toBeNull();
    expect(resolveInProject(project, 'dangling.ts/below.ts')).toBeNull();
  });

  it('refuses a link loop', () => {
    symlinkSync('loop-b', join(project, 'loop-a'));
    symlinkSync('loop-a', join(project, 'loop-b'));
    expect(resolveInProject(project, 'loop-a')).toBeNull();
    expect(resolveInProject(project, 'loop-a/new.ts')).toBeNull();
  });

  it('refuses a path that is not in normal form', () => {
    for (const path of [`${project}/dir-link/../inside.ts`, `${project}//inside.ts`, 'inside.ts']) {
      expect([path, isInProject(project, path)]).toEqual([path, false]);
    }
  });

  it('refuses encoded and non-file URIs from a server', async () => {
    const insert = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: 'z',
    };
    const inProject = pathToFileURL(project).href;
    for (const uri of [
      `${inProject}/%2E%2E/other/secret.ts`,
      `${inProject}/%2e%2e%2Fother%2Fsecret.ts`,
      'untitled:secret.ts',
      'https://example.org/secret.ts',
    ]) {
      const result = await applyWorkspaceEdit({ changes: { [uri]: [insert] } }, { root: project });
      expect([uri, result.applied, typeof result.error]).toEqual([uri, false, 'string']);
    }
    expect(readFileSync(join(outside, 'secret.ts'), 'utf8')).toBe('export const secretName = 1;\n');
  });

  it('refuses file operations outside the project', async () => {
    const target = pathToFileURL(join(outside, 'secret.ts')).href;
    const fresh = pathToFileURL(join(outside, 'fresh.ts')).href;
    for (const operation of [
      { kind: 'create', uri: fresh },
      { kind: 'rename', oldUri: target, newUri: fresh },
      { kind: 'delete', uri: target },
    ]) {
      const result = await applyWorkspaceEdit({ documentChanges: [operation] }, { root: project });
      expect([operation.kind, result.applied]).toEqual([operation.kind, false]);
    }
    expect(existsSync(join(outside, 'fresh.ts'))).toBe(false);
    expect(existsSync(join(outside, 'secret.ts'))).toBe(true);
  });
});

describe('LSP tools stay inside the project', () => {
  const tools: Array<[string, ToolDefinition, (path: string) => Record<string, unknown>]> = [
    ['lsp_hover', lspHoverTool, (path) => ({ file_path: path, line: 1 })],
    ['lsp_references', lspReferencesTool, (path) => ({ file_path: path, line: 1 })],
    ['lsp_diagnostics', createLspDiagnosticsTool(), (path) => ({ file_path: path })],
    [
      'lsp_diagnostics workspace',
      createLspDiagnosticsTool(),
      (path) => ({ file_path: path, workspace: true }),
    ],
    ['lsp_code_action', createLspCodeActionTool(), (path) => ({ file_path: path })],
    [
      'rename_symbol',
      createRenameSymbolTool(),
      (path) => ({ file_path: path, oldName: 'secretName', newName: 'other' }),
    ],
    ['file_outline', fileOutlineTool, (path) => ({ path })],
    ['file_outline batch', fileOutlineTool, (path) => ({ path: 'inside.ts', paths: [path] })],
  ];

  for (const [name, tool, args] of tools) {
    it(`${name} refuses paths that leave it`, async () => {
      for (const [way, path] of outsidePaths()) {
        const output = await run(tool, args(path));
        expect([way, output.includes('outside the project')]).toEqual([way, true]);
        expect(output).not.toContain('export const secretName');
      }
      expect(getLspRegistry().poolSize).toBe(0);
    });
  }

  it('refuses a base directory outside the project', async () => {
    for (const [tool, args] of [
      [lspReferencesTool, { file_path: 'inside.ts', line: 1 }],
      [createLspDiagnosticsTool(), { workspace: true }],
      [fileOutlineTool, { path: 'secret.ts' }],
    ] as Array<[ToolDefinition, Record<string, unknown>]>) {
      const output = await run(tool, { ...args, directory: outside });
      expect(output).toContain('outside the project');
    }
    expect(getLspRegistry().poolSize).toBe(0);
  });
});

describe('workspace edits from a server', () => {
  const edit = (path: string) => ({
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: `// ${path}\n`,
  });

  for (const dryRun of [false, true]) {
    it(`are refused as a whole when one file lies outside (dryRun ${dryRun})`, async () => {
      const inside = join(project, 'inside.ts');
      for (const [way, raw] of outsidePaths()) {
        const target = raw.startsWith('/') ? raw : `${project}/${raw}`;
        const result = await applyWorkspaceEdit(
          {
            changes: {
              [pathToFileURL(inside).href]: [edit('a')],
              [pathToFileURL(target).href]: [edit('b')],
            },
          },
          { root: project, dryRun }
        );
        expect([way, result.error?.includes('outside the project')]).toEqual([way, true]);
        expect(result.preview).toBeUndefined();
      }
      expect(readFileSync(inside, 'utf8')).toBe('export const inside = 1;\n');
      expect(readFileSync(join(outside, 'secret.ts'), 'utf8')).toBe(
        'export const secretName = 1;\n'
      );
      expect(existsSync(join(outside, 'absent.ts'))).toBe(false);
    });
  }
});
