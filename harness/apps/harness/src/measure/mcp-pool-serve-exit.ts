import type { ChildProcess } from 'node:child_process';
import { onUnexpectedExit } from './switch-footprint-3980.js';

export type ServeExit = {
  readonly arm: string;
  readonly round: number;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly at: string;
  readonly loadavg: string;
};

export function watchServeExit(
  proc: ChildProcess,
  stopping: ReadonlySet<ChildProcess>,
  tags: { readonly arm: string; readonly round: number },
  loadavg: () => string,
  record: (ev: ServeExit) => void,
): void {
  onUnexpectedExit(proc, stopping, (code, signal) => {
    record({ ...tags, code, signal, at: new Date().toISOString(), loadavg: loadavg() });
  });
}
