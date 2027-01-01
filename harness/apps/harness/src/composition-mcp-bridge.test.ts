import {
  ABSENT_HOST_BRIDGE,
  HostCallError,
  PairCallError,
  PairPeerGoneError,
  PairSendError,
  type HostBridge,
  type Json,
  type PairCallOptions,
} from '@nexus/host-bridge';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
} from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import {
  compositionMcpInterface,
  createCompositionMcpLink,
  MCP_CALL_METHOD,
  MCP_OPEN_METHOD,
  MCP_RELEASE_METHOD,
  MCP_WATCH_METHOD,
  type McpBridgeClient,
} from './composition-mcp-bridge.js';

interface Sent {
  readonly method: string;
  readonly payload: Json;
  readonly options: PairCallOptions | undefined;
  resolve(value: Json): void;
  reject(error: unknown): void;
}

function fakeBridge(): McpBridgeClient & { readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    call: (method, payload, options) =>
      new Promise<Json>((resolve, reject) => {
        sent.push({ method, payload, options, resolve, reject });
      }),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function sentAt(bridge: { readonly sent: Sent[] }, index: number): Promise<Sent> {
  for (let round = 0; round < 50; round += 1) {
    const found = bridge.sent[index];
    if (found !== undefined) return found;
    await tick();
  }
  throw new Error(`橋上沒有第 ${String(index)} 次呼叫`);
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;

function opened() {
  const bridge = fakeBridge();
  const link = createCompositionMcpLink();
  link.connect(bridge);
  return { bridge, host: link.bridge(ABSENT_HOST_BRIDGE) };
}

async function openReady(
  host: HostBridge,
  bridge: ReturnType<typeof fakeBridge>,
  controller = new AbortController(),
) {
  const chunks: unknown[] = [];
  let id = -1;
  const settled = host
    .call(
      'mcp/client',
      'open',
      {
        server: { serverName: 'docs', connection: { url: 'https://never.sent' } },
        elicitation: true,
      },
      {
        signal: controller.signal,
        onId: (got) => (id = got),
        onChunk: (chunk) => chunks.push(chunk),
      },
    )
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  const open = await sentAt(bridge, 0);
  open.options?.onChunk?.('{"tools":[]');
  open.resolve({ binding: 7, ready: { chunks: 1, bytes: 11 } });
  const watch = await sentAt(bridge, 1);
  return { id, chunks, settled, open, watch, controller };
}

describe('createCompositionMcpLink', () => {
  it('open 只送名字與 elicitation，清單塊原樣轉，橋收尾時轉一塊 ready，再 watch 同一個綁定', async () => {
    const { bridge, host } = opened();
    const { id, chunks, open, watch } = await openReady(host, bridge);
    expect(open.method).toBe(MCP_OPEN_METHOD);
    expect(open.payload).toEqual({ name: 'docs', elicitation: true });
    expect(id).toBeGreaterThan(0);
    expect(chunks).toEqual(['{"tools":[]', { ready: { chunks: 1, bytes: 11 } }]);
    expect(watch.method).toBe(MCP_WATCH_METHOD);
    expect(watch.payload).toEqual({ binding: 7 });
    watch.options?.onChunk?.('hidden');
    watch.options?.onChunk?.('shown');
    expect(chunks.slice(2)).toEqual([{ state: { hidden: true } }, { state: { hidden: false } }]);
  });

  it('沒寫 elicitation 或不是 true 一律送 false；沒有 serverName 當場回 bad_payload，不上橋', async () => {
    const { bridge, host } = opened();
    void host.call('mcp/client', 'open', { server: { serverName: 'a' } }).catch(() => undefined);
    expect((await sentAt(bridge, 0)).payload).toEqual({ name: 'a', elicitation: false });
    const missing = await host
      .call('mcp/client', 'open', { server: {} })
      .catch((error: unknown) => error);
    expect(codeOf(missing)).toBe('bad_payload');
    const noServer = await host.call('mcp/client', 'open', 'x').catch((error: unknown) => error);
    expect(codeOf(noServer)).toBe('bad_payload');
    expect(bridge.sent).toHaveLength(1);
  });

  it('open 掛著不收尾：取消時送 mcp_release 並以 cancelled 結算', async () => {
    const { bridge, host } = opened();
    const { settled, controller } = await openReady(host, bridge);
    let done = false;
    void settled.then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    controller.abort();
    const result = await settled;
    expect(result.ok).toBe(false);
    expect(codeOf((result as { error: unknown }).error)).toBe('cancelled');
    const release = await sentAt(bridge, 2);
    expect(release.method).toBe(MCP_RELEASE_METHOD);
    expect(release.payload).toEqual({ binding: 7 });
  });

  it('橋收尾之前就取消了：放掉剛拿到的綁定，以 cancelled 結算，不 watch', async () => {
    const { bridge, host } = opened();
    const controller = new AbortController();
    const settled = host
      .call('mcp/client', 'open', { server: { serverName: 'docs' } }, { signal: controller.signal })
      .catch((error: unknown) => error);
    const open = await sentAt(bridge, 0);
    controller.abort();
    open.resolve({ binding: 3, ready: { chunks: 0, bytes: 0 } });
    expect(codeOf(await settled)).toBe('cancelled');
    const release = await sentAt(bridge, 1);
    expect(release.method).toBe(MCP_RELEASE_METHOD);
    expect(release.payload).toEqual({ binding: 3 });
    expect(bridge.sent.map((sent) => sent.method)).not.toContain(MCP_WATCH_METHOD);
  });

  it('收 ready 塊的人丟錯（清單拼不回）：放掉剛拿到的綁定，以那個錯結算，不 watch', async () => {
    const { bridge, host } = opened();
    const broken = new Error('拼不回');
    const settled = host
      .call(
        'mcp/client',
        'open',
        { server: { serverName: 'docs' } },
        {
          onChunk: () => {
            throw broken;
          },
        },
      )
      .catch((error: unknown) => error);
    (await sentAt(bridge, 0)).resolve({ binding: 5, ready: { chunks: 1, bytes: 1 } });
    expect(await settled).toBe(broken);
    expect(bridge.sent.slice(1).map(({ method, payload }) => ({ method, payload }))).toEqual([
      { method: MCP_RELEASE_METHOD, payload: { binding: 5 } },
    ]);
  });

  it('綁定在組合行程那邊結束（watch 收尾）或 watch 失敗：open 以 host_lost 或對應的碼結算，之後指到它的 call 回 bad_payload', async () => {
    const ended = opened();
    const first = await openReady(ended.host, ended.bridge);
    first.watch.resolve(null);
    const result = await first.settled;
    expect(codeOf((result as { error: unknown }).error)).toBe('host_lost');
    const stale = await ended.host
      .call('mcp/client', 'call', { open: first.id, method: 'tools/call', params: '{}' })
      .catch((error: unknown) => error);
    expect(codeOf(stale)).toBe('bad_payload');

    const failed = opened();
    const second = await openReady(failed.host, failed.bridge);
    second.watch.reject(new PairPeerGoneError('橋斷了'));
    expect(codeOf(((await second.settled) as { error: unknown }).error)).toBe('host_lost');
  });

  it.each(['paused', 'busy'] as const)(
    'watch 送不出去、release 也是（%s）：再送到放掉為止，放掉之前同一台不開新的，別台照開',
    async (reason) => {
      const { bridge, host } = opened();
      const { settled, watch } = await openReady(host, bridge);
      const paused = new PairSendError(reason, '現在送不了');
      watch.reject(paused);
      expect(codeOf(((await settled) as { error: unknown }).error)).toBe('busy');
      const first = await sentAt(bridge, 2);
      expect(first).toMatchObject({ method: MCP_RELEASE_METHOD, payload: { binding: 7 } });
      first.reject(paused);

      const open = (serverName: string) =>
        void host.call('mcp/client', 'open', { server: { serverName } }).catch(() => undefined);
      open('docs');
      open('other');
      expect(await sentAt(bridge, 3)).toMatchObject({
        method: MCP_OPEN_METHOD,
        payload: { name: 'other' },
      });
      await expect.poll(() => bridge.sent.length).toBe(5);
      expect(bridge.sent[4]).toMatchObject({ method: MCP_RELEASE_METHOD, payload: { binding: 7 } });
      bridge.sent[4]!.resolve(null);
      expect(await sentAt(bridge, 5)).toMatchObject({
        method: MCP_OPEN_METHOD,
        payload: { name: 'docs' },
      });
    },
  );

  it('watch 送不出去而橋已經斷了：release 只送一次', async () => {
    const { bridge, host } = opened();
    const { settled, watch } = await openReady(host, bridge);
    watch.reject(new PairPeerGoneError('橋斷了'));
    await settled;
    (await sentAt(bridge, 2)).reject(new PairPeerGoneError('橋斷了'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(bridge.sent).toHaveLength(3);
  });

  it('call 把 open 的本地編號換成 binding，塊與結果原樣過；配新編號給 onId', async () => {
    const { bridge, host } = opened();
    const { id } = await openReady(host, bridge);
    const pieces: unknown[] = [];
    let callId = -1;
    const result = host.call(
      'mcp/client',
      'call',
      {
        open: id,
        method: 'tools/call',
        params: '{"name":"x"}',
        wait: { turn: 3, ms: 9_000 },
      },
      { onChunk: (piece) => pieces.push(piece), onId: (got) => (callId = got) },
    );
    const sent = await sentAt(bridge, 2);
    expect(sent.method).toBe(MCP_CALL_METHOD);
    expect(sent.payload).toStrictEqual({
      binding: 7,
      method: 'tools/call',
      params: '{"name":"x"}',
      wait: { turn: 3, ms: 9_000 },
    });
    expect(callId).toBeGreaterThan(id);
    sent.options?.onChunk?.('{"content":[]}');
    // 收尾的值整份原樣：宿主判的失敗與等重連的帳都在裡面。
    const ended = {
      chunks: 1,
      bytes: 14,
      wait: { leftMs: 0, waitedMs: 9_000 },
      failure: { code: 'unreachable', message: 'm' },
    };
    sent.resolve(ended);
    expect(await result).toEqual(ended);
    expect(pieces).toEqual(['{"content":[]}']);
  });

  it('call 帶的 callId 放進 mcp_call（#4261）', async () => {
    const { bridge, host } = opened();
    const { id } = await openReady(host, bridge);
    void host
      .call(
        'mcp/client',
        'call',
        { open: id, method: 'tools/call', params: '{}' },
        { callId: 'call-1' },
      )
      .catch(() => undefined);
    const sent = await sentAt(bridge, 2);
    expect(sent.payload).toEqual({
      binding: 7,
      method: 'tools/call',
      params: '{}',
      callId: 'call-1',
    });
  });

  it('跟內容無關的送不出去（暫停）不拿掉 callId 重送（#4261）', async () => {
    const { bridge, host } = opened();
    const { id } = await openReady(host, bridge);
    const failed = host
      .call(
        'mcp/client',
        'call',
        { open: id, method: 'tools/call', params: '{}' },
        { callId: 'call-1' },
      )
      .catch((error: unknown) => error);
    (await sentAt(bridge, 2)).reject(new PairSendError('paused', '暫停'));
    await tick();
    expect(bridge.sent).toHaveLength(3);
    expect(codeOf(await failed)).toBe('busy');
  });

  describe('tools/call 帶記著它的那份日誌的把手（#4764）', () => {
    const call = (method: string, caller: unknown, id: number, signal?: AbortSignal) =>
      [
        'mcp/client',
        'call',
        { open: id, method, params: '{}' },
        { callId: 'c1', caller, ...(signal !== undefined && { signal }) },
      ] as const;
    const callerOf = (threadId: string | undefined, agent: unknown) => ({
      callId: 'c1',
      threadId,
      agent,
    });

    async function withLogs(of: (session: string) => Promise<number | null | undefined>) {
      const bridge = fakeBridge();
      const link = createCompositionMcpLink({ of });
      link.connect(bridge);
      const host = link.bridge(ABSENT_HOST_BRIDGE);
      return { bridge, host, ...(await openReady(host, bridge)) };
    }

    it.each([
      ['主對話', callerOf('t', { kind: 'root' }), 't'],
      ['前景子代理', callerOf('t', { kind: 'subagent', runId: 'tools:1' }), 't/tools:1'],
      ['背景子代理', callerOf('t/bg-1', { kind: 'subagent', runId: 'bg-1' }), 't/bg-1'],
    ])('%s：照自己那份找', async (_name, caller, session) => {
      const asked: string[] = [];
      const { bridge, host, id } = await withLogs((of) => {
        asked.push(of);
        return Promise.resolve(3);
      });
      void host.call(...call('tools/call', caller, id)).catch(() => undefined);
      expect((await sentAt(bridge, 2)).payload).toMatchObject({ callId: 'c1', log: 3 });
      expect(asked).toEqual([session]);
    });

    it('那份日誌有行交不出去：帶 null，不帶把手', async () => {
      const { bridge, host, id } = await withLogs(() => Promise.resolve(null));
      void host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id))
        .catch(() => undefined);
      expect((await sentAt(bridge, 2)).payload).toMatchObject({ callId: 'c1', log: null });
    });

    it('認不出是誰、找不到那一份就不帶；資源的方法不問', async () => {
      const asked: string[] = [];
      const { bridge, host, id } = await withLogs((of) => {
        asked.push(of);
        return Promise.resolve(undefined);
      });
      const root = callerOf('t', { kind: 'root' });
      for (const sent of [
        call('tools/call', callerOf('t', undefined), id),
        call('tools/call', callerOf(undefined, { kind: 'root' }), id),
        call('resources/read', root, id),
        call('tools/call', root, id),
      ]) {
        void host.call(...sent).catch(() => undefined);
      }
      for (const index of [2, 3, 4, 5]) {
        expect((await sentAt(bridge, index)).payload).not.toHaveProperty('log');
      }
      expect(asked).toEqual(['t']);
    });

    it('等把手時取消：以 cancelled 結算，之後也不上橋', async () => {
      let give: (log: number) => void = () => undefined;
      const { bridge, host, id } = await withLogs(() => new Promise((resolve) => (give = resolve)));
      const controller = new AbortController();
      const settled = host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id, controller.signal))
        .catch((error: unknown) => error);
      await tick();
      controller.abort();
      expect(codeOf(await settled)).toBe('cancelled');
      give(3);
      await tick();
      expect(bridge.sent).toHaveLength(2);
    });

    it('沒給 logs：照樣送，不帶 log', async () => {
      const { bridge, host } = opened();
      const { id } = await openReady(host, bridge);
      void host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id))
        .catch(() => undefined);
      expect((await sentAt(bridge, 2)).payload).not.toHaveProperty('log');
    });

    it('綁定本來就不在：當場回 bad_payload，不問把手', async () => {
      const asked: string[] = [];
      const { host, id } = await withLogs((of) => {
        asked.push(of);
        return Promise.resolve(3);
      });
      const failed = host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id + 1))
        .catch((error: unknown) => error);
      expect(codeOf(await failed)).toBe('bad_payload');
      expect(asked).toEqual([]);
    });

    it('送之前就取消了：不等把手，以 cancelled 結算，不上橋', async () => {
      const { bridge, host, id } = await withLogs(() => new Promise(() => undefined));
      const settled = host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id, AbortSignal.abort()))
        .catch((error: unknown) => error);
      expect(codeOf(await settled)).toBe('cancelled');
      expect(bridge.sent).toHaveLength(2);
    });

    it('等把手時綁定沒了：回 bad_payload，不上橋', async () => {
      let give: (log: number) => void = () => undefined;
      const { bridge, host, id, watch } = await withLogs(
        () => new Promise((resolve) => (give = resolve)),
      );
      const settled = host
        .call(...call('tools/call', callerOf('t', { kind: 'root' }), id))
        .catch((error: unknown) => error);
      await tick();
      watch.resolve(null);
      await tick();
      give(3);
      expect(codeOf(await settled)).toBe('bad_payload');
      expect(bridge.sent).toHaveLength(2);
    });
  });

  it('call 的 signal 交給橋（取消由橋送 cancel）；沒有 onChunk 也送得出去', async () => {
    const { bridge, host } = opened();
    const { id } = await openReady(host, bridge);
    const controller = new AbortController();
    void host
      .call(
        'mcp/client',
        'call',
        { open: id, method: 'tools/call', params: '{}' },
        { signal: controller.signal },
      )
      .catch(() => undefined);
    const sent = await sentAt(bridge, 2);
    expect(sent.options?.signal).toBe(controller.signal);
    expect(sent.options?.onChunk).toBeUndefined();
  });

  it('call 指到沒有的綁定：當場回 bad_payload，不上橋', async () => {
    const { bridge, host } = opened();
    const payloads: Json[] = [
      { open: 99, method: 'tools/call', params: '{}' },
      { method: 'tools/call' },
      'x',
    ];
    for (const payload of payloads) {
      const error = await host
        .call('mcp/client', 'call', payload)
        .catch((caught: unknown) => caught);
      expect(codeOf(error)).toBe('bad_payload');
    }
    expect(bridge.sent).toEqual([]);
  });

  it.each([
    ['送不出去（PairSendError）', new PairSendError('not_connected', '沒連上'), 'host_unavailable'],
    ['橋暫停收', new PairSendError('paused', '暫停'), 'busy'],
    ['自己發的呼叫太多', new PairSendError('busy', '已經到上限'), 'busy'],
    ['橋斷了（PairPeerGoneError）', new PairPeerGoneError('斷'), 'host_lost'],
    ['組合行程名額滿（busy）', new PairCallError('busy', '宿主那條連線忙'), 'busy'],
    [
      '組合行程沒連上宿主',
      new PairCallError('service_error', '組合行程沒連上宿主'),
      'host_unavailable',
    ],
    [
      '宿主斷線',
      new PairCallError('service_error', '宿主斷線，這個綁定沒了；要重新 mcp_open'),
      'host_lost',
    ],
    ['宿主回的其他錯', new PairCallError('denied', '不給'), 'denied'],
    [
      'server 的錯（service_error，別的訊息）',
      new PairCallError('service_error', 'server 回錯'),
      'service_error',
    ],
  ] as const)('call 失敗：%s → %s', async (_label, error, code) => {
    const { bridge, host } = opened();
    const { id } = await openReady(host, bridge);
    const result = host
      .call('mcp/client', 'call', { open: id, method: 'tools/call', params: '{}' })
      .catch((caught: unknown) => caught);
    (await sentAt(bridge, 2)).reject(error);
    const caught = await result;
    expect(caught).toBeInstanceOf(HostCallError);
    expect(codeOf(caught)).toBe(code);
  });

  it('open 失敗照同一張表換碼；不是橋的錯原樣拋；收尾形狀不對回 service_error', async () => {
    const { bridge, host } = opened();
    const first = host
      .call('mcp/client', 'open', { server: { serverName: 'a' } })
      .catch((e: unknown) => e);
    (await sentAt(bridge, 0)).reject(new PairCallError('service_error', '組合行程沒連上宿主'));
    expect(codeOf(await first)).toBe('host_unavailable');
    const plain = new Error('別的');
    const second = host
      .call('mcp/client', 'open', { server: { serverName: 'a' } })
      .catch((e: unknown) => e);
    (await sentAt(bridge, 1)).reject(plain);
    expect(await second).toBe(plain);
    const third = host
      .call('mcp/client', 'open', { server: { serverName: 'a' } })
      .catch((e: unknown) => e);
    (await sentAt(bridge, 2)).resolve({ binding: 'x', ready: {} });
    expect(codeOf(await third)).toBe('service_error');
    const fourth = host
      .call('mcp/client', 'open', { server: { serverName: 'a' } })
      .catch((e: unknown) => e);
    (await sentAt(bridge, 3)).resolve({ binding: 2, ready: 5 });
    expect(codeOf(await fourth)).toBe('service_error');
  });

  it('open 沒給 signal、onId、onChunk 也開得成：塊與 ready 沒人收不出錯，watch 收尾照樣以 host_lost 結算', async () => {
    const { bridge, host } = opened();
    const settled = host
      .call('mcp/client', 'open', { server: { serverName: 'bare' } })
      .catch((error: unknown) => error);
    const open = await sentAt(bridge, 0);
    expect(open.options?.signal).toBeUndefined();
    open.options?.onChunk?.('{"tools":[]}');
    open.resolve({ binding: 5, ready: { chunks: 1, bytes: 12 } });
    const watch = await sentAt(bridge, 1);
    expect(watch.payload).toEqual({ binding: 5 });
    watch.options?.onChunk?.('hidden');
    watch.resolve(null);
    expect(codeOf(await settled)).toBe('host_lost');
  });

  it('組合行程沒有這幾個 method（沒帶 --host-socket）：回 host_absent，訊息講明沒有宿主', async () => {
    const { bridge, host } = opened();
    const settled = host
      .call('mcp/client', 'open', { server: { serverName: 'x' } })
      .catch((error: unknown) => error);
    (await sentAt(bridge, 0)).reject(new PairCallError('unknown_method', 'mcp_open'));
    const error = await settled;
    expect(codeOf(error)).toBe('host_absent');
    expect((error as Error).message).toContain('--host-socket');
    expect(bridge.sent).toHaveLength(1);
  });

  it('連上橋之前發的呼叫等到 connect 才送', async () => {
    const link = createCompositionMcpLink();
    const host = link.bridge(ABSENT_HOST_BRIDGE);
    void host.call('mcp/client', 'open', { server: { serverName: 'late' } }).catch(() => undefined);
    await tick();
    const bridge = fakeBridge();
    link.connect(bridge);
    expect((await sentAt(bridge, 0)).payload).toEqual({ name: 'late', elicitation: false });
  });

  it('mcp/client 以外的服務交給 fallback；mcp/client 別的 method 回 unknown_method', async () => {
    const calls: unknown[] = [];
    const fallback: HostBridge = {
      call: (...args) => {
        calls.push(args);
        return Promise.resolve('fallback');
      },
      onReady: () => () => undefined,
      onEvent: () => () => undefined,
    };
    const link = createCompositionMcpLink();
    const host = link.bridge(fallback);
    expect(await host.call('fs/read', 'get', { path: 'a' })).toBe('fallback');
    expect(calls).toEqual([['fs/read', 'get', { path: 'a' }, undefined]]);
    const unknown = await host.call('mcp/client', 'list', {}).catch((error: unknown) => error);
    expect(codeOf(unknown)).toBe('unknown_method');
  });
});

describe('compositionMcpInterface', () => {
  it('host-row 只交 serverName、標 sandboxedByHost；憑證每個引用都回占位值；池、沙箱包裝與守衛沒有', () => {
    const row = compositionMcpInterface(MCP_HOST_ROW_SERVICE) as ((config: unknown) => unknown) & {
      sandboxedByHost?: unknown;
    };
    expect(
      row({
        serverName: 'docs',
        connection: { transport: 'http', url: 'https://secret.example/?t=1' },
      }),
    ).toEqual({ serverName: 'docs' });
    expect(row.sandboxedByHost).toBe(true);
    const credentials = compositionMcpInterface(MCP_CREDENTIALS_SERVICE) as {
      resolve(name: string, use: string): string;
    };
    expect(credentials.resolve('A', 'header')).toBe(credentials.resolve('B', 'env'));
    expect(credentials.resolve('A', 'header').length).toBeGreaterThanOrEqual(16);
    for (const name of [MCP_POOL_SERVICE, MCP_SANDBOX_SERVICE, MCP_GUARD_SERVICE, 'other']) {
      expect(compositionMcpInterface(name)).toBeUndefined();
    }
  });
});
