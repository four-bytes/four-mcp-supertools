// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Commands the tools start. A server that ends takes them along (#214): there each
 * gets its own process group, so that their children go too. The CLI and the
 * plugin leave them in their own group, so that Ctrl-C still reaches them.
 */

/** Running commands; true for one that leads its own process group. */
const running = new Map<number, boolean>();
const cleanups = new Set<() => void>();
let ownGroups = false;
let refusing = false;

/** For a server that ends its commands itself. */
export function useProcessGroups(): void {
  ownGroups = true;
}

/** No further commands: the server is ending. */
export function refuseNewChildren(): void {
  refusing = true;
}

/** Runs `cleanup` when the commands are stopped; the result takes it back. */
export function onStop(cleanup: () => void): () => void {
  cleanups.add(cleanup);
  return () => void cleanups.delete(cleanup);
}

/** Signals a command and its group if it has one; false when nothing is left. */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // Windows has no process groups to address this way.
    process.kill(running.get(pid) && process.platform !== 'win32' ? -pid : pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function spawnTracked<const O extends Parameters<typeof Bun.spawn>[1]>(
  command: string[],
  options: O
) {
  if (refusing) throw new Error('the server is shutting down');
  const detached = ownGroups || options?.detached === true;
  const proc = Bun.spawn(command, { ...options, detached });
  const { pid } = proc;
  running.set(pid, detached);
  void Promise.resolve(proc.exited).then(() => {
    // A child of the command may outlive it and stays listed.
    if (!signalGroup(pid, 0)) running.delete(pid);
  });
  return proc as ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
}

export function stopChildren(signal: NodeJS.Signals): void {
  for (const pid of running.keys()) signalGroup(pid, signal);
  for (const cleanup of cleanups) {
    cleanups.delete(cleanup);
    cleanup();
  }
}
