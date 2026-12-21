import { createServer } from 'node:net';

export const PORTS_PER_WORKER = 512;
// 整段 20000–32767 在作業系統臨時 port 範圍之下（Linux 預設 32768–60999，macOS 與 Windows 49152–65535），
// `listen(0)` 與對外連線都不會取到這段的號碼。
const FIRST_PORT = 20_000;
const LINUX_EPHEMERAL_FIRST = 32_768;
const SLICES = Math.floor((LINUX_EPHEMERAL_FIRST - FIRST_PORT) / PORTS_PER_WORKER);

let cursor = Math.floor(Math.random() * PORTS_PER_WORKER);

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** 現在綁得起來、不在臨時範圍、同一輪別的 worker 不會拿到的 port；整段都被占著時丟錯。 */
export async function freePort(): Promise<number> {
  const pool = Number.parseInt(String(process.env.VITEST_POOL_ID), 10);
  const slice = pool > 0 ? (pool - 1) % SLICES : 0;
  const base = FIRST_PORT + slice * PORTS_PER_WORKER;
  for (let tried = 0; tried < PORTS_PER_WORKER; tried++) {
    const port = base + (cursor % PORTS_PER_WORKER);
    cursor += 1;
    if (await bindable(port)) return port;
  }
  throw new Error(`第 ${String(slice + 1)} 段的 ${String(PORTS_PER_WORKER)} 個 port 都被占著`);
}
