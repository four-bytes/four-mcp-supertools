// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { logDebugEvent } from '../lib/debug-logger';
import { describeDoctrineEntity } from '../lib/entity/doctrine';
import { renderEntity } from '../lib/entity/model';
import { detectFramework } from '../lib/framework/detect';

/** A Doctrine project need not be a Symfony one: then there is no console. */
function composerRoot(start: string): string | null {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'composer.json'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export const entityDescribeTool = tool({
  description:
    'Describe a Doctrine entity in one call: fields, types, flags, associations with owning/inverse side, table and indexes. Look it up by class, short name or table. Uses doctrine:mapping:describe, with a fallback to the #[ORM\\…] attributes marked incomplete.',

  args: {
    entity: tool.schema.string().describe('Entity class (FQCN or short name) or table name'),
    directory: tool.schema
      .string()
      .optional()
      .describe('Project directory to inspect (defaults to the project directory).'),
  },

  async execute(args, ctx) {
    const start = (args.directory as string | undefined) ?? ctx.directory;
    const framework = detectFramework(start);
    const root = framework.root ?? composerRoot(start);
    if (!root) {
      return {
        title: 'Entity',
        output: 'No composer.json found above this path.',
        metadata: { found: false },
      };
    }

    const result = await describeDoctrineEntity(args.entity, {
      root,
      consolePath: framework.consolePath,
    });
    logDebugEvent('entity_describe.complete', { root, found: result.found });

    if (!result.found) {
      const near = result.matches.map((name) => `\n  ${name}`).join('');
      return {
        title: 'Entity',
        output: `${result.reason}${near ? `\nclosest:${near}` : ''}`,
        metadata: { found: false },
      };
    }
    return {
      title: 'Entity',
      output: renderEntity(result.entity),
      metadata: { found: true, source: result.entity.source },
    };
  },
});
