import { createServer } from 'node:net';

/**
 * 每個 vitest worker 分到的號碼數。整段 20000–32767 在作業系統臨時 port 範圍之下
 * （Linux 預設 32768–60999，macOS 與 Windows 49152–65535），`listen(0)` 與對外連線都不會取到這段的號碼。
 */
export const PORTS_PER_WORKER = 512;
const FIRST_PORT = 20_000;
const SLICES = Math.floor((32_768 - FIRST_PORT) / PORTS_PER_WORKER);

let cursor = Math.floor(Math.random() * PORTS_PER_WORKER);

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/**
 * 一個現在空著、要交給子行程或稍後才 listen 的 port。
 *
 * 不用 `listen(0)` 探完就交出：那個號碼在臨時範圍裡，交出去到對方真的 listen 之間（per-thread 的前台要好幾秒），
 * 同一台機器上任何 `listen(0)` 都可能拿到同一號（#4114）。這裡在本 worker（`VITEST_POOL_ID`）那一段裡輪著挑，
 * 同一輪平行的 worker 不會挑到同號，同一個 worker 繞完一段才回頭；被占著的跳過。
 */
export async function freePort(): Promise<number> {
  const pool = Number.parseInt(process.env.VITEST_POOL_ID ?? '1', 10);
  const slice = Number.isInteger(pool) && pool > 0 ? (pool - 1) % SLICES : 0;
  const base = FIRST_PORT + slice * PORTS_PER_WORKER;
  for (let tried = 0; tried < PORTS_PER_WORKER; tried++) {
    const port = base + (cursor % PORTS_PER_WORKER);
    cursor += 1;
    if (await bindable(port)) return port;
  }
  throw new Error(`第 ${String(slice + 1)} 段的 ${String(PORTS_PER_WORKER)} 個 port 都被占著`);
}
