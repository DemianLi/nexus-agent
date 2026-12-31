/**
 * 分類請求的**全機名額**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：預設的 per-thread 行程模型裡每條 thread 一個行程，
 * 名額要跨行程算，所以放在鎖檔，不放記憶體。
 *
 * - 名額目錄是 `<home>/cache/turn-label-slots/`：per-thread 的對話行程只准寫 `conversationWriteRoots`（`process-launcher.ts`），
 *   home 那一層寫不到，`cache` 是寫根之一。
 * - 名額 `i` 是目錄裡的 `<i>`，用 `link`（不覆蓋既有檔）建，內容是持有者的 pid 與一次性的記號。
 * - 拿不到就每 {@link SLOT_POLL_MS} 毫秒再試一次，直到呼叫端的 signal 中止（排隊時限）。
 * - **租約**：持有者每 `leaseMs / 3` 更新一次鎖檔的修改時間。鎖檔超過 `leaseMs` 沒更新、讀不出 pid，或持有者的行程已經不在
 *   （`process.kill(pid, 0)` 回 `ESRCH`）就算空出來，刪掉再搶。只看 pid 不夠：持有者被殺之後 pid 可能被活的行程接走（容器重起後常見）。
 * - 還的時候只刪內容還是自己記號的那一個。
 * - **新題先走**（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）：線上貼標第一次沒搶到，就在同一個目錄放一個
 *   `live-<uuid>`，拿到或不等了才刪。有這種記號時，補貼（`background`）不搶名額，手上在送的那一次也中止、把名額讓出來
 *   （{@link whenLiveWaits}）。記號跟名額用同一種租約過期，所以等的行程被殺了也不會讓補貼永遠停著。
 *
 * **不用 `flock`**：Node 沒有，要靠 spawner（`kernel-file-lock.ts`），而 spawner 只在 Linux 出貨。代價是名額會超發：幾個行程同時判定
 * 同一個殘留檔已死時，後刪的可能刪掉前一個剛建好的檔，被刪的那個照樣在飛。標籤寧可多送，也不卡死。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, unlink, utimes, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { HARNESS_CACHE_DIR_NAME } from '../harness-home.js';

/** 名額目錄：對話行程的寫根 `<home>/cache` 底下。 */
export function labelSlotsDir(home: string): string {
  return join(home, HARNESS_CACHE_DIR_NAME, 'turn-label-slots');
}

/** 鎖檔多久沒更新就算持有者不在了，不管 pid。 */
export const SLOT_LEASE_MS = 30_000;

/** 拿不到名額時多久再試一次。 */
export const SLOT_POLL_MS = 200;

/** 誰在等：`live` 是剛收尾的題目，`background` 是補貼，有 `live` 在等就讓。 */
export type SlotPriority = 'live' | 'background';

const LIVE_MARK = 'live-';

/** 拿到的名額；`release` 可以叫很多次。 */
export interface LabelSlot {
  release(): Promise<void>;
}

/**
 * 等一個名額。
 *
 * @param home - harness home（`resolveHarnessHome`）。
 * @param max - 全機名額數。
 * @param signal - 排隊時限與拆掉都在裡面；中止就拋出它的理由。
 * @param leaseMs - 租約長度，見模組說明。
 * @param priority - 見 {@link SlotPriority}。
 */
export async function acquireLabelSlot(
  home: string,
  max: number,
  signal: AbortSignal,
  leaseMs = SLOT_LEASE_MS,
  priority: SlotPriority = 'live',
): Promise<LabelSlot> {
  const dir = labelSlotsDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = `${String(process.pid)} ${randomUUID()}`;
  let mark: LabelSlot | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      if (priority === 'live' || !(await liveWaiting(dir, leaseMs))) {
        for (let index = 0; index < max; index += 1) {
          const path = join(dir, String(index));
          if (await tryCreate(path, token)) return slotAt(path, token, leaseMs);
          if (await stale(path, leaseMs)) {
            await unlink(path).catch(() => undefined);
            if (await tryCreate(path, token)) return slotAt(path, token, leaseMs);
          }
        }
      }
      if (priority === 'live' && mark === undefined) {
        const path = join(dir, `${LIVE_MARK}${randomUUID()}`);
        // 放不下就算了：照樣排隊，最壞是跟補貼搶。
        if (await tryCreate(path, token).catch(() => false)) mark = slotAt(path, token, leaseMs);
      }
      await sleep(SLOT_POLL_MS, undefined, { signal });
    }
  } finally {
    await mark?.release();
  }
}

/**
 * 補貼拿著名額的期間盯著：一有新題在等就叫 `yieldSlot` 一次。
 *
 * @returns 不盯了。
 */
export function whenLiveWaits(
  home: string,
  yieldSlot: () => void,
  leaseMs = SLOT_LEASE_MS,
): () => void {
  const done = new AbortController();
  void (async () => {
    while (!done.signal.aborted) {
      if (await liveWaiting(labelSlotsDir(home), leaseMs)) {
        if (!done.signal.aborted) yieldSlot();
        return;
      }
      await sleep(SLOT_POLL_MS, undefined, { signal: done.signal, ref: false });
    }
  })().catch(() => undefined);
  return () => done.abort();
}

/** 有沒有新題在等。過期的記號順手刪掉。 */
async function liveWaiting(dir: string, leaseMs: number): Promise<boolean> {
  const names = await readdir(dir).catch(() => [] as string[]);
  let waiting = false;
  for (const name of names) {
    if (!name.startsWith(LIVE_MARK) || name.endsWith('.tmp')) continue;
    const path = join(dir, name);
    if (await stale(path, leaseMs)) await unlink(path).catch(() => undefined);
    else waiting = true;
  }
  return waiting;
}

// 先寫好暫存檔再 `link` 成名額檔：名額檔一出現就帶著記號，別的行程不會讀到空檔當成死檔刪掉。
async function tryCreate(path: string, token: string): Promise<boolean> {
  const draft = `${path}.${randomUUID()}.tmp`;
  await writeFile(draft, token, { mode: 0o600, flag: 'wx' });
  try {
    await link(draft, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(draft).catch(() => undefined);
  }
}

// 內容與修改時間從同一個 fd 讀：打開之後檔被刪也讀得到同一份。打不開、讀不了（剛還掉、是個目錄）都當作有人占著。
async function stale(path: string, leaseMs: number): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    const [content, info] = await Promise.all([handle.readFile('utf8'), handle.stat()]);
    if (Date.now() - info.mtimeMs > leaseMs) return true;
    const pid = Number.parseInt(content.split(' ')[0] ?? '', 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

function slotAt(path: string, token: string, leaseMs: number): LabelSlot {
  let released = false;
  // 更新不了（檔被收走、目錄壞了）就算了：照樣拿著，最壞是名額超發。
  const renew = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => undefined);
  }, leaseMs / 3);
  renew.unref();
  return {
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(renew);
      const content = await readFile(path, 'utf8').catch(() => undefined);
      if (content === token) await unlink(path).catch(() => undefined);
    },
  };
}
