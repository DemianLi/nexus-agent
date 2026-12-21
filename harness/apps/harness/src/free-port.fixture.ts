import { createServer } from 'node:net';

export const PORTS_PER_WORKER = 512;
// 整段 20000–32767 在作業系統臨時 port 範圍之下（Linux 預設 32768–60999，macOS 49152–65535），
// `listen(0)` 與對外連線都不會取到這段的號碼。
const FIRST_PORT = 20_000;
const LINUX_EPHEMERAL_FIRST = 32_768;
export const SLICES = Math.floor((LINUX_EPHEMERAL_FIRST - FIRST_PORT) / PORTS_PER_WORKER);

let cursor = Math.floor(Math.random() * PORTS_PER_WORKER);

/** `VITEST_POOL_ID`（1 到 maxWorkers）對到的那段的第一個號碼；超過 `SLICES` 個 worker 時段會共用。 */
export function sliceBase(poolId: string | undefined): number {
  const pool = Number.parseInt(String(poolId), 10);
  const slice = pool > 0 ? (pool - 1) % SLICES : 0;
  return FIRST_PORT + slice * PORTS_PER_WORKER;
}

/** 從 `base` 起的那段裡，`isFree` 說空著的下一個號碼；整段都不空時丟錯。 */
export async function pickPort(
  base: number,
  isFree: (port: number) => Promise<boolean>,
): Promise<number> {
  for (let tried = 0; tried < PORTS_PER_WORKER; tried++) {
    const port = base + (cursor % PORTS_PER_WORKER);
    cursor += 1;
    if (await isFree(port)) return port;
  }
  throw new Error(`從 ${String(base)} 起的 ${String(PORTS_PER_WORKER)} 個 port 都被占著`);
}

/** 只有 EADDRINUSE 算被占著，其他 listen 錯誤照丟。 */
export function bindable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    });
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** 現在綁得起來、不在臨時範圍、同一輪別的 worker 不會拿到的 port（worker 不超過 `SLICES` 個時）。 */
export function freePort(): Promise<number> {
  return pickPort(sliceBase(process.env.VITEST_POOL_ID), (port) => bindable(port));
}
