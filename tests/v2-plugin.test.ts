// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { tool } from '@opencode-ai/plugin';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import supertools from '../src/four-opencode-supertools';
import { buildToolMap } from '../src/lib/modules/registry';
import { toV2Registration } from '../src/lib/v2-adapter';
import type { V2ExecuteContext, V2ToolRegistration } from '../src/lib/v2-adapter';
import { getLspRegistry, resetLspRegistry } from '../src/lib/lsp-registry';
import { mockLspServer } from './helpers';

const phpFixture = new URL('./fixtures/php/composer', import.meta.url).pathname;

const executeContext: V2ExecuteContext = {
  sessionID: 'session',
  messageID: 'message',
  agent: 'build',
  signal: new AbortController().signal,
};

function fakeContext(options: Record<string, unknown> = {}) {
  const registered: V2ToolRegistration[] = [];
  const context = {
    options,
    location: { directory: phpFixture, project: { directory: phpFixture } },
    tool: {
      transform: async (
        callback: (editor: { add: (tool: V2ToolRegistration) => void }) => void
      ) => {
        callback({ add: (tool) => registered.push(tool) });
      },
    },
  };
  return { context, registered };
}

/** Spawn one mock LSP client into the process-wide registry and return its handles. */
function poolFakeClient() {
  const dir = mkdtempSync(join(tmpdir(), 'supertools-v2-dispose-'));
  const marker = join(dir, 'exit.marker');
  const file = join(dir, 'plugin', 'main.fake');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '', 'utf8');

  const registry = getLspRegistry(
    [
      {
        id: 'fake',
        command: ['bun', '-e', mockLspServer(marker)],
        languageId: 'fake',
        extensions: ['.fake'],
      },
    ],
    { idleTimeoutMs: -1 }
  );
  const resolved = registry.resolveServer(file, { configRoot: dir });
  return { dir, marker, registry, resolved };
}

beforeEach(() => resetLspRegistry());
afterEach(() => resetLspRegistry());

describe('dual V1/V2 default export', () => {
  it('exposes a V2 id + setup and the V1 server entrypoint', () => {
    expect(supertools.id).toBe('four-mcp-supertools');
    expect(typeof supertools.setup).toBe('function');
    expect(typeof supertools.server).toBe('function');
  });

  it('returns a cleanup that disposes the pooled LSP clients', async () => {
    const { dir, marker, registry, resolved } = poolFakeClient();

    try {
      expect(resolved).not.toBeNull();
      expect(registry.poolSize).toBe(1);
      expect(existsSync(marker)).toBe(false);

      const { context } = fakeContext();
      const cleanup = await supertools.setup(context as never);
      expect(typeof cleanup).toBe('function');
      // Setup alone leaves running clients alone; only the cleanup shuts them down.
      expect(registry.poolSize).toBe(1);
      expect(existsSync(marker)).toBe(false);

      await (cleanup as () => Promise<void>)();

      expect(registry.poolSize).toBe(0);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('V2 tool registration', () => {
  it('registers the same tool names as V1', async () => {
    const { context, registered } = fakeContext();
    await supertools.setup(context as never);

    const v1Names = Object.keys(await buildToolMap({}, { directory: phpFixture })).sort();
    expect(registered.map((tool) => tool.name).sort()).toEqual(v1Names);
    expect(registered.length).toBe(21);
  });

  it('publishes object JSON Schemas without the $schema dialect marker', async () => {
    for (const options of [{}, { include: ['termlab'] }]) {
      const { context, registered } = fakeContext(options);
      await supertools.setup(context as never);

      const v1Names = Object.keys(
        await buildToolMap(options, { directory: phpFixture, worktree: phpFixture })
      ).sort();
      expect(registered.map((tool) => tool.name).sort()).toEqual(v1Names);
      if (Object.keys(options).length === 0) {
        expect(registered.length).toBe(21);
      }

      for (const tool of registered) {
        const schema = tool.input as Record<string, unknown>;
        expect(schema.type).toBe('object');
        expect(typeof schema.properties).toBe('object');
        expect(schema.properties).not.toBeNull();
        expect(Array.isArray(schema.properties)).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(schema, '$schema')).toBe(false);
      }
    }
  });

  it('registers exactly the V1 server() tool-map names', async () => {
    const { context, registered } = fakeContext();
    await supertools.setup(context as never);

    const hooks = await supertools.server({
      client: {},
      directory: phpFixture,
      worktree: phpFixture,
    } as never);

    const v1Names = Object.keys(hooks.tool ?? {}).sort();
    expect(v1Names.length).toBe(21);
    expect(registered.map((tool) => tool.name).sort()).toEqual(v1Names);
  });

  it('publishes object JSON Schemas that keep optional fields optional', async () => {
    const { context, registered } = fakeContext({ include: ['termlab'] });
    await supertools.setup(context as never);

    const termRun = registered.find((tool) => tool.name === 'term_run');
    expect(termRun).toBeDefined();

    const schema = termRun?.input as {
      type: string;
      properties: Record<string, { default?: unknown; anyOf?: unknown[] }>;
      required?: string[];
    };
    expect(schema.type).toBe('object');
    expect([...(schema.required ?? [])].sort()).toEqual(['command', 'steps']);
    expect(schema.properties.width.default).toBe(120);
    expect(schema.properties.command.anyOf).toHaveLength(2);
    expect(schema.required).not.toContain('width');
  });

  it('applies zod defaults and normalises object results in execute', async () => {
    const { context, registered } = fakeContext({ modules: ['termlab'] });
    await supertools.setup(context as never);

    const widthCheck = registered.find((tool) => tool.name === 'width_check');
    expect(widthCheck).toBeDefined();

    const result = await widthCheck?.execute({ text: 'a' }, executeContext);
    expect(typeof result?.content).toBe('string');
    expect(result?.content).toContain('a');
    expect(result?.metadata).toBeDefined();
  });

  it('routes registry diagnostics to the plugin debug log', () => {
    const home = mkdtempSync(join(tmpdir(), 'supertools-v2-log-'));
    try {
      const entry = new URL('../src/four-opencode-supertools.ts', import.meta.url).href;
      const script = `
        const { default: supertools } = await import(${JSON.stringify(entry)});
        await supertools.setup({
          options: { modules: 'not-an-array' },
          location: {
            directory: ${JSON.stringify(phpFixture)},
            project: { directory: ${JSON.stringify(phpFixture)} },
          },
          tool: { transform: async (callback) => { callback({ add() {} }); } },
        });
      `;
      const result = spawnSync('bun', ['-e', script], {
        env: { ...process.env, HOME: home, CC_DEBUG: 'true' },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);

      const logDir = join(home, '.cache', 'opencode', 'four-mcp-supertools');
      const events = readdirSync(logDir)
        .filter((file) => file.endsWith('.jsonl'))
        .flatMap((file) =>
          readFileSync(join(logDir, file), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        );
      expect(
        events.some(
          (event) =>
            event.type === 'modules.diagnostic' &&
            event.level === 'warn' &&
            typeof event.message === 'string' &&
            event.message.includes('Invalid "modules" option')
        )
      ).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('V2 adapter', () => {
  it('re-parses input through the zod object so defaults apply', async () => {
    const definition = tool({
      description: 'default probe',
      args: {
        count: tool.schema.number().default(7),
        label: tool.schema.string().optional(),
      },
      async execute(args) {
        return `${args.count}:${String(args.label)}`;
      },
    });

    const registration = toV2Registration('probe', definition, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    const result = await registration.execute({}, executeContext);
    expect(result).toEqual({ content: '7:undefined' });
  });

  it('rejects a null payload instead of treating it as no arguments', async () => {
    // Only an all-optional schema distinguishes the two: `null ?? {}` used to
    // pass validation as a zero-argument call.
    const definition = tool({
      description: 'optional probe',
      args: {
        text: tool.schema.string().optional(),
      },
      async execute(args) {
        return String(args.text);
      },
    });

    const registration = toV2Registration('optional', definition, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    await expect(registration.execute(null, executeContext)).rejects.toThrow();
  });

  it('treats undefined as no arguments only when the schema allows a zero-arg call', async () => {
    const zeroArg = tool({
      description: 'zero-arg probe',
      args: {},
      async execute() {
        return 'ok';
      },
    });
    const zeroArgRegistration = toV2Registration('zero-arg', zeroArg, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    await expect(zeroArgRegistration.execute(undefined, executeContext)).resolves.toEqual({
      content: 'ok',
    });

    const requiresArgs = tool({
      description: 'required probe',
      args: {
        text: tool.schema.string(),
      },
      async execute(args) {
        return args.text;
      },
    });
    const requiresArgsRegistration = toV2Registration('requires-args', requiresArgs, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    await expect(requiresArgsRegistration.execute(undefined, executeContext)).rejects.toThrow();
  });

  it('maps the captured location and abort signal onto the V1 context', async () => {
    const definition = tool({
      description: 'context probe',
      args: {},
      async execute(_args, ctx) {
        return `${ctx.directory}|${ctx.worktree}|${ctx.abort === executeContext.signal}`;
      },
    });

    const registration = toV2Registration('context', definition, {
      directory: '/project',
      worktree: '/project/root',
    });
    const result = await registration.execute({}, executeContext);
    expect(result).toEqual({ content: '/project|/project/root|true' });
  });

  it('normalises a string result to { content }', async () => {
    const definition = tool({
      description: 'string result probe',
      args: {},
      async execute() {
        return 'plain output';
      },
    });

    const registration = toV2Registration('string-result', definition, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    const result = await registration.execute({}, executeContext);
    expect(result).toEqual({ content: 'plain output' });
  });

  it('normalises { output, metadata } to { content, metadata }', async () => {
    const definition = tool({
      description: 'object result probe',
      args: {},
      async execute() {
        return { output: 'body', metadata: { ok: true, count: 3 } };
      },
    });

    const registration = toV2Registration('object-result', definition, {
      directory: phpFixture,
      worktree: phpFixture,
    });
    const result = await registration.execute({}, executeContext);
    expect(result).toEqual({ content: 'body', metadata: { ok: true, count: 3 } });
  });
});
