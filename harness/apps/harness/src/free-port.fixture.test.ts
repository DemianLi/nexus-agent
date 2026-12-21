import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bindable,
  freePort,
  pickPort,
  PORTS_PER_WORKER,
  SLICES,
  sliceBase,
} from './free-port.fixture.js';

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

function fakeProbe(free: (port: number) => boolean) {
  const probed: number[] = [];
  const isFree = (port: number) => {
    probed.push(port);
    return Promise.resolve(free(port));
  };
  return { probed, isFree };
}

const inSlice = (base: number) => (port: number) => port >= base && port < base + PORTS_PER_WORKER;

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

  describe('沒有真 worker 的最後一段', () => {
    const lastPool = String(SLICES);
    const lastBase = sliceBase(lastPool);

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('照 VITEST_POOL_ID 分段：交出的號碼落在這個 worker 的段裡', async () => {
      vi.stubEnv('VITEST_POOL_ID', lastPool);
      expect((await ports(3)).filter((port) => !inSlice(lastBase)(port))).toEqual([]);
    });

    it('有人在聽的號碼不交：繞完整段也不會交出它', async () => {
      vi.stubEnv('VITEST_POOL_ID', lastPool);
      const server = await listenOn(await freePort());
      const { port: held } = server.address() as { port: number };
      try {
        expect((await ports(PORTS_PER_WORKER)).filter((port) => port === held)).toEqual([]);
      } finally {
        await closeServer(server);
      }
    });
  });
});

describe('sliceBase', () => {
  it('每個 worker 一段，段與段不重疊，全在臨時範圍之下', () => {
    expect(SLICES).toBe(24);
    const bases = Array.from({ length: SLICES }, (_, i) => sliceBase(String(i + 1)));
    expect(bases[0]).toBe(20_000);
    for (let i = 1; i < SLICES; i++) expect(bases[i]! - bases[i - 1]!).toBe(512);
    expect(bases.at(-1)! + PORTS_PER_WORKER).toBeLessThanOrEqual(32_768);
  });

  it('沒有或認不得的 pool id 用第一段；超過段數就折回去共用', () => {
    for (const id of [undefined, '0', '-2', 'x']) {
      expect({ id, base: sliceBase(id) }).toEqual({ id, base: sliceBase('1') });
    }
    expect(sliceBase(String(SLICES + 1))).toBe(sliceBase('1'));
  });
});

describe('pickPort', () => {
  const base = sliceBase('2');

  it('被占著的號碼不交出去：一段只剩一個空著，就交那一個', async () => {
    const left = base + 7;
    const { probed, isFree } = fakeProbe((port) => port === left);
    const picked = [await pickPort(base, isFree), await pickPort(base, isFree)];
    expect(picked).toEqual([left, left]);
    expect(probed.filter((port) => !inSlice(base)(port))).toEqual([]);
  });

  it('一段全被占著：每個號碼都問過一次，然後丟錯', async () => {
    const { probed, isFree } = fakeProbe(() => false);
    await expect(pickPort(base, isFree)).rejects.toThrow(/從 20512 起的 512 個 port 都被占著/u);
    expect(new Set(probed).size).toBe(PORTS_PER_WORKER);
    expect(probed.every(inSlice(base))).toBe(true);
  });

  it('繞完一段才回頭', async () => {
    const { isFree } = fakeProbe(() => true);
    const picked: number[] = [];
    for (let i = 0; i < PORTS_PER_WORKER; i++) picked.push(await pickPort(base, isFree));
    expect(new Set(picked).size).toBe(PORTS_PER_WORKER);
    expect(picked.every(inSlice(base))).toBe(true);
  });
});

describe('bindable', () => {
  it('有人在聽的號碼是被占著', async () => {
    const server = await listenOn(await freePort());
    const { port } = server.address() as { port: number };
    try {
      expect(await bindable(port)).toBe(false);
    } finally {
      await closeServer(server);
    }
  });

  it('不是 EADDRINUSE 的錯照丟，不當成被占著', async () => {
    await expect(bindable(await freePort(), '192.0.2.1')).rejects.toMatchObject({
      code: 'EADDRNOTAVAIL',
    });
  });
});
