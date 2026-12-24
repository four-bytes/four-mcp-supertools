// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Carries a tool call's AbortSignal down to the LSP requests it makes, without
 * threading it through every client method. Work shared between callers (server
 * start and stop) must not be bound to it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolContext } from '@opencode-ai/plugin';

const storage = new AsyncLocalStorage<AbortSignal | undefined>();

/** Run one tool call under its signal; an already stopped call does nothing. */
export async function withAbort<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>
): Promise<T> {
  signal?.throwIfAborted();
  return storage.run(signal, work);
}

export function currentSignal(): AbortSignal | undefined {
  return storage.getStore();
}

/**
 * Stop waiting for `work` when the signal fires. `work` itself keeps running;
 * `onAbort` releases whatever belongs to this caller alone.
 */
export function abortable<T>(
  work: Promise<T>,
  // No default: an explicit `undefined` must mean "not bound to any caller".
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      onAbort?.();
      reject(signal.reason as Error);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Bind a whole tool definition: each call runs under its context's signal. */
export function stoppable<
  D extends { execute: (args: never, context: ToolContext) => Promise<unknown> },
>(definition: D): D {
  const execute = definition.execute as (args: unknown, context: ToolContext) => Promise<unknown>;
  const bound = (args: unknown, context: ToolContext): Promise<unknown> =>
    withAbort(context.abort, () => execute(args, context));
  return { ...definition, execute: bound as D['execute'] };
}
