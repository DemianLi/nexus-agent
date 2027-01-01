import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

/** 出貨的行程模型（per-thread 加組合行程）起好時，serve 底下一定有的三種行程。 */
export const SHIPPED_PROCESSES = [
  'nexus-supervisor',
  'nexus-composition',
  'conversation-process',
] as const;
type ShippedProcess = (typeof SHIPPED_PROCESSES)[number];

interface ProcessInfo {
  readonly parent: number;
  readonly kind: ShippedProcess | undefined;
}

/** 原生行程認核心記的執行檔（`/proc/<pid>/exe`）；對話行程是 node，認它跑的入口檔。讀不到（剛結束）是 `undefined`。 */
function inspect(pid: number): ProcessInfo | undefined {
  try {
    const exe = basename(readlinkSync(`/proc/${String(pid)}/exe`));
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    const entries = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');
    // 第二欄是括號包著的行程名，裡面可以有空白與括號：從最後一個 `)` 之後數。
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    const kind =
      exe === 'nexus-supervisor' || exe === 'nexus-composition'
        ? exe
        : exe === 'node' && entries.some((entry) => entry.endsWith('/conversation-process.js'))
          ? 'conversation-process'
          : undefined;
    return { parent, kind };
  } catch {
    return undefined;
  }
}

/** `root` 與它的子孫裡有哪幾種。 */
function running(root: number): Set<ShippedProcess> {
  const all = new Map<number, ProcessInfo>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    const info = inspect(Number(name));
    if (info !== undefined) all.set(Number(name), info);
  }
  const found = new Set<ShippedProcess>();
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    const kind = all.get(pid)?.kind;
    if (kind !== undefined) found.add(kind);
    for (const [child, { parent }] of all) if (parent === pid) queue.push(child);
  }
  return found;
}

/**
 * 一台已經印出網址的 serve 少了哪幾種出貨的行程，看 `/proc` 裡真的在跑的，不看環境變數或設定。只在 Linux 有用。
 *
 * 印網址的是監督行程起的前台，所以一開始沒有監督行程就不會再有。對話行程由預熱池起，監督行程等組合行程回了 `hello` 才起它那一個，
 * 所以等到對話行程時，組合模式的組合行程已經在。
 *
 * @param pid - serve 的看守程式（`E2eServe.pid`）。
 * @returns 少的那幾種，照 {@link SHIPPED_PROCESSES} 的順序；空的就是出貨的那一套。
 */
export async function missingShippedProcesses(
  pid: number,
  waitMs = 60_000,
): Promise<ShippedProcess[]> {
  const deadline = Date.now() + waitMs;
  let found = running(pid);
  while (
    found.has('nexus-supervisor') &&
    !found.has('conversation-process') &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    found = running(pid);
  }
  return SHIPPED_PROCESSES.filter((name) => !found.has(name));
}
