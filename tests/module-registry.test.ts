import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildToolMap } from '../src/lib/modules/registry';
import type { RegistryLogger } from '../src/lib/modules/registry';
import { clearConfigCache } from '../src/lib/framework/config';

const fixture = (path: string) => new URL(`./fixtures/${path}`, import.meta.url).pathname;

function captureLogger() {
  const warnings: string[] = [];
  const logger: RegistryLogger = (level, message) => {
    if (level === 'warn') warnings.push(message);
  };
  return { warnings, logger };
}

describe('module registry — auto detection', () => {
  it('enables the php module for a composer project', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap(undefined, { directory: fixture('php/composer'), logger });
    const names = Object.keys(tools);

    expect(names).toHaveLength(21);
    expect(names).toContain('extract_method');
    expect(names).toContain('lsp_code_action');
    expect(names).toContain('lsp_diagnostics');
    expect(warnings).toHaveLength(0);
  });

  it('enables go without php refactoring tools', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap(undefined, { directory: fixture('go'), logger });
    const names = Object.keys(tools);

    expect(names).toContain('batch_edit');
    expect(names).toContain('sonar_search');
    expect(names).toContain('file_outline');
    expect(names).toContain('rename_symbol');
    expect(names).not.toContain('extract_method');
    expect(names).not.toContain('move_class');
  });

  it('enables rust without php refactoring tools', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap(undefined, { directory: fixture('rust'), logger });
    const names = Object.keys(tools);

    expect(names).toContain('batch_edit');
    expect(names).toContain('rename_symbol');
    expect(names).not.toContain('extract_method');
    expect(names).not.toContain('move_class');
  });

  it('enables the typescript module for a tsconfig project', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap(undefined, { directory: fixture('typescript'), logger });
    const names = Object.keys(tools);

    expect(names).toContain('batch_edit');
    expect(names).toContain('file_outline');
    expect(names).toContain('rename_symbol');
    expect(names).not.toContain('extract_method');
    expect(warnings).toHaveLength(0);
  });
});

describe('module registry — rename_symbol registration', () => {
  it('registers rename_symbol for php, go, rust and typescript', async () => {
    for (const module of ['php', 'go', 'rust', 'typescript']) {
      const tools = await buildToolMap({ modules: [module] }, { logger: () => {} });
      expect(Object.keys(tools)).toContain('rename_symbol');
    }
  });

  it('does not register rename_symbol for core only', async () => {
    const tools = await buildToolMap({ modules: ['core'] }, { logger: () => {} });
    expect(Object.keys(tools)).not.toContain('rename_symbol');
  });

  it('keeps exactly one rename_symbol key when all four modules are active', async () => {
    const tools = await buildToolMap(
      { modules: ['php', 'go', 'rust', 'typescript'] },
      { logger: () => {} }
    );
    expect(Object.keys(tools).filter((name) => name === 'rename_symbol')).toHaveLength(1);
  });
});

describe('module registry — explicit selection', () => {
  it('registers only the core module for modules:["core"]', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['core'] }, { logger });
    const names = Object.keys(tools);

    expect(names).toHaveLength(11);
    expect(names).not.toContain('sonar_search');
    expect(names).not.toContain('lsp_references');
  });

  it('registers both Symfony tools for modules:["symfony"]', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['symfony'] }, { logger });
    const names = Object.keys(tools);

    expect(names).toContain('symfony_service');
    expect(names).toContain('symfony_events');
  });

  it('pulls php in through shopware → symfony → php', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['shopware'] }, { logger });
    const names = Object.keys(tools);

    expect(names).toContain('extract_method');
    expect(names).toContain('rename_symbol');
    expect(names).toContain('move_class');
    expect(names).toContain('batch_edit');
  });

  it('pulls php in through symfony → php', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['symfony'] }, { logger });
    const names = Object.keys(tools);

    expect(names).toContain('extract_method');
    expect(names).toContain('move_class');
  });

  it('always unions in core for an explicit list', async () => {
    const { logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['php'] }, { logger });
    const names = Object.keys(tools);

    expect(names).toContain('batch_edit');
    expect(names).toContain('extract_method');
    expect(names).not.toContain('sonar_search');
  });
});

describe('module registry — disable option', () => {
  it('removes a known tool without warning', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap(
      { modules: 'auto', disable: ['sonar_search'] },
      { directory: fixture('php/composer'), logger }
    );

    expect(Object.keys(tools)).not.toContain('sonar_search');
    expect(Object.keys(tools)).toHaveLength(20);
    expect(warnings).toHaveLength(0);
  });

  it('warns instead of throwing for an unknown tool', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap(
      { modules: ['core'], disable: ['does_not_exist'] },
      { logger }
    );

    expect(Object.keys(tools)).toHaveLength(11);
    expect(warnings.some((warning) => warning.includes('does_not_exist'))).toBe(true);
  });
});

describe('module registry — invalid options', () => {
  it('warns and falls back to core for an unknown module id', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['nope'] }, { logger });
    const core = await buildToolMap({ modules: ['core'] }, { logger: () => {} });

    expect(warnings.some((warning) => warning.includes('nope'))).toBe(true);
    expect(Object.keys(tools).sort()).toEqual(Object.keys(core).sort());
    expect(Object.keys(tools)).toHaveLength(11);
  });

  it('fails closed to core for a string modules value', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap({ modules: 'core' }, { logger });
    const names = Object.keys(tools);

    expect(names).toHaveLength(11);
    expect(names).not.toContain('sonar_search');
    expect(names).not.toContain('lsp_references');
    expect(warnings.some((warning) => warning.includes('Invalid "modules" option'))).toBe(true);
  });

  it('fails closed to core for a mixed non-string array', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['core', 5] }, { logger });

    expect(Object.keys(tools)).toHaveLength(11);
    expect(warnings.some((warning) => warning.includes('Invalid "modules" option'))).toBe(true);
  });
});

describe('module registry — termlab', () => {
  it('registers the six termlab tools plus core', async () => {
    const tools = await buildToolMap({ modules: ['termlab'] }, { logger: () => {} });
    const names = Object.keys(tools);

    expect(names).toHaveLength(17);
    expect(names).toContain('trace_decode');
    expect(names).toContain('width_check');
    expect(names).toContain('term_checksum');
    expect(names).toContain('term_run');
    expect(names).toContain('trace_replay');
    expect(names).toContain('cell_history');
  });
});

describe('module registry — imagelab', () => {
  it('registers the six imagelab tools plus core', async () => {
    const tools = await buildToolMap({ modules: ['imagelab'] }, { logger: () => {} });
    const names = Object.keys(tools);

    expect(names).toHaveLength(17);
    for (const name of [
      'img_diff',
      'img_sample',
      'img_crop_scale',
      'img_compose',
      'sixel_decode',
      'contrast_check',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('does not enable imagelab in auto mode without golden snapshots', async () => {
    const tools = await buildToolMap(undefined, {
      directory: fixture('frameworks/empty'),
      logger: () => {},
    });

    expect(Object.keys(tools)).not.toContain('img_diff');
  });
});

describe('module registry — include option', () => {
  it('adds included modules on top of auto detection', async () => {
    const tools = await buildToolMap(
      { modules: 'auto', include: ['imagelab'] },
      { directory: fixture('frameworks/empty'), logger: () => {} }
    );
    const names = Object.keys(tools);

    expect(names).toContain('batch_edit');
    expect(names).toContain('img_diff');
    expect(names).not.toContain('extract_method');
  });

  it('adds included modules on top of an explicit list without auto detection', async () => {
    const tools = await buildToolMap(
      { modules: ['core'], include: ['termlab'] },
      { directory: fixture('php/composer'), logger: () => {} }
    );
    const names = Object.keys(tools);

    expect(names).toContain('term_run');
    expect(names).toContain('batch_edit');
    expect(names).not.toContain('extract_method');
  });

  it('applies disable after include', async () => {
    const tools = await buildToolMap(
      { modules: 'auto', include: ['imagelab'], disable: ['img_diff'] },
      { directory: fixture('frameworks/empty'), logger: () => {} }
    );
    const names = Object.keys(tools);

    expect(names).toContain('img_sample');
    expect(names).not.toContain('img_diff');
  });

  it('warns for an unknown include id and ignores it', async () => {
    const { warnings, logger } = captureLogger();
    const tools = await buildToolMap({ modules: ['core'], include: ['nope'] }, { logger });

    expect(warnings.some((warning) => warning.includes('nope'))).toBe(true);
    expect(Object.keys(tools)).toHaveLength(11);
  });

  it('warns for a non-array include option', async () => {
    const { warnings, logger } = captureLogger();
    await buildToolMap({ modules: ['core'], include: 'imagelab' }, { logger });

    expect(warnings.some((warning) => warning.includes('Invalid "include" option'))).toBe(true);
  });
});

describe('module registry — project .supertools.json modules', () => {
  let dir: string;

  function writeJson(name: string, value: unknown): void {
    writeFileSync(join(dir, name), JSON.stringify(value), 'utf8');
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'supertools-modules-'));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the project include on top of auto detection', async () => {
    writeJson('tsconfig.json', {});
    writeJson('.supertools.json', { modules: { include: ['imagelab'] } });

    const tools = await buildToolMap(undefined, { directory: dir, logger: () => {} });
    const names = Object.keys(tools);

    expect(names).toContain('img_diff');
    expect(names).toContain('rename_symbol');
  });

  it('removes a project-excluded module from auto detection', async () => {
    writeJson('composer.json', { require: {} });
    writeJson('tsconfig.json', {});
    writeJson('.supertools.json', { modules: { exclude: ['php'] } });

    const tools = await buildToolMap(undefined, { directory: dir, logger: () => {} });
    const names = Object.keys(tools);

    expect(names).not.toContain('extract_method');
    expect(names).not.toContain('move_class');
    expect(names).toContain('rename_symbol');
  });

  it('applies include before exclude', async () => {
    writeJson('.supertools.json', { modules: { include: ['imagelab'], exclude: ['imagelab'] } });

    const tools = await buildToolMap(undefined, { directory: dir, logger: () => {} });

    expect(Object.keys(tools)).not.toContain('img_diff');
  });

  it('resolves dependencies of a project-included module', async () => {
    writeJson('.supertools.json', { modules: { include: ['typescript'] } });

    const tools = await buildToolMap({ modules: ['core'] }, { directory: dir, logger: () => {} });
    const names = Object.keys(tools);

    expect(names).toContain('rename_symbol');
    expect(names).toContain('file_outline');
  });

  it('cannot exclude core', async () => {
    writeJson('.supertools.json', { modules: { exclude: ['core'] } });

    const tools = await buildToolMap({ modules: ['core'] }, { directory: dir, logger: () => {} });
    const names = Object.keys(tools);

    expect(names).toHaveLength(11);
    expect(names).toContain('batch_edit');
  });

  it('warns for an unknown module id in the project config', async () => {
    writeJson('.supertools.json', { modules: { include: ['nope'] } });
    const { warnings, logger } = captureLogger();

    await buildToolMap({ modules: ['core'] }, { directory: dir, logger });

    expect(warnings.some((warning) => warning.includes('nope'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('.supertools.json'))).toBe(true);
  });

  it('warns for an invalid project config and keeps the plugin selection', async () => {
    writeFileSync(join(dir, '.supertools.json'), '{broken', 'utf8');
    const { warnings, logger } = captureLogger();

    const tools = await buildToolMap({ modules: ['core'] }, { directory: dir, logger });

    expect(Object.keys(tools)).toHaveLength(11);
    expect(warnings.some((warning) => warning.includes('JSON'))).toBe(true);
  });

  // Calling buildToolMap again is a fresh build, not a runtime reload of an already-built tool map.
  it('rebuilds the tool map when .supertools.json changes (#197)', async () => {
    writeJson('.supertools.json', { modules: { include: ['imagelab'] } });
    const first = await buildToolMap({ modules: ['core'] }, { directory: dir, logger: () => {} });

    writeJson('.supertools.json', { modules: { include: ['termlab', 'imagelab'] } });
    const second = await buildToolMap({ modules: ['core'] }, { directory: dir, logger: () => {} });

    expect(Object.keys(first)).toContain('img_diff');
    expect(Object.keys(second)).toContain('img_diff');
    expect(Object.keys(second)).toContain('term_run');
  });
});

describe('module registry — resolution log', () => {
  it('reports the resolved module list through the logger', async () => {
    const info: string[] = [];
    await buildToolMap(
      { modules: 'auto', include: ['imagelab'] },
      {
        directory: fixture('frameworks/empty'),
        logger: (level, message) => {
          if (level === 'info') info.push(message);
        },
      }
    );

    const line = info.find((message) => message.startsWith('Resolved modules'));
    expect(line).toBeDefined();
    expect(line).toContain('core');
    expect(line).toContain('imagelab');
    expect(line).toContain('frameworks/empty');
  });
});
