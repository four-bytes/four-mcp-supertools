// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { existsSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { logDebugEvent } from '../lib/debug-logger';
import { currentSignal, stoppable } from '../lib/lsp-abort';
import { GENERATED_HINT, gatherReferences, toRelativePath, uriToPath } from '../lib/lsp-gather';
import { getLspRegistry } from '../lib/lsp-registry.js';
import type { ResolvedServer } from '../lib/lsp-registry.js';
import { SIBLINGS } from '../lib/lsp-coverage';
import {
  findCandidates,
  findMentions,
  inContainer,
  matchSymbols,
  MAX_MENTIONS,
  parseQuery,
} from '../lib/lsp-symbols';
import type { Declaration, Mention } from '../lib/lsp-symbols';
import { outsideProjectHint, projectFilter, resolveInProject } from '../lib/project-boundary';

const DEFAULT_MAX_REFERENCES = 100;
/** Files asked for their symbols in one call. */
const MAX_FILES = 40;
/** Beyond this no further file is asked. */
const SEARCH_LIMIT_MS = 60_000;
const MAX_MATCHES = 30;
const MAX_DOC_CHARS = 1500;

interface Match extends Declaration {
  path: string;
  server: ResolvedServer;
}

function answer(output: Record<string, unknown>) {
  return {
    title: 'Symbol Lookup',
    output: JSON.stringify(output),
    metadata: { available: output['available'] === true },
  };
}

/** What the server at one of the uses says about a name declared elsewhere. */
async function signatureAt(mention: Mention, baseDir: string): Promise<string> {
  const server = getLspRegistry().resolveServer(mention.path, { configRoot: baseDir });
  if (!server || (await server.client.failure()) !== null) return '';
  try {
    const uri = pathToFileURL(mention.path).href;
    await server.client.openDocument(uri, await Bun.file(mention.path).text(), server.languageId);
    await server.client.settle();
    const hover = await server.client.hover(uri, mention.line, mention.character);
    return hover?.contents.trim().slice(0, MAX_DOC_CHARS) ?? '';
  } catch {
    currentSignal()?.throwIfAborted();
    return '';
  }
}

/** No declaration here (a dependency, or a server that cannot tell): the uses by text. */
async function withoutDeclaration(mentions: Mention[], baseDir: string) {
  const shown = mentions.slice(0, MAX_MENTIONS);
  const uses: Record<string, string[]> = {};
  for (const mention of shown) {
    const file = toRelativePath(mention.path, baseDir);
    (uses[file] ??= []).push(`${mention.line + 1}:${mention.character + 1}`);
  }
  const signature = await signatureAt(shown[0], baseDir);
  return {
    ...(signature ? { signature } : {}),
    mentions: uses,
    more: mentions.length > shown.length,
  };
}

const symbolLookupDefinition = tool({
  description:
    'Look up a function, method, class or type by name, without knowing its position: signature, doc, all uses grouped by file, implementations. Several declarations of the name are listed to choose from. `complete: false` means there may be more.',

  args: {
    name: tool.schema.string().describe('Name, or Class::method / Type.method'),
    path: tool.schema
      .string()
      .optional()
      .describe('File or folder that declares it (default: the whole checkout)'),
    limit: tool.schema
      .number()
      .optional()
      .default(DEFAULT_MAX_REFERENCES)
      .describe('Maximum number of uses to return (default: 100)'),
    directory: tool.schema
      .string()
      .optional()
      .describe('Checkout or worktree to search (defaults to the project directory).'),
  },

  async execute(args, ctx) {
    const { name, limit = DEFAULT_MAX_REFERENCES } = args;
    const root = ctx.directory ?? process.cwd();
    const requested = (args.directory as string | undefined) ?? root;
    const baseDir = resolveInProject(root, requested);
    const scope = baseDir && resolveInProject(root, (args.path as string) ?? baseDir, baseDir);
    if (!baseDir || !scope) {
      return answer({
        available: false,
        hint: outsideProjectHint(baseDir ? (args.path as string) : requested),
      });
    }
    const query = parseQuery(name);
    if (!query) return answer({ available: false, hint: `Not a symbol name: ${name}` });

    if (!existsSync(scope)) {
      const missing = (args.path as string | undefined) ?? requested;
      return answer({ available: false, hint: `No such file or folder: ${missing}` });
    }

    const registry = getLspRegistry();
    const extensions = registry
      .extensions(baseDir)
      .flatMap((extension) => [extension, ...(SIBLINGS[extension] ?? [])]);
    const candidates = await findCandidates(root, scope, query.name, [...new Set(extensions)]);
    if (!candidates) {
      return answer({
        available: false,
        hint: 'Not a git checkout: pass the declaring file as `path`.',
      });
    }

    /** Declarations of the name; `named` are those that also fit the container. */
    const all: Match[] = [];
    const named: Match[] = [];
    // one reason per file type is enough
    const problems = new Map<string, string>();
    const report = (path: string, reason: string): void => {
      if (!problems.has(extname(path))) problems.set(extname(path), reason);
    };
    const deadline = Date.now() + SEARCH_LIMIT_MS;
    let asked = 0;
    let unchecked = candidates.skipped;
    let unasked = 0;
    // Files without a line that looks like a declaration only when the others had none.
    for (const group of [candidates.likely, candidates.other, candidates.fallback]) {
      if (named.length > 0) {
        unasked += group === candidates.other ? group.length : 0;
        continue;
      }
      for (const path of group) {
        ctx.abort?.throwIfAborted();
        if (asked >= MAX_FILES || Date.now() > deadline) {
          unchecked++;
          continue;
        }
        const server = registry.resolveServer(path, { configRoot: baseDir });
        if (!server) {
          unchecked++;
          if (registry.findConfig(path, baseDir)) {
            report(path, `language server ${registry.whyUnavailable(path, baseDir)}`);
          }
          continue;
        }
        asked++;
        const failure = await server.client.failure();
        if (failure !== null) {
          unchecked++;
          report(path, `language server failed to start: ${failure}`);
          continue;
        }
        const text = await Bun.file(path).text();
        const lines = text.split('\n');
        const uri = pathToFileURL(path).href;
        let symbols: unknown[];
        try {
          await server.client.openDocument(uri, text, server.languageId);
          symbols = await server.client.documentSymbolOrThrow(uri, 30000);
        } catch (err: unknown) {
          ctx.abort?.throwIfAborted();
          unchecked++;
          report(path, `no symbols (${err instanceof Error ? err.message : String(err)})`);
          continue;
        }
        for (const declaration of matchSymbols(symbols, lines, query)) {
          const match = { ...declaration, path, server };
          all.push(match);
          if (query.container === null || inContainer(declaration, lines, query.container)) {
            named.push(match);
          }
        }
      }
    }
    // A container that fits nothing must not read as "no such name".
    const elsewhere = named.length === 0 && all.length > 0;
    const matches = elsewhere ? all : named;
    logDebugEvent('symbol_lookup.matches', { name, asked, unasked, matches: matches.length });

    const notes = [...problems].map(([extension, reason]) => `${extension}: ${reason}.`);
    if (unchecked > 0) notes.push(`${unchecked} file(s) with the name were not checked.`);
    const place = (match: Match): string =>
      `${toRelativePath(match.path, baseDir)}:${match.line + 1}:${match.character + 1}`;

    // Mentions and uses are never searched in generated files.
    const leftOut =
      candidates.generated > 0 ||
      (candidates.fallback.length > 0 &&
        !matches.some((match) => candidates.fallback.includes(match.path)));

    if (matches.length === 0) {
      if (leftOut) notes.push(GENERATED_HINT);
      const mentions = await findMentions([...candidates.likely, ...candidates.other], query);
      const found = mentions.length > 0 ? await withoutDeclaration(mentions, baseDir) : null;
      const reason =
        problems.size > 0
          ? `"${query.name}" could not be looked up. This does not mean it does not exist or is unused.`
          : `No declaration of "${query.name}" found in the checkout (it may come from a dependency). This does not mean it is unused.`;
      if (found) {
        notes.unshift(
          `\`mentions\` are text matches, not confirmed uses of one symbol${found.more ? `; only the first ${MAX_MENTIONS} are listed` : ''}.`
        );
      }
      ctx.abort?.throwIfAborted();
      return answer({
        available: problems.size === 0,
        name,
        matches: [],
        ...(found
          ? {
              ...(found.signature ? { signature: found.signature } : {}),
              mentions: found.mentions,
            }
          : {}),
        complete: !found && unchecked === 0 && candidates.generated === 0,
        hint: [reason, ...notes].join(' '),
      });
    }
    if (matches.length > 1 || elsewhere) {
      if (leftOut) notes.push(GENERATED_HINT);
      if (elsewhere) notes.unshift(`None of them is in "${query.container}".`);
      else notes.unshift('Several declarations: name one with `path` or as Container.name.');
      if (matches.length > MAX_MATCHES) notes.push(`${matches.length - MAX_MATCHES} more.`);
      return answer({
        available: true,
        name,
        matches: matches.slice(0, MAX_MATCHES).map((match) => ({
          at: place(match),
          kind: match.kind,
          ...(match.container ? { in: match.container } : {}),
        })),
        complete: !elsewhere && unchecked + unasked === 0 && matches.length <= MAX_MATCHES,
        hint: notes.join(' '),
      });
    }

    const match = matches[0];
    const { client, extensions: own } = match.server;
    const uri = pathToFileURL(match.path).href;
    const gathered = await gatherReferences({
      client,
      uri,
      line: match.line,
      character: match.character,
      word: query.name,
      root,
      baseDir,
      dir: dirname(match.path),
      extensions: own ?? [extname(match.path)],
      limit: Math.max(1, Math.floor(limit)) || DEFAULT_MAX_REFERENCES,
      generated: candidates.generated,
    });
    const hover = await client.hover(uri, match.line, match.character).catch(() => null);
    const implementations = ['method', 'interface', 'class'].includes(match.kind)
      ? await client.implementations(uri, match.line, match.character)
      : [];
    if (implementations === null) {
      notes.push('Implementations could not be determined by this language server.');
    }
    ctx.abort?.throwIfAborted();

    const output: Record<string, unknown> = {
      available: true,
      name,
      definition: {
        at: place(match),
        kind: match.kind,
        ...(match.container ? { in: match.container } : {}),
        signature: hover?.contents.trim().slice(0, MAX_DOC_CHARS) ?? '',
      },
    };

    const inProject = projectFilter(root);
    const others = (implementations ?? [])
      .map((loc) => ({ path: uriToPath(loc.uri), line: loc.range.start.line }))
      .filter(
        (loc) => inProject(loc.path) && !(loc.path === match.path && loc.line === match.line)
      );
    if (others.length > 0) {
      output['implementations'] = others.map(
        (loc) => `${toRelativePath(loc.path, baseDir)}:${loc.line + 1}`
      );
    }

    if ('failed' in gathered) {
      output['complete'] = false;
      if (candidates.generated > 0) notes.push(GENERATED_HINT);
      notes.unshift(
        `No answer about the uses (${gathered.failed}). This does not mean it is unused.`
      );
    } else {
      const uses: Record<string, string[]> = {};
      for (const use of gathered.references) {
        (uses[use.file] ??= []).push(`${use.line}:${use.character}`);
      }
      output['uses'] = uses;
      output['complete'] = gathered.complete && unchecked === 0;
      if (gathered.unconfirmed) output['unconfirmed'] = gathered.unconfirmed;
      if (gathered.hint) notes.unshift(gathered.hint);
    }
    if (notes.length > 0) output['hint'] = notes.join(' ');
    return answer(output);
  },
});

export const symbolLookupTool = stoppable(symbolLookupDefinition);
