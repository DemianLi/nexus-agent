import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostClient } from './client.js';
import { FrameReader, PROTOCOL_VERSION, frame } from './protocol.js';
import { createHostBridge } from './service.js';

type Reply =
  | 'hello'
  | 'rejected'
  | 'quarantined'
  | 'wrong-version'
  | 'garbage'
  | 'result-first'
  | 'hello-then-event'
  | 'quarantined-then-hello'
  | 'hello-then-quarantined'
  | 'hello-then-retry-later'
  | 'silent'
  | 'hello-then-block'
  | 'rejected-then-block';

/** 假宿主：每條連線收到第一框之後照 `replies` 的第 n 個回答（用完就重複最後一個），收到的框都記下來。 */
function fakeHost(path: string, replies: readonly Reply[]) {
  const hellos: unknown[] = [];
  const sockets: Socket[] = [];
  let n = 0;
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    const reply = replies[Math.min(n, replies.length - 1)];
    n += 1;
    const reader = new FrameReader();
    let received = 0;
    socket.on('data', (chunk: Buffer) => {
      for (const payload of reader.push(chunk)) {
        hellos.push(JSON.parse(payload.toString('utf8')));
        received += 1;
        if (reply === 'hello')
          socket.write(
            frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
          );
        if (reply === 'wrong-version')
          socket.write(frame(Buffer.from(JSON.stringify({ type: 'hello', version: 99 }))));
        if (reply === 'garbage') socket.write(frame(Buffer.from('[')));
        if (reply === 'result-first')
          socket.write(
            frame(Buffer.from(JSON.stringify({ type: 'result', side: 'c', id: 1, ok: null }))),
          );
        if (reply === 'hello-then-event') {
          socket.write(
            frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
          );
          socket.write(
            frame(
              Buffer.from(
                JSON.stringify({ type: 'event', service: 's', topic: 't', payload: { n: 1 } }),
              ),
            ),
          );
        }
        if (reply === 'rejected') socket.end(rejected('retry_later'));
        if (reply === 'quarantined') socket.end(rejected('quarantined'));
        if (reply === 'quarantined-then-hello')
          socket.end(
            Buffer.concat([
              rejected('quarantined'),
              frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
              rejected('quarantined'),
            ]),
          );
        if (reply === 'hello-then-quarantined' || reply === 'hello-then-retry-later') {
          // 等呼叫送到了再拒絕：在跑的呼叫與 ready 之後的那一支都走到。
          if (received === 1)
            socket.write(
              frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
            );
          else
            socket.end(
              rejected(reply === 'hello-then-quarantined' ? 'quarantined' : 'retry_later'),
            );
        }
        if (reply === 'hello-then-block' || reply === 'rejected-then-block') {
          if (reply === 'rejected-then-block') socket.end(rejected('retry_later'));
          else
            socket.write(
              frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
            );
          // 回覆已經進了核心的緩衝區，事件迴圈擋過客戶端的時限才放開。
          const until = Date.now() + 5_300;
          while (Date.now() < until);
        }
      }
    });
    socket.on('error', () => undefined);
  });
  const listening = new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    hellos,
    listening,
    connections: () => n,
    dropAll: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function rejected(code: 'retry_later' | 'quarantined'): Buffer {
  return frame(Buffer.from(JSON.stringify({ type: 'rejected', code, reason: '沒有登記' })));
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(): { path: string; logs: string[]; client: (path?: string) => HostClient } {
  const dir = mkdtempSync(join(tmpdir(), 'host-bridge-'));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'host.sock');
  const logs: string[] = [];
  return {
    path,
    logs,
    client: (at = path) => {
      const client = new HostClient({
        socketPath: at,
        token: 'abc',
        log: (line) => logs.push(line),
        backoffMs: 10,
        backoffMaxMs: 40,
      });
      cleanups.push(() => {
        client.close();
      });
      return client;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function eventually(check: () => boolean): Promise<void> {
  const until = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > until) throw new Error('等不到');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const immediate = () => new Promise((resolve) => setImmediate(resolve));

/** 假的計時器底下，連上再讓宿主斷線 `hangUps` 次；每次連上時都沒有計時器。 */
async function drive(
  client: HostClient,
  logs: readonly string[],
  host: ReturnType<typeof fakeHost>,
  hangUps: number,
): Promise<void> {
  for (let n = 1; n <= hangUps; n += 1) {
    while (client.state !== 'ready') {
      if (n > 1) vi.advanceTimersByTime(1);
      await immediate();
    }
    expect(vi.getTimerCount()).toBe(0);
    host.dropAll();
    while (logs.length < n * 2) await immediate();
  }
}

describe('HostClient', () => {
  it('連上先送帶 token 的 hello，宿主回 hello 就 ready', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(true);
    expect(c.state).toBe('ready');
    expect(host.hellos).toEqual([{ type: 'hello', version: PROTOCOL_VERSION, token: 'abc' }]);
    expect(logs).toEqual(['[宿主] 連上了']);
  });

  it('宿主還不在：有上限的等待到時回 false；宿主起來之後自己連上', async () => {
    const { path, logs, client } = setup();
    const c = client();
    expect(await c.waitReady(50)).toBe(false);
    expect(c.state).toBe('connecting');
    const host = fakeHost(path, ['hello']);
    cleanups.push(host.close);
    await host.listening;
    expect(await c.waitReady(5_000)).toBe(true);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/^\[宿主\] 連不上（.*），重連中$/);
    expect(logs[1]).toBe('[宿主] 連上了');
  });

  it('ready 之後宿主推事件：照樣連著，不重連', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello-then-event']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(c.state).toBe('ready');
    expect(host.connections()).toBe(1);
    expect(logs).toEqual(['[宿主] 連上了']);
  });

  it.each<Reply>(['rejected', 'wrong-version', 'garbage', 'result-first'])(
    '宿主回 %s：關掉重連，下一次收下就 ready',
    async (first) => {
      const { path, logs, client } = setup();
      const host = fakeHost(path, [first, 'hello']);
      cleanups.push(host.close);
      await host.listening;
      const c = client();
      expect(await c.waitReady(5_000)).toBe(true);
      expect(host.connections()).toBe(2);
      expect(logs[0]).toMatch(/重連中$/);
      if (first === 'rejected') expect(logs[0]).toContain('宿主拒絕：沒有登記');
    },
  );

  it('ready 之後斷線：記一行、重連，同一個 token 再送一次', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(true);
    host.dropAll();
    await eventually(() => host.connections() === 2 && c.state === 'ready');
    expect(host.hellos).toEqual([
      { type: 'hello', version: PROTOCOL_VERSION, token: 'abc' },
      { type: 'hello', version: PROTOCOL_VERSION, token: 'abc' },
    ]);
    expect(logs).toEqual(['[宿主] 連上了', '[宿主] 斷線（連線關了），重連中', '[宿主] 連上了']);
  });

  it('一段連不上的期間只記第一次失敗', async () => {
    const { logs, client } = setup();
    const c = client();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(c.state).toBe('connecting');
    expect(logs).toHaveLength(1);
  });

  it('close 讓等待中的回 false，之後不再重連', async () => {
    const { path, client } = setup();
    const c = client();
    const waiting = c.waitReady(5_000);
    c.close();
    expect(await waiting).toBe(false);
    expect(c.state).toBe('closed');
    const host = fakeHost(path, ['hello']);
    cleanups.push(host.close);
    await host.listening;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.connections()).toBe(0);
    expect(await c.waitReady(10)).toBe(false);
  });

  it('宿主回 quarantined（連上之前）：停下不再連，只記一行，等待中的回 false、呼叫是 host_absent', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['quarantined', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    // 逾時也回 `false`：上限遠大於斷言的時間，才分得出是停下的當場叫醒的。
    const start = Date.now();
    const waiting = c.waitReady(5_000);
    expect(c.state).toBe('connecting');
    expect(await waiting).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
    // 退避是 10、20、40 毫秒：500 毫秒夠重連十次以上。
    await sleep(500);
    expect(host.connections()).toBe(1);
    expect(logs).toEqual(['[宿主] 這個行程被隔離，不再連宿主（沒有登記）']);
    const before = Date.now();
    expect(await c.waitReady(5_000)).toBe(false);
    expect(Date.now() - before).toBeLessThan(1_000);
    await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_absent' });
  }, 10_000);

  it('連上之後收到 quarantined：在跑的呼叫是 host_lost，之後不再連、呼叫是 host_absent，只多記一行', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello-then-quarantined', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(true);
    await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_lost' });
    await sleep(500);
    expect(host.connections()).toBe(1);
    expect(await c.waitReady(5_000)).toBe(false);
    await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_absent' });
    expect(logs).toEqual(['[宿主] 連上了', '[宿主] 這個行程被隔離，不再連宿主（沒有登記）']);
  });

  // 宿主重起時走的順序：先失敗或斷線過，再連才知道被隔離了。
  it.each<{
    before: string;
    replies: readonly Reply[];
    /** 前幾次連上之後宿主斷線。 */
    hangUps?: number;
    /** 收到 quarantined 之前又連上了。 */
    readyAgain?: true;
    logs: readonly string[];
  }>([
    {
      before: '被 retry_later 拒過',
      replies: ['rejected', 'quarantined'],
      logs: ['連不上（宿主拒絕：沒有登記），重連中'],
    },
    {
      before: '被 retry_later 拒過、連上',
      replies: ['rejected', 'hello-then-quarantined'],
      readyAgain: true,
      logs: ['連不上（宿主拒絕：沒有登記），重連中', '連上了'],
    },
    {
      before: '連上、斷線',
      replies: ['hello', 'quarantined'],
      hangUps: 1,
      logs: ['連上了', '斷線（連線關了），重連中'],
    },
    {
      before: '連上、斷線、被 retry_later 拒過',
      replies: ['hello', 'rejected', 'quarantined'],
      hangUps: 1,
      logs: ['連上了', '斷線（連線關了），重連中'],
    },
    {
      before: '連上、斷線兩次',
      replies: ['hello', 'hello', 'quarantined'],
      hangUps: 2,
      logs: ['連上了', '斷線（連線關了），重連中', '連上了', '斷線（連線關了），重連中'],
    },
    {
      before: '連上、斷線、又連上',
      replies: ['hello', 'hello-then-quarantined'],
      hangUps: 1,
      readyAgain: true,
      logs: ['連上了', '斷線（連線關了），重連中', '連上了'],
    },
  ])(
    '$before之後才收到 quarantined：一樣停下不再連、多記一行',
    async ({ replies, hangUps = 0, readyAgain, logs: before }) => {
      const { path, logs, client } = setup();
      const host = fakeHost(path, [...replies, 'hello']);
      cleanups.push(host.close);
      await host.listening;
      const c = client();
      for (let n = 1; n <= hangUps; n += 1) {
        expect(await c.waitReady(5_000)).toBe(true);
        host.dropAll();
        await eventually(() => logs.length >= n * 2);
      }
      const start = Date.now();
      const waiting = c.waitReady(5_000);
      if (readyAgain) {
        expect(await waiting).toBe(true);
        await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_lost' });
      } else {
        expect(await waiting).toBe(false);
        expect(Date.now() - start).toBeLessThan(1_000);
      }
      await sleep(500);
      expect(c.state).toBe('closed');
      expect(host.connections()).toBe(replies.length);
      await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_absent' });
      expect(logs).toEqual(
        [...before, '這個行程被隔離，不再連宿主（沒有登記）'].map((line) => `[宿主] ${line}`),
      );
    },
    10_000,
  );

  it('宿主還不在時就開始連，起來之後才收到 quarantined：一樣停下不再連、多記一行', async () => {
    const { path, logs, client } = setup();
    const c = client();
    await eventually(() => logs.length === 1);
    const host = fakeHost(path, ['quarantined', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    expect(await c.waitReady(5_000)).toBe(false);
    await sleep(500);
    expect(c.state).toBe('closed');
    expect(host.connections()).toBe(1);
    expect(logs.slice(1)).toEqual(['[宿主] 這個行程被隔離，不再連宿主（沒有登記）']);
  }, 10_000);

  it('quarantined 後面同一塊還有別的框：都不理，只記一行', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['quarantined-then-hello', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(false);
    await sleep(200);
    expect(c.state).toBe('closed');
    expect(host.connections()).toBe(1);
    expect(logs).toEqual(['[宿主] 這個行程被隔離，不再連宿主（沒有登記）']);
  });

  it('連上、斷線之後再連被 retry_later 拒：照樣重連', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello', 'rejected', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    expect(await c.waitReady(5_000)).toBe(true);
    host.dropAll();
    await eventually(() => logs.length >= 2);
    expect(await c.waitReady(5_000)).toBe(true);
    expect(host.connections()).toBe(3);
  });

  it('連上之後收到 retry_later，兩次都是：在跑的呼叫是 host_lost，照樣重連', async () => {
    const { path, client } = setup();
    const host = fakeHost(path, ['hello-then-retry-later', 'hello-then-retry-later', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const c = client();
    for (const connections of [1, 2]) {
      expect(await c.waitReady(5_000)).toBe(true);
      expect(host.connections()).toBe(connections);
      await expect(c.call('s', 'm', null)).rejects.toMatchObject({ code: 'host_lost' });
    }
    expect(await c.waitReady(5_000)).toBe(true);
    expect(host.connections()).toBe(3);
  });

  it('經門面呼叫被隔離的連線：host_absent，不等', async () => {
    const { path, client } = setup();
    const host = fakeHost(path, ['quarantined', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const handle = createHostBridge({ waitMs: 5_000 });
    const c = client();
    handle.attach(c);
    const start = Date.now();
    const calling = handle.bridge.call('s', 'm', null);
    expect(c.state).toBe('connecting');
    await expect(calling).rejects.toMatchObject({ code: 'host_absent' });
    expect(Date.now() - start).toBeLessThan(1_000);
  }, 10_000);

  it('宿主接了連線不回話：5 秒左右斷線、記一行、再連；恢復回話就連上', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['silent', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    const start = Date.now();
    const c = client();
    await sleep(4_000);
    expect(host.connections()).toBe(1);
    expect(await c.waitReady(3_000)).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(5_000);
    expect(host.connections()).toBe(2);
    expect(logs).toEqual(['[宿主] 連不上（宿主沒在時限內回 hello），重連中', '[宿主] 連上了']);
  }, 15_000);

  it('宿主接了連線不回話時，等 hello 的計時器不撐住行程', async () => {
    const { path } = setup();
    const host = fakeHost(path, ['silent']);
    cleanups.push(host.close);
    await host.listening;
    // 子行程自己只有 stdin 撐著：stdin 關了還活著，就是這條連線撐住它。
    const script = `
      import { HostClient } from ${JSON.stringify(new URL('./client.ts', import.meta.url).href)};
      process.stdin.resume();
      new HostClient({ socketPath: ${JSON.stringify(path)}, token: 'abc', log: () => {} });
    `;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        stdio: ['pipe', 'ignore', 'inherit'],
      },
    );
    cleanups.push(() => {
      child.kill('SIGKILL');
    });
    const exited = once(child, 'exit');
    // `hello` 到了，計時器就已經起了。
    await vi.waitUntil(() => host.hellos.length === 1, 20_000);
    expect(child.exitCode).toBeNull();
    const start = Date.now();
    child.stdin.end();
    expect(await exited).toEqual([0, null]);
    expect(Date.now() - start).toBeLessThan(4_000);
  }, 30_000);

  it.each<{ before: string; replies: readonly Reply[]; hangUps: number }>([
    { before: '被拒過', replies: ['rejected', 'silent', 'hello'], hangUps: 0 },
    { before: '連上、斷線', replies: ['hello', 'silent', 'hello'], hangUps: 1 },
    { before: '連上、斷線兩次', replies: ['hello', 'hello', 'silent', 'hello'], hangUps: 2 },
  ])(
    '$before之後再連，宿主不回話：滿 5 秒才斷線、再連',
    async ({ replies, hangUps }) => {
      const { path, logs, client } = setup();
      const host = fakeHost(path, replies);
      cleanups.push(host.close);
      await host.listening;
      const silent = replies.length - 1;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const c = client();
        await drive(c, logs, host, hangUps);
        while (host.hellos.length < silent) {
          // 只推退避，不推等 `hello` 的那一段。
          if (host.connections() < silent) vi.advanceTimersByTime(1);
          await immediate();
        }
        vi.advanceTimersByTime(4_900);
        for (let i = 0; i < 20; i += 1) await immediate();
        expect(host.connections()).toBe(silent);
        while (c.state !== 'ready') {
          vi.advanceTimersByTime(10);
          await immediate();
        }
        expect(host.connections()).toBe(silent + 1);
      } finally {
        vi.useRealTimers();
      }
    },
    10_000,
  );

  it('時限到點時拒絕已經在緩衝區裡：記的是拒絕的原因', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['rejected-then-block', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    expect(await client().waitReady(10_000)).toBe(true);
    expect(logs).toEqual(['[宿主] 連不上（宿主拒絕：沒有登記），重連中', '[宿主] 連上了']);
  }, 20_000);

  it.each<{ order: string; earlier: readonly Reply[] }>([
    { order: '第一條連線', earlier: [] },
    { order: '被拒過之後再連', earlier: ['rejected'] },
  ])(
    '時限到點時回覆已經在緩衝區裡（$order）：照收，不砍掉好的連線',
    async ({ earlier }) => {
      const { path, logs, client } = setup();
      const host = fakeHost(path, [...earlier, 'hello-then-block']);
      cleanups.push(host.close);
      await host.listening;
      const c = client();
      expect(await c.waitReady(10_000)).toBe(true);
      await sleep(50);
      expect(c.state).toBe('ready');
      expect(host.connections()).toBe(earlier.length + 1);
      expect(logs).toHaveLength(earlier.length + 1);
      expect(logs.at(-1)).toBe('[宿主] 連上了');
    },
    20_000,
  );

  it('連上之後閒著沒有計時器', async () => {
    const { path, client } = setup();
    const host = fakeHost(path, ['hello']);
    cleanups.push(host.close);
    await host.listening;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const c = client();
      while (c.state !== 'ready') await new Promise((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('斷線與被拒都不只一次：每次連上之後，閒著都沒有計時器', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['hello', 'hello', 'rejected', 'rejected', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const c = client();
      await drive(c, logs, host, 2);
      const start = Date.now();
      let advanced = 0;
      while (c.state !== 'ready') {
        if (Date.now() - start > 5_000) throw new Error('等不到');
        // 只推過退避：沒清掉的 `hello` 計時器還沒到點，會留在計數裡。
        if (advanced < 1_000) vi.advanceTimersByTime(1);
        advanced += 1;
        await immediate();
      }
      expect(host.connections()).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('先被 retry_later 拒一次、再連上之後，閒著沒有計時器', async () => {
    const { path, logs, client } = setup();
    const host = fakeHost(path, ['rejected', 'hello']);
    cleanups.push(host.close);
    await host.listening;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const c = client();
      while (logs.length === 0) await new Promise((resolve) => setImmediate(resolve));
      expect(c.state).toBe('connecting');
      // 只走過第一次退避：沒清掉的 `hello` 計時器還沒到點，會留在計數裡。
      vi.advanceTimersByTime(10);
      while (c.state !== 'ready') await new Promise((resolve) => setImmediate(resolve));
      expect(host.connections()).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
