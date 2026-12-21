import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { freePort, PORTS_PER_WORKER } from './free-port.fixture.js';

/** 這台機器 `listen(0)` 與對外連線取號的範圍（含兩端）。 */
function ephemeralRange(): readonly [number, number] | undefined {
  if (process.platform === 'linux') {
    const [low, high] = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
      .trim()
      .split(/\s+/u)
      .map(Number);
    return [low!, high!];
  }
  if (process.platform === 'darwin') {
    const read = (name: string) =>
      Number(execFileSync('sysctl', ['-n', name], { encoding: 'utf8' }));
    return [read('net.inet.ip.portrange.first'), read('net.inet.ip.portrange.last')];
  }
  return undefined;
}

function listenOn(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

async function ports(count: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(await freePort());
  return out;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('freePort', () => {
  const range = ephemeralRange();

  it.skipIf(range === undefined)(
    '交出的號碼不在臨時 port 範圍：別人的 listen(0) 與對外連線拿不走它',
    async () => {
      const [low, high] = range!;
      const probe = await listenOn(0);
      const { port: ephemeral } = probe.address() as { port: number };
      await closeServer(probe);
      expect(ephemeral).toBeGreaterThanOrEqual(low);
      expect(ephemeral).toBeLessThanOrEqual(high);

      const inside = (await ports(50)).filter((port) => port >= low && port <= high);
      expect(inside).toEqual([]);
    },
  );

  it('交出的號碼現在綁得起來', async () => {
    const server = await listenOn(await freePort());
    await closeServer(server);
  });

  it('被占著的號碼不交出去：一段只剩一個空著，就交那一個', async () => {
    vi.stubEnv('VITEST_POOL_ID', '3');
    const slice = await ports(PORTS_PER_WORKER);
    expect(new Set(slice).size).toBe(PORTS_PER_WORKER);
    const [left, ...taken] = slice;
    const held = await Promise.all(taken.map((port) => listenOn(port)));
    try {
      expect(await ports(3)).toEqual([left, left, left]);
    } finally {
      await Promise.all(held.map(closeServer));
    }
  });

  it('一段全被占著：丟錯，不交被占著的號碼', async () => {
    vi.stubEnv('VITEST_POOL_ID', '4');
    const slice = await ports(PORTS_PER_WORKER);
    const held = await Promise.all(slice.map((port) => listenOn(port)));
    try {
      await expect(freePort()).rejects.toThrow(/第 4 段的 512 個 port 都被占著/u);
    } finally {
      await Promise.all(held.map(closeServer));
    }
  });

  it('沒有或認不得 VITEST_POOL_ID：用第一段', async () => {
    vi.stubEnv('VITEST_POOL_ID', '1');
    const first = new Set(await ports(PORTS_PER_WORKER));
    for (const id of [undefined, '0', '-2', 'x']) {
      vi.stubEnv('VITEST_POOL_ID', id);
      const outside = (await ports(3)).filter((port) => !first.has(port));
      expect({ id, outside }).toEqual({ id, outside: [] });
    }
  });

  it('同一個 worker 繞完一段才回頭；不同 worker 的段不重疊', async () => {
    vi.stubEnv('VITEST_POOL_ID', '1');
    const first = await ports(PORTS_PER_WORKER);
    vi.stubEnv('VITEST_POOL_ID', '2');
    const second = await ports(PORTS_PER_WORKER);
    expect(new Set(first).size).toBe(PORTS_PER_WORKER);
    expect(new Set(second).size).toBe(PORTS_PER_WORKER);
    expect(first.filter((port) => second.includes(port))).toEqual([]);
  });
});
