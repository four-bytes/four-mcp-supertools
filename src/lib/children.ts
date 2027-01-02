// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Commands the tools start. Each gets its own process group, so that a server
 * which ends can take them and their children along (#214).
 */

const groups = new Set<number>();

/** Signals a process group; false when nothing of it is left. */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // Windows has no process groups to address this way.
    process.kill(process.platform === 'win32' ? pid : -pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function spawnTracked<const O extends Parameters<typeof Bun.spawn>[1]>(
  command: string[],
  options: O
) {
  const proc = Bun.spawn(command, { ...options, detached: true });
  const { pid } = proc;
  groups.add(pid);
  void Promise.resolve(proc.exited).then(() => {
    // A child of the command may outlive it and stays listed.
    if (!signalGroup(pid, 0)) groups.delete(pid);
  });
  return proc as ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;
}

export function stopChildren(signal: NodeJS.Signals): void {
  for (const pid of groups) signalGroup(pid, signal);
}
