import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearConfigCache, loadSupertoolsConfig } from '../src/lib/framework/config';

let dir: string;

function writeConfig(content: string): void {
  writeFileSync(join(dir, '.supertools.json'), content, 'utf8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'supertools-config-'));
  clearConfigCache();
});

afterEach(() => {
  clearConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('loadSupertoolsConfig', () => {
  it('returns defaults when no config file exists', () => {
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config).toEqual({
        twig: { tags: {}, discovery: { vendor: false, maxFiles: 3000 } },
        lsp: { idleTimeoutMs: null, servers: [] },
        modules: { include: [], exclude: [] },
        gate: { steps: [] },
      });
      expect(result.path).toBeNull();
    }
  });

  it('parses a valid twig tag map', () => {
    writeConfig('{"twig":{"tags":{"my_tag":"block"}}}');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.twig.tags).toEqual({ my_tag: 'block' });
      expect(result.path).toBe(join(dir, '.supertools.json'));
    }
  });

  it('reloads on create, edit and delete without clearing the cache (#197)', () => {
    const first = loadSupertoolsConfig(dir);
    expect(first.ok && first.path).toBeNull();
    expect(first.ok && first.config.gate.steps).toEqual([]);

    writeConfig('{"twig":{"tags":{"v":"one"}}}');
    const created = loadSupertoolsConfig(dir);
    expect(created.ok && created.path).toBe(join(dir, '.supertools.json'));
    expect(created.ok && created.config.twig.tags).toEqual({ v: 'one' });

    writeConfig('{"twig":{"tags":{"v":"one-updated"}}}');
    const edited = loadSupertoolsConfig(dir);
    expect(edited.ok && edited.config.twig.tags).toEqual({ v: 'one-updated' });

    rmSync(join(dir, '.supertools.json'));
    const deleted = loadSupertoolsConfig(dir);
    expect(deleted.ok && deleted.path).toBeNull();
    expect(deleted.ok && deleted.config.twig.tags).toEqual({});
  });

  it('reloads a same-size edit when mtimeMs changes (#197, #194)', () => {
    const path = join(dir, '.supertools.json');
    writeFileSync(path, '{"twig":{"tags":{"v":"one"}}}', 'utf8');
    utimesSync(path, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const first = loadSupertoolsConfig(dir);
    expect(first.ok && first.config.twig.tags).toEqual({ v: 'one' });

    writeFileSync(path, '{"twig":{"tags":{"v":"two"}}}', 'utf8');
    utimesSync(path, new Date(1_700_000_060_000), new Date(1_700_000_060_000));
    const second = loadSupertoolsConfig(dir);
    expect(second.ok && second.config.twig.tags).toEqual({ v: 'two' });
  });

  it.skipIf(process.getuid?.() === 0)(
    'returns defaults without throwing when the config directory is unreadable (#197)',
    () => {
      writeConfig('{"twig":{"tags":{"v":"one"}}}');
      chmodSync(dir, 0o000);
      try {
        const result = loadSupertoolsConfig(dir);
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.path).toBeNull();
          expect(result.config).toEqual({
            twig: { tags: {}, discovery: { vendor: false, maxFiles: 3000 } },
            lsp: { idleTimeoutMs: null, servers: [] },
            modules: { include: [], exclude: [] },
            gate: { steps: [] },
          });
        }
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  );

  it('reports invalid JSON without throwing', () => {
    writeConfig('{not json');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('JSON');
    }
  });

  it('rejects a non-object root with the (root) key', () => {
    writeConfig('[]');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.key).toBe('(root)');
    }
  });

  it('rejects an array for twig', () => {
    writeConfig('{"twig":[]}');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.key).toBe('twig');
    }
  });

  it('rejects an array for twig.tags', () => {
    writeConfig('{"twig":{"tags":[]}}');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.key).toBe('twig.tags');
    }
  });

  it('rejects a non-string tag value and names the key', () => {
    writeConfig('{"twig":{"tags":{"x":5}}}');

    const result = loadSupertoolsConfig(dir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.key).toBe('twig.tags.x');
    }
  });
});

describe('loadSupertoolsConfig — twig discovery', () => {
  it('defaults discovery when the section is absent', () => {
    writeConfig('{"twig":{"tags":{}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.twig.discovery).toEqual({ vendor: false, maxFiles: 3000 });
  });

  it('parses vendor and maxFiles', () => {
    writeConfig('{"twig":{"discovery":{"vendor":true,"maxFiles":42}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.twig.discovery).toEqual({ vendor: true, maxFiles: 42 });
  });

  it('rejects a non-boolean vendor and names the key', () => {
    writeConfig('{"twig":{"discovery":{"vendor":"yes"}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('twig.discovery.vendor');
  });

  it('rejects a non-positive maxFiles and names the key', () => {
    writeConfig('{"twig":{"discovery":{"maxFiles":0}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('twig.discovery.maxFiles');
  });
});

describe('loadSupertoolsConfig — lsp', () => {
  it('parses idleTimeoutMs and server overrides', () => {
    writeConfig(
      JSON.stringify({
        lsp: {
          idleTimeoutMs: 1234,
          servers: [
            {
              id: 'typescript',
              command: ['custom-ts', '--stdio'],
              extensions: ['.ts'],
              markers: ['tsconfig.json'],
              rootMarkers: ['tsconfig.json'],
              rootStrategy: 'nearest',
              installHint: 'install it',
              disable: false,
            },
          ],
        },
      })
    );

    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.lsp.idleTimeoutMs).toBe(1234);
      expect(result.config.lsp.servers).toHaveLength(1);
      expect(result.config.lsp.servers[0].id).toBe('typescript');
      expect(result.config.lsp.servers[0].command).toEqual(['custom-ts', '--stdio']);
      expect(result.config.lsp.servers[0].rootStrategy).toBe('nearest');
    }
  });

  it('defaults lsp settings when the section is absent', () => {
    writeConfig('{"twig":{"tags":{}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.lsp).toEqual({ idleTimeoutMs: null, servers: [] });
  });

  it('rejects a non-numeric idleTimeoutMs and names the key', () => {
    writeConfig('{"lsp":{"idleTimeoutMs":"soon"}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('lsp.idleTimeoutMs');
  });

  it('rejects a server override without id', () => {
    writeConfig('{"lsp":{"servers":[{"command":["x"]}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('lsp.servers[0].id');
  });

  it('rejects an unknown rootStrategy', () => {
    writeConfig('{"lsp":{"servers":[{"id":"x","rootStrategy":"magic"}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('lsp.servers[0].rootStrategy');
  });
});

describe('loadSupertoolsConfig — modules', () => {
  it('defaults to empty include/exclude when the section is absent', () => {
    writeConfig('{"twig":{"tags":{}}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.modules).toEqual({ include: [], exclude: [] });
  });

  it('parses module include and exclude arrays', () => {
    writeConfig('{"modules":{"include":["imagelab","termlab"],"exclude":["php"]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.modules).toEqual({
      include: ['imagelab', 'termlab'],
      exclude: ['php'],
    });
  });

  it('defaults a missing include or exclude independently', () => {
    writeConfig('{"modules":{"include":["imagelab"]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.modules).toEqual({ include: ['imagelab'], exclude: [] });
  });

  it('rejects a non-object modules section and names the key', () => {
    writeConfig('{"modules":["imagelab"]}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('modules');
  });

  it('rejects a non-string include entry and names the key', () => {
    writeConfig('{"modules":{"include":[5]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('modules.include');
  });

  it('rejects a non-string exclude entry and names the key', () => {
    writeConfig('{"modules":{"exclude":"php"}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('modules.exclude');
  });
});

describe('loadSupertoolsConfig — gate', () => {
  it('defaults gate steps to an empty array', () => {
    writeConfig('{"modules":{"include":[]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok && result.config.gate).toEqual({ steps: [] });
  });

  it('parses valid gate.steps with cwd, env and timeoutMs', () => {
    writeConfig(
      JSON.stringify({
        gate: {
          steps: [
            { name: 'lint', command: ['bun', 'run', 'lint'] },
            {
              name: 'phpstan',
              command: ['php', 'vendor/bin/phpstan', 'analyse'],
              cwd: '/tmp/project',
              env: { XDEBUG_MODE: 'off' },
              timeoutMs: 120000,
            },
          ],
        },
      })
    );

    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.gate.steps).toHaveLength(2);
      expect(result.config.gate.steps[1]).toEqual({
        name: 'phpstan',
        command: ['php', 'vendor/bin/phpstan', 'analyse'],
        cwd: '/tmp/project',
        env: { XDEBUG_MODE: 'off' },
        timeoutMs: 120000,
      });
    }
  });

  it('rejects a non-array gate.steps and names the key', () => {
    writeConfig('{"gate":{"steps":"lint"}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('gate.steps');
  });

  it('rejects a step without a command and names the key', () => {
    writeConfig('{"gate":{"steps":[{"name":"lint"}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('gate.steps[0].command');
  });

  it('rejects an empty command and names the key', () => {
    writeConfig('{"gate":{"steps":[{"name":"lint","command":[]}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('gate.steps[0].command');
  });

  it('rejects a non-string env value and names the key', () => {
    writeConfig('{"gate":{"steps":[{"name":"x","command":["true"],"env":{"A":5}}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('gate.steps[0].env.A');
  });

  it('rejects a non-positive timeoutMs and names the key', () => {
    writeConfig('{"gate":{"steps":[{"name":"x","command":["true"],"timeoutMs":0}]}}');
    const result = loadSupertoolsConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.key).toBe('gate.steps[0].timeoutMs');
  });
});
