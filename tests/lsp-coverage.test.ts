// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findUnconfirmed, firstUse, wordAt } from '../src/lib/lsp-coverage';
import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { lspReferencesTool } from '../src/tools/lsp-references';

const dirs: string[] = [];

function checkout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-coverage-'));
  dirs.push(dir);
  Bun.spawnSync(['git', 'init', '-q', dir]);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

async function references(dir: string, file: string, line: number, character: number) {
  const context = { directory: dir, abort: new AbortController().signal, metadata: () => {} };
  const result = await lspReferencesTool.execute(
    { file_path: join(dir, file), line, character, limit: 50 },
    context as never
  );
  return JSON.parse((result as { output: string }).output) as {
    available: boolean;
    count: number;
    complete: boolean;
    references: { file: string }[];
    unconfirmed?: string[];
    hint?: string;
  };
}

afterEach(async () => {
  await getLspRegistry().shutdownAll();
  resetLspRegistry();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('wordAt', () => {
  it('finds the name under or just behind the position', () => {
    expect(wordAt('export function main() {', 16)).toBe('main');
    expect(wordAt('export function main() {', 20)).toBe('main');
    expect(wordAt('$total = 1;', 0)).toBe('total');
    expect(wordAt('a  =  b', 2)).toBeNull();
  });
});

describe('firstUse', () => {
  const whole = /(?<![\p{L}\p{N}_])main(?![\p{L}\p{N}_])/u;

  it('skips what is surely a comment', () => {
    expect(firstUse('// main\n/**\n * main\n */\nmainly();', whole, false)).toBe(0);
    expect(firstUse('# main', whole, true)).toBe(0);
  });

  it('keeps code that looks like one', () => {
    expect(firstUse('#x = main();', whole, false)).toBe(1);
    expect(firstUse('$a\n  * main();', whole, true)).toBe(2);
    expect(firstUse('/*\n */ main();', whole, false)).toBe(2);
    expect(firstUse('/* a */ main();', whole, false)).toBe(1);
    expect(firstUse('#[main]', whole, true)).toBe(1);
  });
});

describe('findUnconfirmed', () => {
  const search = (dir: string, covered: string[] = []) =>
    findUnconfirmed(dir, dir, 'main', ['.ts'], covered);

  it('names uncovered files and their first line, also of sibling types', async () => {
    const dir = checkout({
      'a.ts': 'export const main = 1;\n',
      'b.ts': '// main\nimport { main } from "./a";\n',
      'c.cjs': 'main();\n',
      'd.md': 'main\n',
      '.gitignore': 'ignored.ts\n',
      'ignored.ts': 'main();\n',
    });
    const found = await search(dir, [join(dir, 'a.ts')]);
    expect(found?.unconfirmed.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: join(dir, 'b.ts'), line: 2 },
      { path: join(dir, 'c.cjs'), line: 1 },
    ]);
    expect(found?.skipped).toEqual([]);
  });

  it('counts what it cannot search', async () => {
    const dir = checkout({ 'big.ts': `main();\n${' '.repeat(1_000_001)}` });
    expect(await search(dir)).toEqual({
      unconfirmed: [],
      skipped: [join(dir, 'big.ts')],
      generated: 0,
    });
  });

  it('leaves out files marked linguist-generated and counts them', async () => {
    const dir = checkout({
      '.gitattributes':
        'dist/* linguist-generated\nkeep.ts linguist-generated=false\nno.ts linguist-generated=no\n',
      'no.ts': `main();\n${' '.repeat(1_000_001)}`,
      'dist/bundle.ts': `main();\n${' '.repeat(1_000_001)}`,
      'keep.ts': `main();\n${' '.repeat(1_000_001)}`,
    });
    expect(await search(dir)).toEqual({
      unconfirmed: [],
      skipped: [join(dir, 'keep.ts'), join(dir, 'no.ts')],
      generated: 1,
    });
  });

  it('does not read through links that leave the project', async () => {
    const outside = checkout({ 'secret.ts': 'main();\n' });
    const dir = checkout({ 'a.ts': 'export {};\n' });
    symlinkSync(join(outside, 'secret.ts'), join(dir, 'file.ts'));
    symlinkSync(outside, join(dir, 'linked'));
    const found = await search(dir);
    expect(found?.unconfirmed).toEqual([]);
    expect(found?.skipped).toEqual([]);
  });

  it('does not read an index entry that points outside the checkout', async () => {
    const base = checkout({ 'outside.ts': 'main();\n', 'repo/a.ts': 'export {};\n' });
    const dir = join(base, 'repo');
    Bun.spawnSync(['git', 'init', '-q', dir]);
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-C', dir, ...args], { stdin: 'pipe' });
    const blob = git('hash-object', '-w', join(base, 'outside.ts')).stdout.toString().trim();
    git('update-index', '--add', '--cacheinfo', `100644,${blob},zz/outside.ts`);
    // git refuses `..` on the command line, so the written index is patched.
    const index = join(dir, '.git', 'index');
    const data = readFileSync(index);
    data.write('..', data.indexOf('zz/outside.ts'));
    data.set(new Bun.CryptoHasher('sha1').update(data.subarray(0, -20)).digest(), data.length - 20);
    writeFileSync(index, data);

    expect((await search(dir))?.unconfirmed).toEqual([]);
  });

  it('searches the checkout around a nested one', async () => {
    const dir = checkout({ 'use.ts': 'main();\n' });
    const inner = join(dir, 'vendor');
    mkdirSync(inner);
    Bun.spawnSync(['git', 'init', '-q', inner]);
    writeFileSync(join(inner, 'def.ts'), 'export const main = 1;\n');
    const found = await findUnconfirmed(dir, inner, 'main', ['.ts'], [join(inner, 'def.ts')]);
    expect(found).toEqual({
      unconfirmed: [{ path: join(dir, 'use.ts'), line: 1 }],
      skipped: [],
      generated: 0,
    });
  });

  it('is null outside a git checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supertools-nogit-'));
    dirs.push(dir);
    expect(await search(dir)).toBeNull();
  });
});

/** Fake server: `FAIL` answers with an error; otherwise it loads, then reports one use. */
const SERVER = `
let buffer = '';
let loaded = false;
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s); };
const progress = (kind) => send({ method: '$/progress', params: { token: 1, value: { kind } } });
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const m = /^Content-Length: (\\d+)\\r\\n\\r\\n/.exec(buffer);
    if (!m || buffer.length < m[0].length + Number(m[1])) return;
    const msg = JSON.parse(buffer.slice(m[0].length, m[0].length + Number(m[1])));
    buffer = buffer.slice(m[0].length + Number(m[1]));
    if (msg.method === 'initialize') send({ id: msg.id, result: { capabilities: { referencesProvider: true } } });
    if (msg.method === 'textDocument/didOpen') { progress('begin'); setTimeout(() => { loaded = true; progress('end'); }, 400); }
    if (msg.method === 'textDocument/references') {
      if (process.env.FAIL) send({ id: msg.id, error: { code: -32000, message: 'no project' } });
      else {
        const uri = msg.params.textDocument.uri;
        const range = { start: { line: 0, character: 13 }, end: { line: 0, character: 17 } };
        send({ id: msg.id, result: loaded ? [{ uri, range }] : [] });
      }
    }
    if (msg.method === 'shutdown') send({ id: msg.id, result: null });
    if (msg.method === 'exit') process.exit(0);
  }
});
`;

function useFakeServer(fail = false): void {
  resetLspRegistry();
  getLspRegistry().register({
    command: fail ? ['env', 'FAIL=1', 'bun', '-e', SERVER] : ['bun', '-e', SERVER],
    languageId: 'fake',
    extensions: ['.fake'],
  });
}

describe('lsp_references completeness', () => {
  it('waits until the server has loaded, and reports what it did not cover', async () => {
    useFakeServer();
    const dir = checkout({ 'a.fake': 'export const main = 1;\n', 'b.fake': 'main();\n' });
    const result = await references(dir, 'a.fake', 1, 14);
    expect(result.count).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.unconfirmed).toEqual(['./b.fake:1']);
    expect(result.hint).toContain('1 file(s)');
  });

  it('is complete when no other file mentions the name', async () => {
    useFakeServer();
    const dir = checkout({ 'a.fake': 'export const main = 1;\n' });
    expect((await references(dir, 'a.fake', 1, 14)).complete).toBe(true);
  });

  it('ignores generated files for completeness and says so once', async () => {
    useFakeServer();
    const dir = checkout({
      '.gitattributes': 'gen/* linguist-generated\n',
      'a.fake': 'export const main = 1;\n',
      'gen/one.fake': `main();\n${' '.repeat(1_000_001)}`,
      'gen/two.fake': 'main();\n',
    });
    const result = await references(dir, 'a.fake', 1, 14);
    expect(result.complete).toBe(true);
    expect(result.hint).toContain('Generated files were not searched');
    expect(result.hint?.match(/Generated files were not searched/g)).toHaveLength(1);
    expect(result.hint).not.toContain('entries were not searched');
  });

  it('does not turn a failed request into "unused"', async () => {
    useFakeServer(true);
    const dir = checkout({ 'a.fake': 'export const main = 1;\n' });
    const result = await references(dir, 'a.fake', 1, 14);
    expect(result.available).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.hint).toContain('does not mean the symbol is unused');
  });
});

const hasTypeScript = Bun.which('typescript-language-server') !== null;

describe.skipIf(!hasTypeScript)('lsp_references on a real TypeScript project', () => {
  let dir = '';

  beforeAll(() => {
    dir = checkout({
      'tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src","tests"]}',
      'src/cli.ts': 'export function main(): number {\n  return 0;\n}\n',
      'tests/cli.test.ts': "import { main } from '../src/cli';\nmain();\n",
      'scripts/run.ts': "import { main } from '../src/cli';\nmain();\n",
    });
    const own = join(import.meta.dir, '..', 'node_modules', 'typescript');
    mkdirSync(join(dir, 'node_modules'));
    Bun.spawnSync(['ln', '-s', own, join(dir, 'node_modules', 'typescript')]);
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  });

  it('has all uses of the project in the first answer and names the file outside it', async () => {
    const result = await references(dir, 'src/cli.ts', 1, 17);
    expect(result.references.filter((ref) => ref.file === './tests/cli.test.ts')).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.unconfirmed).toEqual(['./scripts/run.ts:1']);
  }, 60000);
});
