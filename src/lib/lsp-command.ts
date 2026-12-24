// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * `workspace/executeCommand` and the edits the server pushes while it runs.
 * The protocol does not say which command an edit belongs to, so commands run
 * one at a time and edits are accepted only while one is running.
 */

import { abortable } from './lsp-abort';
import type { LspWorkspaceEdit } from './lsp-client';

export interface SentCommand {
  response: Promise<unknown>;
  cancel: () => void;
}

export class CommandRunner {
  private queue: Promise<void> = Promise.resolve();
  private collecting: LspWorkspaceEdit[] | null = null;

  /** False when no command is waiting for edits: the server is told so. */
  accept(edit: LspWorkspaceEdit): boolean {
    this.collecting?.push(edit);
    return this.collecting !== null;
  }

  /**
   * Edits of one command. A failed, stopped or timed-out command yields none,
   * and the next one waits until the server has answered it, so that late edits
   * meet a closed door.
   */
  async run(
    send: () => SentCommand,
    signal: AbortSignal | undefined,
    timeout: number
  ): Promise<LspWorkspaceEdit[]> {
    let release = (): void => {};
    const done = new Promise<void>((resolve) => (release = resolve));
    const turn = this.queue;
    this.queue = turn.then(() => done);

    let sent: SentCommand | undefined;
    try {
      await abortable(turn, signal);
      signal?.throwIfAborted();
      const edits: LspWorkspaceEdit[] = [];
      this.collecting = edits;
      sent = send();
      const limit = AbortSignal.timeout(timeout);
      await abortable(
        sent.response,
        signal ? AbortSignal.any([signal, limit]) : limit,
        sent.cancel
      );
      return edits;
    } finally {
      this.collecting = null;
      if (sent) void sent.response.then(release, release);
      else release();
    }
  }
}
