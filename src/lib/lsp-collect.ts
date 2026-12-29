// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Diagnostics for the files one write changed. All of them are handed to their
 * servers before any answer is read: a rename in one file and its caller in the
 * next are only right together.
 */

import type { Diagnostic, LspClient } from './lsp-client';

/**
 * `checked` is the only state that may be read as "these are all the problems".
 * `indexing` and `timeout` carry what arrived so far, which may be nothing.
 *
 * Limits: a server that publishes without a version and in passes can have a
 * late pass about the text before taken for the new one. A server that only
 * answers when asked (pull) never confirms a clean file: it ends as `timeout`,
 * or with `takePull` as `pulled` as soon as its answer is there.
 */
export type CheckState =
  | 'checked'
  | 'pulled'
  | 'unconfirmed'
  | 'indexing'
  | 'timeout'
  | 'unavailable';

export interface ChangedDocument {
  uri: string;
  text: string;
  languageId: string;
  /** null when no server is configured or installed for the file. */
  client: LspClient | null;
}

export interface DocumentCheck {
  uri: string;
  state: CheckState;
  diagnostics: Diagnostic[];
}

export interface Collected {
  files: DocumentCheck[];
  /**
   * Unchanged files with errors, at most `maxOthers`, as the server last
   * published them: it may not have looked at them again since this write, and
   * a server that is only asked (pull) reports none.
   */
  others: Array<{ uri: string; diagnostics: Diagnostic[] }>;
  othersOmitted: number;
}

export interface CollectOptions {
  /** Upper bound for the whole collection. */
  timeoutMs?: number;
  /** How long an answer has to stand unchanged, for servers that report in passes. */
  settleMs?: number;
  maxOthers?: number;
  /** Stops the waiting: the files then carry what had arrived. */
  signal?: AbortSignal;
  /** Stop waiting for a file once the server has answered the pull. */
  takePull?: boolean;
}

const DEFAULTS = { timeoutMs: 5000, settleMs: 300, maxOthers: 5 };
const POLL_MS = 25;
const PULL_EVERY_MS = 250;

// Not the wall clock, which may be set back while we wait.
const now = (): number => globalThis.performance.now();
const hasPull = (client: LspClient): boolean => Boolean(client.capabilities?.diagnosticProvider);

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Waits for the answer about the version that was sent. A list with errors is
 * an answer wherever it comes from. An empty one counts only when the server
 * published it: some answer a pull with nothing while they are still reading.
 */
async function answer(
  client: LspClient,
  uri: string,
  version: number,
  deadline: number,
  settleMs: number,
  signal?: AbortSignal,
  takePull?: boolean
): Promise<DocumentCheck> {
  let pulled: Diagnostic[] = [];
  let answered = false;
  let pulling = false;
  let nextPull = 0;
  let seen = '';
  let since = 0;
  let latest: Diagnostic[] = [];

  while (now() < deadline && !signal?.aborted) {
    if (!client.isRunning) return { uri, state: 'unavailable', diagnostics: [] };
    // Not awaited: a request that hangs must not stop the reading of pushes.
    if (hasPull(client) && !pulling && now() >= nextPull) {
      pulling = true;
      nextPull = now() + PULL_EVERY_MS;
      client.documentDiagnostic(uri, deadline - now()).then(
        (result) => {
          pulling = false;
          if (result && client.documentVersion(uri) === version) {
            pulled = result;
            answered = true;
          }
        },
        () => {} // no pull, then only pushes count
      );
    }
    // A newer write took the document over: this one can no longer be answered.
    if (client.documentVersion(uri) !== version) {
      latest = [];
      break;
    }

    const pushed = client.currentDiagnostics(uri);
    const current = pushed?.length ? pushed : pulled.length ? pulled : pushed;
    // While it is still busy its answer may be about an unread project.
    if (takePull && answered && !client.busy)
      return { uri, state: 'pulled', diagnostics: current ?? [] };
    if (current) {
      latest = current;
      const shape = JSON.stringify(current);
      if (shape !== seen || client.busy) {
        seen = shape;
        since = now();
      } else if (now() - since >= settleMs) {
        return { uri, state: 'checked', diagnostics: current };
      }
    }
    await Bun.sleep(Math.min(POLL_MS, Math.max(0, deadline - now())));
  }
  let held = false;
  if (!latest.length && client.documentVersion(uri) === version) {
    latest = client.heldDiagnostics(uri);
    held = latest.length > 0;
  }
  const state = client.busy ? 'indexing' : held ? 'unconfirmed' : 'timeout';
  return { uri, state, diagnostics: latest };
}

export async function collectDiagnostics(
  changed: ChangedDocument[],
  options: CollectOptions = {}
): Promise<Collected> {
  const { timeoutMs, settleMs, maxOthers, signal, takePull } = { ...DEFAULTS, ...options };
  const deadline = now() + timeoutMs;

  // Every file first, and then each is read as soon as its own server has it:
  // one that never starts must not use up the time of the others.
  const sent = changed.map(({ uri, text, languageId, client }) => ({
    uri,
    client,
    version: client
      ? within(client.openDocument(uri, text, languageId), deadline - now())
      : Promise.resolve(undefined),
  }));

  const files = await Promise.all(
    sent.map(async ({ uri, client, version: handedOver }): Promise<DocumentCheck> => {
      const version = await handedOver;
      if (!client || !client.isRunning) return { uri, state: 'unavailable', diagnostics: [] };
      // Still in its handshake when the time was up.
      if (version === undefined) return { uri, state: 'indexing', diagnostics: [] };
      return answer(client, uri, version, deadline, settleMs, signal, takePull);
    })
  );

  const mine = new Set(changed.map((one) => one.uri));
  const others: Collected['others'] = [];
  const seen = new Set(mine);
  for (const client of new Set(changed.map((one) => one.client))) {
    for (const uri of client?.diagnosedUris() ?? []) {
      if (seen.has(uri)) continue;
      const errors = client!.getDiagnostics(uri).filter((d) => d.severity === 1);
      if (!errors.length) continue;
      seen.add(uri);
      others.push({ uri, diagnostics: errors });
    }
  }
  others.sort((a, b) => a.uri.localeCompare(b.uri));

  return {
    files,
    others: others.slice(0, maxOthers),
    othersOmitted: Math.max(0, others.length - maxOthers),
  };
}
