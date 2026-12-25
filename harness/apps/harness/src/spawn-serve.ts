/**
 * harness 的測試與量測工具起 serve 的那一支：經看守程式（`serve-leash.mjs`）起，serve 不會比呼叫端活得久。
 */

import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const LEASH = fileURLToPath(new URL('./serve-leash.mjs', import.meta.url));

/**
 * 起看守程式，再由它起 `node <args>`。回傳的是**看守程式**：`kill()` 它等於叫它收 serve，serve 收掉它才結束，
 * 結束碼與輸出是 serve 的；serve 的 pid 用 {@link servePid} 拿。
 *
 * 呼叫端自己是別人的 IPC 子行程（例如 vitest 的 worker）時，父行程一不在就收 serve、也不再起新的：那種呼叫端
 * 會留下來跑完手上的事，管道不會自己關。
 */
export function spawnServe(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): ChildProcessByStdio<Writable, Readable, Readable> {
  if (process.connected === false) throw new Error('父行程不在了，不起 serve');
  const child = spawn(process.execPath, [LEASH, ...args], {
    ...options,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  }) as ChildProcessByStdio<Writable, Readable, Readable>;
  const orphaned = (): void => void child.stdin.end();
  process.once('disconnect', orphaned);
  child.once('exit', () => process.off('disconnect', orphaned));
  return child;
}

/**
 * serve 本身的 pid。要在 {@link spawnServe} 之後同一輪事件迴圈裡呼叫，訊息才接得到。看守程式沒送到就結束時 reject。
 * 沒人 `await` 也不算未處理的 rejection：呼叫端常先等 serve 起動的結果，那邊失敗就不會走到這裡。
 */
export function servePid(leash: ChildProcess): Promise<number> {
  const pid = new Promise<number>((resolve, reject) => {
    leash.once('message', (message) => resolve((message as { pid: number }).pid));
    // `close` 而不是 `exit`：IPC 上的訊息在它之前都送到了。
    leash.once('close', (code, signal) =>
      reject(new Error(`看守程式沒回 serve 的 pid 就結束了（${String(signal ?? code)}）`)),
    );
  });
  pid.catch(() => undefined);
  return pid;
}

/**
 * 對 serve 本身送一次訊號。要驗 serve 收到某一種訊號、或自己定強制結束的期限時用：送給看守程式的話，它一律換成
 * `SIGTERM`，而且 7 秒後就 `SIGKILL`。pid 不合法或行程已經不在時什麼都不做。
 */
export function signalServe(pid: number | undefined, signal: NodeJS.Signals): void {
  // `Number.isInteger` 擋掉 `undefined`，之後的 `pid` 一定是數字。
  if (!Number.isInteger(pid) || pid! <= 1) return;
  try {
    process.kill(pid!, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** 收掉 serve，等它（與看守程式）結束。已經結束就什麼都不做。 */
export async function stopServe(leash: ChildProcess): Promise<void> {
  if (leash.exitCode !== null || leash.signalCode !== null) return;
  const exited = new Promise((resolve) => leash.once('exit', resolve));
  leash.kill('SIGTERM');
  await exited;
}
