// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { inContainer, matchSymbols, parseQuery } from '../src/lib/lsp-symbols';
import { symbolLookupTool } from '../src/tools/symbol-lookup';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const dirs: string[] = [];

afterAll(async () => {
  await getLspRegistry().shutdownAll();
  resetLspRegistry();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function checkout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'symbol-lookup-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
  Bun.spawnSync(['git', 'add', '-A'], { cwd: dir });
  return dir;
}

interface Output {
  available: boolean;
  complete?: boolean;
  matches?: { at: string; kind: string; in?: string }[];
  definition?: { at: string; signature: string };
  uses?: Record<string, string[]>;
  mentions?: Record<string, string[]>;
  implementations?: string[];
  hint?: string;
}

async function lookup(dir: string, name: string, path?: string): Promise<Output> {
  const result = await symbolLookupTool.execute(
    { name, path, limit: 100 } as never,
    { directory: dir, abort: new AbortController().signal } as never
  );
  return JSON.parse((result as { output: string }).output) as Output;
}

describe('names', () => {
  test('are read with or without their container', () => {
    expect(parseQuery('addOne')).toEqual({ name: 'addOne', container: null });
    expect(parseQuery('Counter::addOne()')).toEqual({ name: 'addOne', container: 'Counter' });
    expect(parseQuery('Ex\\Counter')).toEqual({ name: 'Counter', container: 'Ex' });
    expect(parseQuery('a b')).toBeNull();
    expect(parseQuery('(*English).Greet')).toEqual({ name: 'Greet', container: 'English' });
    expect(parseQuery('a*b.Greet')).toBeNull();
    expect(parseQuery('$this->book')).toEqual({ name: 'book', container: 'this' });
  });

  test('match gopls receivers, PHP properties and flat symbol lists', () => {
    const at = { start: { line: 0, character: 0 } };
    const lines = ['x Greet $total'];
    const one = (symbol: object, name: string) =>
      matchSymbols([symbol], lines, { name, container: null });

    const method = one({ name: '(*English).Greet', kind: 6, selectionRange: at }, 'Greet');
    expect(method).toMatchObject([{ container: 'English', kind: 'method', character: 2 }]);
    expect(one({ name: '$total', kind: 7, selectionRange: at }, 'total')).toHaveLength(1);
    const flat = one({ name: 'Greet', containerName: 'Other', location: { range: at } }, 'Greet');
    expect(inContainer(flat[0], lines, 'English')).toBe(false);
    expect(inContainer(flat[0], ['namespace App\\Talk;'], 'Talk')).toBe(true);
    expect(inContainer(flat[0], ['package talk'], 'talk')).toBe(true);
    const member = { ...flat[0], kind: 'method', container: 'Log' };
    expect(inContainer(member, ['namespace App\\Mailer;'], 'Mailer')).toBe(false);
  });
});

const FAKE_SERVER = `
let buffer = '';
let loaded = false;
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s); };
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const m = /^Content-Length: (\\d+)\\r\\n\\r\\n/.exec(buffer);
    if (!m || buffer.length < m[0].length + Number(m[1])) return;
    const msg = JSON.parse(buffer.slice(m[0].length, m[0].length + Number(m[1])));
    buffer = buffer.slice(m[0].length + Number(m[1]));
    if (msg.method === 'initialize') send({ id: msg.id, result: { capabilities: { documentSymbolProvider: true, referencesProvider: true, hoverProvider: true } } });
    if (msg.method === 'textDocument/didOpen') loaded = true;
    if (msg.method === 'textDocument/documentSymbol') {
      const start = { line: 0, character: 13 };
      send({ id: msg.id, result: [{ name: 'main', kind: 12, range: { start, end: { line: 0, character: 17 } }, selectionRange: { start, end: { line: 0, character: 17 } } }] });
    }
    if (msg.method === 'textDocument/references') {
      const uri = msg.params.textDocument.uri;
      send({ id: msg.id, result: loaded ? [{ uri, range: { start: { line: 0, character: 13 }, end: { line: 0, character: 17 } } }] : [] });
    }
    if (msg.method === 'textDocument/hover') send({ id: msg.id, result: null });
    if (msg.method === 'shutdown') send({ id: msg.id, result: null });
    if (msg.method === 'exit') process.exit(0);
  }
});
`;

describe('symbol_lookup', () => {
  test('outside git it asks for the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'symbol-nogit-'));
    dirs.push(dir);
    const result = await lookup(dir, 'addOne');
    expect(result.available).toBe(false);
    expect(result.hint).toContain('`path`');
  });

  test('a name declared nowhere is not called unused', async () => {
    const result = await lookup(checkout({ 'a.txt': 'addOne\n' }), 'addOne');
    expect(result.matches).toEqual([]);
    expect(result.hint).toContain('does not mean it is unused');
  });

  test('a name declared in a dependency lists its mentions and is not complete', async () => {
    const dir = checkout({
      'a.ts': "import { far } from 'dep';\n// far\nfar(1);\nexport const other = farther;\n",
    });
    const result = await lookup(dir, 'far');
    expect(result.mentions).toEqual({ './a.ts': ['1:10', '3:1'] });
    expect(result.complete).toBe(false);
  }, 60000);

  test('attributes, private fields and code after a comment are mentions', async () => {
    const dir = checkout({
      'a.php': '<?php\n#[\\Dep\\Far]\n# far\n * far\n/* x */ far();\n$far->go(); Far::go();\n',
    });
    const result = await lookup(dir, 'Far::go');
    expect(result.mentions).toEqual({ './a.php': ['6:7', '6:18'] });
    const plain = await lookup(dir, 'Far');
    expect(plain.mentions?.['./a.php']).toEqual(['2:8', '6:13']);
  }, 60000);

  test('a folder that does not exist is an error, not "not found"', async () => {
    const dir = checkout({ 'a.ts': 'export const a = 1;\n' });
    const result = await lookup(dir, 'a', 'nope/dir');
    expect(result.available).toBe(false);
    expect(result.complete).toBeUndefined();
  });

  test('a nested repository makes the answer incomplete', async () => {
    const dir = checkout({ 'a.txt': 'x\n' });
    mkdirSync(join(dir, 'vendored'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: join(dir, 'vendored') });
    writeFileSync(join(dir, 'vendored', 'b.ts'), 'export const hidden = 1;\n');
    expect((await lookup(dir, 'hidden')).complete).toBe(false);
  });

  test('an ignored folder is not reported as searched', async () => {
    const dir = checkout({ '.gitignore': 'gen\n', 'a.txt': 'x\n', 'gen/c.ts': 'const g = 1;\n' });
    expect((await lookup(dir, 'g', 'gen')).complete).toBe(false);
  });

  test('a file without a configured server makes the answer incomplete', async () => {
    const dir = checkout({ 'a.mts': 'export function hidden(): void {}\n' });
    expect((await lookup(dir, 'hidden')).complete).toBe(false);
  });

  test('generated files are left out and named once', async () => {
    getLspRegistry().register({
      command: ['bun', '-e', FAKE_SERVER],
      languageId: 'fake',
      extensions: ['.fake'],
    });
    const dir = checkout({
      '.gitattributes': 'dist/* linguist-generated\n',
      'a.fake': 'export const main = 1;\n',
      'dist/bundle.fake': `main();\n${' '.repeat(1_000_001)}`,
      'dist/small.fake': 'main();\n',
    });
    const result = await lookup(dir, 'main');
    expect(result.complete).toBe(true);
    expect(result.hint).toContain('Generated files were not searched');
    expect(result.hint?.match(/Generated files were not searched/g)).toHaveLength(1);
    expect(result.hint).not.toContain('were not checked');
    expect(result.hint).not.toContain('entries were not searched');
  }, 60000);

  test('finds a declaration that only a generated file holds', async () => {
    getLspRegistry().register({
      command: ['bun', '-e', FAKE_SERVER],
      languageId: 'fake',
      extensions: ['.fake'],
    });
    const dir = checkout({
      '.gitattributes': 'dist/* linguist-generated\n',
      'dist/only.fake': 'export const main = 1;\n',
    });
    const result = await lookup(dir, 'main');
    expect(result.definition?.at).toContain('dist/only.fake');
  }, 60000);

  test('nothing found is not complete while a generated file was too large', async () => {
    const dir = checkout({
      '.gitattributes': 'bundle.mts linguist-generated\n',
      'bundle.mts': `export const hidden = 1;\n${' '.repeat(1_000_001)}`,
    });
    const result = await lookup(dir, 'hidden');
    expect(result.complete).toBe(false);
    expect(result.hint).toContain('Generated files were not searched');
  });
});

const has = (command: string): boolean => Bun.which(command) !== null;

describe.skipIf(!has('gopls') || !has('go'))('symbol_lookup on Go', () => {
  const dir = () =>
    checkout({
      'go.mod': 'module ex\n\ngo 1.22\n',
      'a.go':
        'package main\n\ntype Greeter interface{ Greet() string }\n\ntype English struct{}\n\n// Greet says hello.\nfunc (English) Greet() string { return "hi" }\n\nfunc Use(g Greeter) string { return g.Greet() }\n',
      'b.go': 'package main\n\nfunc main() { _ = Use(English{}) }\n',
    });

  test('lists several declarations, then answers for the named one', async () => {
    const project = dir();
    const several = await lookup(project, 'Greet');
    expect(several.matches?.map((match) => match.in)).toEqual(['Greeter', 'English']);

    const one = await lookup(project, 'English.Greet');
    expect(one.definition?.signature).toContain('Greet says hello');
    expect(one.uses).toEqual({ './a.go': ['8:16', '10:39'] });
    expect(one.complete).toBe(true);
  }, 60000);
});

describe.skipIf(!has('intelephense'))('symbol_lookup on PHP', () => {
  test('finds a method and its call', async () => {
    const dir = checkout({
      'composer.json': '{}',
      'Counter.php':
        '<?php\n\nclass Counter\n{\n    /** Adds one. */\n    public function addOne(int $n): int\n    {\n        return $n + 1;\n    }\n}\n',
      'run.php': '<?php\n\nfunction run(Counter $c): int\n{\n    return $c->addOne(1);\n}\n',
    });
    const elsewhere = await lookup(dir, 'Other::addOne');
    expect(elsewhere.matches).toMatchObject([{ in: 'Counter' }]);
    expect(elsewhere.complete).toBe(false);

    const result = await lookup(dir, 'Counter::addOne');
    expect(result.definition?.signature).toContain('Adds one');
    expect(Object.keys(result.uses ?? {}).sort()).toEqual(['./Counter.php', './run.php']);
    expect(result.complete).toBe(true);

    const namespaced = checkout({
      'composer.json': '{}',
      'a.php': '<?php\n\nnamespace App\\Stock;\n\nclass StockManager {}\n',
    });
    const qualified = await lookup(namespaced, 'App\\Stock\\StockManager');
    expect(qualified.definition?.at).toBe('./a.php:5:7');
  }, 60000);
});

const LIBRARY =
  '/** Adds one. */\nexport function addOne(n: number): number {\n  return n + 1;\n}\n';

describe.skipIf(!has('typescript-language-server'))('symbol_lookup on TypeScript', () => {
  test('finds the function and its uses right after a cold start', async () => {
    const dir = checkout({
      'tsconfig.json': '{"compilerOptions":{"strict":true}}',
      'package.json': '{}',
      '.gitignore': 'node_modules\n',
      'a.ts': LIBRARY,
      'b.ts': "import { addOne } from './a';\nexport const two = addOne(1);\n",
    });
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(
      join(import.meta.dir, '..', 'node_modules', 'typescript'),
      join(dir, 'node_modules', 'typescript')
    );
    const result = await lookup(dir, 'addOne');
    expect(result.definition?.at).toBe('./a.ts:2:17');
    expect(result.uses?.['./b.ts']).toEqual(['1:10', '2:20']);
    expect(result.complete).toBe(true);
  }, 60000);
});

describe.skipIf(!has('typescript-language-server'))('a checkout without typescript', () => {
  test('is still navigated', async () => {
    const dir = checkout({
      'tsconfig.json': '{}',
      'a.ts': LIBRARY,
      'b.ts': "import { addOne } from './a';\nexport const two = addOne(1);\n",
    });
    const result = await lookup(dir, 'addOne');
    expect(result.uses?.['./b.ts']).toEqual(['1:10', '2:20']);
  }, 60000);
});

describe.skipIf(!has('deno'))('symbol_lookup on Deno', () => {
  test('finds the function and its uses', async () => {
    const dir = checkout({
      'deno.json': '{}',
      'a.ts': LIBRARY,
      'b.ts': "import { addOne } from './a.ts';\nexport const two = addOne(1);\n",
    });
    const result = await lookup(dir, 'addOne');
    expect(result.definition?.signature).toContain('Adds one');
    expect(result.uses?.['./b.ts']).toEqual(['1:10', '2:20']);
    expect(result.complete).toBe(true);
  }, 60000);
});
