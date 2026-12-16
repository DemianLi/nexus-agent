/**
 * 分類請求的**全機名額**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：預設的 per-thread 行程模型裡每條 thread 一個行程，
 * 名額要跨行程算，所以放在 home 底下的鎖檔，不放記憶體。
 *
 * - 名額 `i` 是 `<home>/turn-label-slots/<i>`，用 `wx`（`O_CREAT|O_EXCL`）建，內容是持有者的 pid 與一次性的記號。
 * - 拿不到就每 {@link SLOT_POLL_MS} 毫秒再試一次，直到呼叫端的 signal 中止（排隊時限）。
 * - 讀不出 pid，或持有者的行程已經不在（`process.kill(pid, 0)` 回 `ESRCH`）的檔算空出來，刪掉再搶。名額檔建出來時就帶著記號（先寫暫存檔再 `link`）。
 * - 還的時候只刪內容還是自己記號的那一個。
 *
 * **不用 `flock`**：Node 沒有，要靠 spawner（`kernel-file-lock.ts`），而 spawner 只在 Linux 出貨。代價是名額會超發：幾個行程同時判定
 * 同一個殘留檔已死時，後刪的可能刪掉前一個剛建好的檔，被刪的那個照樣在飛。標籤寧可多送，也不卡死。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** 名額目錄，在 home 底下。 */
export const TURN_LABEL_SLOTS_DIR = 'turn-label-slots';

/** 拿不到名額時多久再試一次。 */
export const SLOT_POLL_MS = 200;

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
 */
export async function acquireLabelSlot(
  home: string,
  max: number,
  signal: AbortSignal,
): Promise<LabelSlot> {
  const dir = join(home, TURN_LABEL_SLOTS_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = `${String(process.pid)} ${randomUUID()}`;
  for (;;) {
    signal.throwIfAborted();
    for (let index = 0; index < max; index += 1) {
      const path = join(dir, String(index));
      if (await tryCreate(path, token)) return slotAt(path, token);
      if (await stale(path)) {
        await unlink(path).catch(() => undefined);
        if (await tryCreate(path, token)) return slotAt(path, token);
      }
    }
    await sleep(SLOT_POLL_MS, undefined, { signal });
  }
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

async function stale(path: string): Promise<boolean> {
  const content = await readFile(path, 'utf8').catch(() => undefined);
  if (content === undefined) return false;
  const pid = Number.parseInt(content.split(' ')[0] ?? '', 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function slotAt(path: string, token: string): LabelSlot {
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      const content = await readFile(path, 'utf8').catch(() => undefined);
      if (content === token) await unlink(path).catch(() => undefined);
    },
  };
}
