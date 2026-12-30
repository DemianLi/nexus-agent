/**
 * 對一個鎖檔拿非阻塞的 kernel 排他鎖——會話寫租約（`session-lease.ts`）與 home 鎖（`home-lock.ts`）共用的那一段。
 *
 * 開檔、對 fd 拿非阻塞 `flock(2)`、**鎖到之後驗一次路徑上那個檔還是鎖到的那個**（flock 鎖的是 inode 不是路徑，檔在中間被刪了又建就重來，
 * 最多三次）。握到 `release()` 為止；行程死了 kernel 放鎖。**刻意沒有逾期**，卡住但活著的持有者不會被搶。釋放不刪鎖檔。
 *
 * **`release()` 是先 `LOCK_UN` 再關 fd**。只關 fd 的話，鎖要等最後一個指向同一個 open file description 的 fd 關掉才放：
 * 同一個行程裡別的 `spawn` 停在 fork 之後、exec 之前，子行程手上就有副本。
 *
 * 這裡只管「拿到沒有」，不管拿不到的時候丟什麼錯、怎麼講：那是呼叫端的語言（`SessionAlreadyOwnedError`、
 * `HomeInUseError`）。開檔用 `'w'`、`0600`。
 *
 * ## 失敗分三種，只有一種退到不鎖
 *
 * 搶不到（`EAGAIN`／`EWOULDBLOCK`，或三次都撞上被換掉的 inode）是 `contended`；不是 Linux、或找不到
 * spawner 是 `unavailable`；**其餘一律往外拋**（`EACCES`、`EIO`……）。一個什麼錯都吞成
 * 「退到不鎖」的分類，會讓一次權限問題悄悄關掉整道鎖——護欄還在，但沒在擋。
 *
 * ## 拿鎖的那一下在 spawner 裡
 *
 * Node 沒有 flock。fd 傳給 `nexus-sandbox-spawner --flock`，它拿了鎖就結束：鎖屬於 open file description，
 * 由兩邊共用，所以留在這裡的把手上，行程死掉時的行為跟在本行程呼叫 `flock(2)` 一樣。
 * spawner 只在 Linux 出貨，其他平台是 `unavailable`。
 *
 * **flock 這一下的 `contended` 只看 spawner 的結束碼。** `spawn` 本身在行程數到頂時也丟 `EAGAIN`，那不是別人握著鎖，
 * 所以起不了 spawner 的錯一律包成 `ERR_FLOCK_SPAWN` 往外拋。
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:os';

import { errorChain } from '@nexus/core/session-files';

import { findSpawnerBinary } from './tool-launcher.js';

export type Unlock = (fd: number) => Promise<void>;

/** 對一個已開的 fd 拿非阻塞的排他鎖，回放掉這把鎖的那一下。預設是 {@link spawnerFlock}；測試換得掉。 */
export type TryLock = (fd: number) => Promise<Unlock>;

/** 起 spawner 的那一下。預設是 `spawn`；測試換得掉。 */
export type StartHelper = (
  binary: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/** 這個平台拿不到鎖：照常往下走，由呼叫端講一聲。 */
export interface LockUnavailable {
  readonly unavailable: string;
}

export interface LockHeld {
  readonly held: FileHandle;
  /** 先放鎖、再關 `held`。放鎖失敗也關；一步失敗拋那個錯，兩步都失敗拋 `AggregateError`。 */
  readonly release: () => Promise<void>;
}

/** 別人握著。 */
export interface LockContended {
  readonly contended: true;
}

/** `--flock` 與 `--funlock` 的結束碼，同 `harness/native/sandbox-spawner/src/spawner.rs`。 */
const FLOCK_CONTENDED = 10;
const FLOCK_FAILED = 11;

const HELPER_DOES = { '--flock': '拿鎖', '--funlock': '放鎖' } as const;

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

function lockError(message: string, code: string, cause?: unknown): Error {
  return Object.assign(new Error(message, { cause }), { code });
}

/** errno 的數字換回 `EACCES` 這種名字；不認得的留數字。 */
function errnoName(value: number): string {
  const found = Object.entries(constants.errno).find(([, number]) => number === value);
  return found?.[0] ?? `errno ${String(value)}`;
}

function runFlockHelper(
  binary: string,
  mode: keyof typeof HELPER_DOES,
  fd: number,
  start: StartHelper,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = start(binary, [mode], { stdio: ['ignore', 'pipe', 'ignore', fd] });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.once('error', (error: Error) => {
      reject(
        codeOf(error) === 'ENOENT'
          ? lockError(`spawner 不存在：${binary}`, 'ERR_FLOCK_UNAVAILABLE', error)
          : lockError(`起不了 spawner：${error.message}`, 'ERR_FLOCK_SPAWN', error),
      );
    });
    child.once('close', (status, signal) => {
      if (status === 0) resolve();
      else if (status === FLOCK_CONTENDED) reject(lockError('鎖被別人握著', 'EWOULDBLOCK'));
      else if (status === FLOCK_FAILED) {
        const name = errnoName(Number(stdout.trim()));
        reject(lockError(`flock 失敗：${name}`, name));
      } else {
        reject(
          lockError(
            `spawner ${HELPER_DOES[mode]}時異常結束：${signal ?? String(status)}`,
            'ERR_FLOCK_HELPER_FAILED',
          ),
        );
      }
    });
  });
}

/**
 * 經 spawner 拿鎖。
 *
 * @param binary - spawner 的路徑；`undefined` 是這裡拿不到鎖。
 * @param start - 起行程的那一下；測試換得掉。
 * @returns 搶不到時以 `EWOULDBLOCK` reject；沒有 spawner 或路徑不存在時以 `ERR_FLOCK_UNAVAILABLE` reject；
 *   起不了 spawner 時以 `ERR_FLOCK_SPAWN` reject；spawner 回報其他 errno 時以該 errno 的名字 reject；
 *   被訊號殺掉或結束碼不認得時以 `ERR_FLOCK_HELPER_FAILED` reject。
 */
export function spawnerFlock(binary: string | undefined, start: StartHelper = spawn): TryLock {
  return async (fd) => {
    if (binary === undefined) throw lockError('找不到 spawner', 'ERR_FLOCK_UNAVAILABLE');
    await runFlockHelper(binary, '--flock', fd, start);
    return (held) => runFlockHelper(binary, '--funlock', held, start);
  };
}

/** 產品的那一支：不是 Linux 就沒有 spawner。 */
function productLock(): TryLock {
  return spawnerFlock(process.platform === 'linux' ? findSpawnerBinary() : undefined);
}

/**
 * 開 `path` 並對它拿排他鎖。**不建目錄**：建目錄是呼叫端的事。
 *
 * @param path - 鎖檔路徑。
 * @param lock - 拿鎖的那一下；預設是 {@link spawnerFlock}。
 * @returns 握著的把手、別人握著、或這個平台拿不到。
 * @throws 其餘開檔、stat、flock 的錯誤原樣拋；起不了 spawner 是 `ERR_FLOCK_SPAWN`，spawner 異常結束是 `ERR_FLOCK_HELPER_FAILED`。
 */
export async function lockFileExclusive(
  path: string,
  lock: TryLock = productLock(),
): Promise<LockHeld | LockContended | LockUnavailable> {
  // 有界的重試：鎖到的 inode 若已被換掉（刪了又建），重開路徑上現在那一個；平常一圈就好。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const handle = await open(path, 'w', 0o600);
    try {
      let unlock: Unlock;
      try {
        unlock = await lock(handle.fd);
      } catch (error: unknown) {
        const code = codeOf(error);
        if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
          await handle.close();
          return { contended: true };
        }
        if (code === 'ERR_FLOCK_UNAVAILABLE') {
          await handle.close();
          return { unavailable: error instanceof Error ? error.message : String(error) };
        }
        throw error;
      }
      const held = await handle.stat({ bigint: true });
      const current = await stat(path, { bigint: true }).catch((error: unknown) => {
        if (codeOf(error) === 'ENOENT') return undefined;
        throw error;
      });
      if (current !== undefined && current.ino === held.ino && current.dev === held.dev) {
        return {
          held: handle,
          release: async () => {
            const failures: unknown[] = [];
            await unlock(handle.fd).catch((error: unknown) => failures.push(error));
            await handle.close().catch((error: unknown) => failures.push(error));
            if (failures.length > 1) {
              const reasons = failures.map(errorChain).join('; ');
              throw new AggregateError(failures, `放鎖與關檔都失敗：${reasons}`);
            }
            if (failures.length === 1) throw failures[0];
          },
        };
      }
    } catch (error: unknown) {
      await handle.close();
      throw error;
    }
    // 鎖到的已經不是路徑上那個檔：對現在站在那裡的重來。
    await handle.close();
  }
  return { contended: true };
}
