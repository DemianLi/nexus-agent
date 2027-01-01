import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUSY_WAIT_MS, DEFAULT_RECONNECT_WAIT_MS, HostMcpClient, Reassembly } from './host-pool.js';
import type { HostCallOptionsLike, HostCaller } from './host-pool.js';
import { isRequestTimeout, NO_REDACTION, probeLiveness } from '@nexus/mcp-pool';
import { toolCallOf } from '@nexus/mcp-pool/src/tool-call.js';
import { HumanInputUnavailable } from '@nexus/tools';
import type { ToolExec } from '@nexus/tools';
import { isConnectionLost } from './index.js';

/** 照 `docs/internals/mcp-host.md` 切塊：字串塊加摘要。 */
function pieces(
  text: string,
  size = 7,
): { chunks: string[]; summary: { chunks: number; bytes: number } } {
  const chunks: string[] = [];
  for (let at = 0; at < text.length; at += size) chunks.push(text.slice(at, at + size));
  return { chunks, summary: { chunks: chunks.length, bytes: Buffer.byteLength(text, 'utf8') } };
}

class HostError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Call {
  readonly method: string;
  readonly payload: Record<string, unknown>;
  readonly options: HostCallOptionsLike;
  /** 這個呼叫的編號。 */
  readonly id: number;
  reject(error: unknown): void;
}

/** 假宿主門面：`open` 送清單塊與 `ready` 後掛著不收尾；`call` 交給 `onCall`。 */
function fakeHost(options: {
  doc?: unknown;
  onCall?: (call: Call) => Promise<unknown> | undefined;
}) {
  const calls: Call[] = [];
  const state = { holdOpens: false };
  const held: (() => void)[] = [];
  const readyListeners = new Set<() => void>();
  let nextId = 10;
  const doc = options.doc ?? { tools: [], instructions: '', warning: null };
  const caller: HostCaller = {
    call(_service, method, payload, callOptions = {}) {
      const id = nextId++;
      callOptions.onId?.(id);
      return new Promise((resolve, reject) => {
        let settled = false;
        const call: Call = {
          method,
          payload: payload as Record<string, unknown>,
          options: callOptions,
          id,
          reject: (error) => {
            settled = true;
            reject(error as Error);
          },
        };
        calls.push(call);
        callOptions.signal?.addEventListener('abort', () => {
          call.reject(new HostError('cancelled', '取消了'));
        });
        if (method === 'open') {
          const complete = (): void => {
            // 已經結算的呼叫，宿主不會再送塊。
            if (settled) return;
            const { chunks, summary } = pieces(JSON.stringify(doc));
            for (const chunk of chunks) callOptions.onChunk?.(chunk);
            callOptions.onChunk?.({ ready: summary });
          };
          if (state.holdOpens) held.push(complete);
          else complete();
          return;
        }
        const handled = options.onCall?.(call);
        if (handled !== undefined) handled.then(resolve, reject);
      });
    },
    onReady(listener) {
      readyListeners.add(listener);
      return () => readyListeners.delete(listener);
    },
  };
  return {
    caller,
    calls,
    /** 之後的 `open` 不回 ready，等 `releaseOpens`（宿主還沒回來）。 */
    holdOpens: () => {
      state.holdOpens = true;
    },
    releaseOpens: () => {
      state.holdOpens = false;
      for (const complete of held.splice(0)) complete();
    },
    fireReady: () => {
      for (const listener of [...readyListeners]) listener();
    },
    opens: () => calls.filter((call) => call.method === 'open'),
  };
}

const server = { serverName: 'demo' };

/** 對一次 `call` 送結果塊並收尾。 */
function answer(call: Call, result: unknown): Promise<unknown> {
  const { chunks, summary } = pieces(JSON.stringify(result));
  for (const chunk of chunks) call.options.onChunk?.(chunk);
  return Promise.resolve(summary);
}

/** 只凍住額度用的 `performance`，計時器照真的走。期望值比到毫秒的測試要用：真時鐘過了 1 毫秒，額度就少 1。 */
async function withFrozenClock(run: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

describe('Reassembly', () => {
  it('塊數或位元組數對不上就拼不回', () => {
    const whole = new Reassembly();
    whole.push('ab');
    whole.push('中');
    expect(whole.text({ chunks: 2, bytes: 5 })).toBe('ab中');
    expect(() => whole.text({ chunks: 3, bytes: 5 })).toThrow('拼不回');
    expect(() => whole.text({ chunks: 2, bytes: 4 })).toThrow('拼不回');
  });

  it('不是字串的塊拒絕', () => {
    expect(() => {
      new Reassembly().push({ a: 1 });
    }).toThrow('不是字串');
  });
});

describe('HostMcpClient.open', () => {
  it('拼回清單，指引去掉標頭（instructionsOf 會再加一次）', async () => {
    const host = fakeHost({
      doc: {
        tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
        instructions: '### MCP server: demo\n\n先讀說明',
        warning: null,
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    expect(await client.listTools()).toEqual({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    });
    expect(client.getInstructions()).toBe('先讀說明');
    expect(host.opens()[0]?.payload).toEqual({ server, elicitation: false });
  });

  it('宿主給了 warning（連不上、沒寫 failOnStartupError）就當連不上，訊息原樣', async () => {
    const host = fakeHost({ doc: { tools: [], instructions: '', warning: '連不上 demo' } });
    await expect(HostMcpClient.open(host.caller, { server, elicitation: false })).rejects.toThrow(
      '連不上 demo',
    );
    // 放掉宿主的綁定：沒拿到工具的對話不算開著，宿主不為它再試。
    expect(host.calls[0]?.options.signal?.aborted).toBe(true);
  });

  it('ready 之前 open 就以錯結算，原樣丟出', async () => {
    const caller: HostCaller = {
      call: () => Promise.reject(new HostError('service_error', 'failOnStartupError 連不上')),
      onReady: () => () => undefined,
    };
    await expect(HostMcpClient.open(caller, { server, elicitation: false })).rejects.toThrow(
      'failOnStartupError 連不上',
    );
  });
});

describe('HostMcpClient 的 hidden', () => {
  it('照清單文件起始，之後照 open 推的 state；重新 open 用新那一份的文件', async () => {
    const doc = { tools: [], instructions: '', warning: null, hidden: true };
    const host = fakeHost({ doc });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    expect(client.hidden).toBe(true);
    const first = host.opens()[0];
    first?.options.onChunk?.({ state: { hidden: false } });
    expect(client.hidden).toBe(false);
    first?.options.onChunk?.({ state: { hidden: true } });
    expect(client.hidden).toBe(true);

    doc.hidden = false;
    first?.reject(new HostError('host_lost', '宿主重起'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    host.fireReady();
    expect(host.opens()).toHaveLength(2);
    expect(client.hidden).toBe(false);
    first?.options.onChunk?.({ state: { hidden: true } });
    expect(client.hidden).toBe(false);
  });
});

describe('HostMcpClient 的呼叫', () => {
  it('call 指到 open 的編號，params 是 JSON 文字，結果拼回', () =>
    withFrozenClock(async () => {
      const host = fakeHost({
        onCall: (call) => answer(call, { content: [{ type: 'text', text: '好' }] }),
      });
      const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
      const result = await client.callTool({ name: 'echo', arguments: { a: 1 } });
      expect(result).toEqual({ content: [{ type: 'text', text: '好' }] });
      const call = host.calls.find((item) => item.method === 'call');
      expect(call?.payload).toEqual({
        open: host.opens()[0]?.id,
        method: 'tools/call',
        params: JSON.stringify({ name: 'echo', arguments: { a: 1 } }),
        wait: { turn: 1, ms: DEFAULT_RECONNECT_WAIT_MS },
      });
    }));

  it('callTool 的 callId 與 caller 走呼叫選項，不進宿主的 call payload；沒給就不帶（#4261、#4764）', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { content: [] }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.callTool({ name: 'echo' }, { callId: 'call-1', caller: { threadId: 't' } });
    await client.callTool({ name: 'echo' });
    const [first, second] = host.calls.filter((item) => item.method === 'call');
    expect(first?.options.callId).toBe('call-1');
    expect(first?.options).toHaveProperty('caller', { threadId: 't' });
    expect(first?.payload).not.toHaveProperty('callId');
    expect(first?.payload).not.toHaveProperty('caller');
    expect(second?.options).not.toHaveProperty('callId');
    expect(second?.options).not.toHaveProperty('caller');
  });

  it('resources 三個方法各走自己的 method', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: call.payload.method }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.listResources({ cursor: 'c' });
    await client.listResourceTemplates();
    await client.readResource({ uri: 'u://x' });
    const methods = host.calls.filter((c) => c.method === 'call').map((c) => c.payload.method);
    expect(methods).toEqual(['resources/list', 'resources/templates/list', 'resources/read']);
  });

  it('呼叫端的 signal 中止就送取消', async () => {
    const host = fakeHost({ onCall: () => new Promise(() => undefined) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const controller = new AbortController();
    const pending = client.callTool({ name: 'x', arguments: {} }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error('不要了'));
    await expect(pending).rejects.toThrow('不要了');
    expect(host.calls.at(-1)?.options.signal?.aborted).toBe(true);
  });

  it('結果拼不回就丟錯，不當成功', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.options.onChunk?.('{"content"');
        return Promise.resolve({ chunks: 2, bytes: 10 });
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await expect(client.callTool({ name: 'x', arguments: {} })).rejects.toThrow('拼不回');
  });
});

describe('重新 open 失敗之後，沒有呼叫在等', () => {
  /** 沒人等時最長的間隔（毫秒），文件寫的 30 秒。 */
  const IDLE_MAX_MS = 30_000;
  const failed = new HostError('service_error', '連不上');
  const lost = new HostError('host_lost', '宿主重起');

  /** 工具藏著、宿主連線斷了又回來、第一次重新 `open` 失敗；之後的 `open` 都掛著，等測試決定。 */
  async function hiddenAndFailedOnce(
    log?: (message: string) => void,
    reconnectWaitMs = DEFAULT_RECONNECT_WAIT_MS,
  ) {
    const doc = { tools: [], instructions: '', warning: null, hidden: true };
    const host = fakeHost({ doc, onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs,
      ...(log !== undefined && { log }),
    });
    host.holdOpens();
    host.opens()[0]!.reject(lost);
    await vi.advanceTimersByTimeAsync(0);
    host.fireReady();
    expect(host.opens()).toHaveLength(2);
    host.opens()[1]!.reject(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.hidden).toBe(true);
    doc.hidden = false;
    return { host, client };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 讓每一次 `open` 都失敗，走 `ms` 毫秒；回每次 `open` 發出的時刻。 */
  async function failFor(host: ReturnType<typeof fakeHost>, ms: number): Promise<number[]> {
    const at: number[] = [];
    let seen = host.opens().length;
    for (let passed = 0; passed < ms; passed += 50) {
      await vi.advanceTimersByTimeAsync(50);
      for (const open of host.opens().slice(seen)) {
        seen += 1;
        at.push(performance.now());
        open.reject(failed);
      }
    }
    return at;
  }

  it('server 恢復之後沒有人做任何事，工具放回來，之後不再 open', async () => {
    const { host, client } = await hiddenAndFailedOnce();
    await failFor(host, 1_000);
    expect(client.hidden).toBe(true);
    host.releaseOpens();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.hidden).toBe(false);
    const opens = host.opens().length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(host.opens()).toHaveLength(opens);
  });

  it('一直失敗：間隔加倍到封頂，不停下；同一個原因只記一次', async () => {
    const logged: string[] = [];
    const { host } = await hiddenAndFailedOnce((message) => logged.push(message));
    const at = await failFor(host, 300_000);
    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    expect(gaps.slice(0, 3)).toEqual([200, 400, 800]);
    expect(gaps.slice(-3)).toEqual(Array(3).fill(IDLE_MAX_MS));
    expect(logged.filter((message) => message.includes(failed.message))).toHaveLength(1);
  });

  it('失敗原因在兩句之間來回：各記一次', async () => {
    const logged: string[] = [];
    const { host } = await hiddenAndFailedOnce((message) => logged.push(message));
    for (const reason of ['甲', '乙', '甲', '乙']) {
      await vi.advanceTimersByTimeAsync(5_000);
      host.opens().at(-1)!.reject(new HostError('service_error', reason));
      await vi.advanceTimersByTimeAsync(0);
    }
    const reasons = logged.map((message) => message.at(-1));
    expect(reasons.filter((reason) => reason === '甲' || reason === '乙')).toEqual(['甲', '乙']);
  });

  it('連上之後再斷：間隔從頭算，同一個原因再記一次', async () => {
    const logged: string[] = [];
    const { host } = await hiddenAndFailedOnce((message) => logged.push(message));
    await failFor(host, 120_000);
    host.releaseOpens();
    await vi.advanceTimersByTimeAsync(IDLE_MAX_MS);
    const bound = host.opens().length;
    host.holdOpens();
    host.opens().at(-1)!.reject(lost);
    const at = await failFor(host, 1_000);
    expect(host.opens().length - bound).toBe(at.length);
    expect(at.slice(1).map((time, index) => time - at[index]!)).toEqual([100, 200, 400]);
    expect(logged.filter((message) => message.includes(failed.message))).toHaveLength(2);
  });

  it('退避的空檔裡有呼叫進來：馬上開，之後最多隔 1 秒，server 好了就送出去', async () => {
    const { host, client } = await hiddenAndFailedOnce();
    await failFor(host, 120_000);
    const before = host.opens().length;
    const calling = client.callTool({ name: 'echo', arguments: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.opens()).toHaveLength(before + 1);
    host.opens().at(-1)!.reject(failed);
    const at = await failFor(host, 6_000);
    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    expect(gaps.slice(-2)).toEqual([1_000, 1_000]);
    host.releaseOpens();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(calling).resolves.toEqual({ ok: true });
  });

  it('空窗久了之後才有呼叫：間隔從頭算，短的額度也等得到恢復', async () => {
    const { host, client } = await hiddenAndFailedOnce(undefined, 900);
    await failFor(host, 120_000);
    const calling = client.callTool({ name: 'echo', arguments: {} });
    await vi.advanceTimersByTimeAsync(0);
    host.opens().at(-1)!.reject(failed);
    await failFor(host, 200);
    host.releaseOpens();
    await vi.advanceTimersByTimeAsync(400);
    await expect(calling).resolves.toEqual({ ok: true });
  });

  it('沒有宿主（host_absent）：沒人等就不再試，有呼叫在等照樣試到額度用完', async () => {
    const { host, client } = await hiddenAndFailedOnce(undefined, 900);
    await vi.advanceTimersByTimeAsync(1_000);
    const absent = new HostError('host_absent', '沒有宿主');
    host.opens().at(-1)!.reject(absent);
    const opens = host.opens().length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(host.opens()).toHaveLength(opens);

    const calling = client.callTool({ name: 'echo', arguments: {} }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    host.opens().at(-1)!.reject(absent);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.opens()).toHaveLength(opens + 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await calling).toMatchObject({ kind: 'unreachable' });
  });

  it('退避的空檔裡宿主又連回來：馬上開，只開一份，原本排著的不再開', async () => {
    const { host } = await hiddenAndFailedOnce();
    await failFor(host, 120_000);
    const before = host.opens().length;
    host.fireReady();
    host.fireReady();
    expect(host.opens()).toHaveLength(before + 1);
    await vi.advanceTimersByTimeAsync(2 * IDLE_MAX_MS);
    expect(host.opens()).toHaveLength(before + 1);
    host.releaseOpens();
    await vi.advanceTimersByTimeAsync(2 * IDLE_MAX_MS);
    expect(host.opens()).toHaveLength(before + 1);
  });

  it('宿主連回來的通知比綁定結束先到（組合行程那一條晚斷）：照樣自己再開', async () => {
    const host = fakeHost({});
    await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.fireReady();
    host.opens()[0]!.reject(lost);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.opens()).toHaveLength(2);
  });

  it.each(['退避的空檔', '正在開', '連著'])('%s的時候 close：不再開，也不記失敗', async (when) => {
    const logged: string[] = [];
    const { host, client } = await hiddenAndFailedOnce((message) => logged.push(message));
    if (when === '正在開') {
      await vi.advanceTimersByTimeAsync(100);
      expect(host.opens()).toHaveLength(3);
    }
    if (when === '連著') {
      host.releaseOpens();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.hidden).toBe(false);
    }
    const [opens, lines] = [host.opens().length, logged.length];
    await client.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(host.opens()).toHaveLength(opens);
    expect(host.opens().at(-1)!.options.signal?.aborted).toBe(true);
    expect(logged).toHaveLength(lines);
  });
});

describe('宿主連線斷了又連上', () => {
  it('送出去之後斷線（host_lost）：結果不明，不重送', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.reject(new HostError('host_lost', '呼叫送出之後宿主連線斷了，結果不明'));
        return undefined;
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await expect(client.callTool({ name: 'pay', arguments: {} })).rejects.toMatchObject({
      kind: 'interrupted',
    });
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(1);
  });

  it('組合行程拒絕（service_error）：不重送，原因原樣傳上去', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.reject(
          new HostError('service_error', '組合行程拒絕這次 MCP 呼叫：沒有對得上的人工核准'),
        );
        return undefined;
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await expect(client.callTool({ name: 'pay', arguments: {} })).rejects.toThrow(
      '沒有對得上的人工核准',
    );
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(1);
  });

  it('空窗裡的呼叫等重新 open 的綁定，用新的編號送', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const pending = client.callTool({ name: 'echo', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(0);
    host.releaseOpens();
    await expect(pending).resolves.toEqual({ ok: true });
    const second = host.opens()[1];
    expect(second).toBeDefined();
    expect(host.calls.find((c) => c.method === 'call')?.payload.open).toBe(second?.id);
  });

  it('等到期限（W）還沒有綁定：回連不上，不送出，之後綁定回來又能呼叫', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 30,
    });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toMatchObject({
      kind: 'unreachable',
      details: { waitedMs: 0 },
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(0);
    host.releaseOpens();
    await expect(client.callTool({ name: 'echo', arguments: {} })).resolves.toEqual({ ok: true });
  });

  it('沒指定 reconnectWaitMs 時期限就是 DEFAULT_RECONNECT_WAIT_MS：差一毫秒還在等，到了才回連不上', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    vi.useFakeTimers();
    try {
      host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
      await vi.advanceTimersByTimeAsync(5);
      let outcome: unknown;
      void client.callTool({ name: 'echo', arguments: {} }).catch((error: unknown) => {
        outcome = error;
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_RECONNECT_WAIT_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({ kind: 'unreachable' });
      expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('重新 open 單飛：等綁定的多個呼叫與 onReady 只發一次 open', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const calls = [1, 2, 3].map(() => client.callTool({ name: 'echo', arguments: {} }));
    host.fireReady();
    host.fireReady();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(host.opens()).toHaveLength(2);
    host.releaseOpens();
    await Promise.all(calls);
    expect(host.opens()).toHaveLength(2);
  });

  it('重新 open 被宿主回錯：綁定留空，下一次呼叫再經同一入口試；舊清單不被蓋掉', async () => {
    const host = fakeHost({
      doc: {
        tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
        instructions: '',
        warning: null,
      },
      onCall: (call) => answer(call, { ok: true }),
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    host.holdOpens();
    const first = client.callTool({ name: 'echo', arguments: {} }, {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    host.opens()[1]?.reject(new HostError('service_error', '宿主拒絕'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(host.opens()).toHaveLength(3);
    host.releaseOpens();
    await expect(first).resolves.toEqual({ ok: true });
    expect(await client.listTools()).toMatchObject({ tools: [{ name: 'echo' }] });
  });

  it('宿主對已失效的編號回 bad_payload：當作沒送出，改送新綁定（舊編號不重送）', async () => {
    let attempts = 0;
    const host: ReturnType<typeof fakeHost> = fakeHost({
      onCall: (call) => {
        attempts += 1;
        if (attempts > 1) return answer(call, { ok: true });
        // 呼叫帶著舊編號出去之後、宿主的回覆到之前：宿主連線重起，舊綁定結算、新綁定 ready；宿主對舊編號回「沒有已經 ready 的綁定」。
        return (async () => {
          host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
          await new Promise((resolve) => setTimeout(resolve, 5));
          host.fireReady();
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new HostError('bad_payload', '沒有已經 ready 的綁定');
        })();
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const oldId = host.opens()[0]?.id;
    await expect(client.callTool({ name: 'echo', arguments: {} })).resolves.toEqual({ ok: true });
    const sent = host.calls.filter((c) => c.method === 'call').map((c) => c.payload.open);
    expect(sent).toEqual([oldId, host.opens()[1]?.id]);
  });

  it('已失效的編號重試時 W 照算：新綁定一直沒 ready，呼叫在 W 之內回連不上', async () => {
    const host: ReturnType<typeof fakeHost> = fakeHost({
      onCall: () =>
        (async () => {
          host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
          await new Promise((resolve) => setTimeout(resolve, 5));
          host.holdOpens();
          host.fireReady();
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new HostError('bad_payload', '沒有已經 ready 的綁定');
        })(),
    });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 150,
    });
    const started = Date.now();
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toMatchObject({
      kind: 'unreachable',
      details: { waitedMs: 0 },
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('重新 open 連續失敗：重試間隔加倍，不是固定 50 毫秒連打宿主', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 900,
    });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const calling = client.callTool({ name: 'echo', arguments: {} }).catch((e: unknown) => e);
    // 之後每一次 open 都失敗。
    const failAll = setInterval(() => {
      for (const open of host.opens().slice(1))
        open.reject(new HostError('service_error', '連不上'));
    }, 5);
    await new Promise((resolve) => setTimeout(resolve, 700));
    clearInterval(failAll);
    // 固定 50 毫秒的話 700 毫秒內會試約 14 次；加倍（50、100、200、400…）只有 4～5 次。
    expect(host.opens().length - 1).toBeLessThanOrEqual(6);
    expect(await calling).toMatchObject({ kind: 'unreachable' });
  });

  it('宿主對當前編號回 bad_payload：照真錯回出去，不重送', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.reject(new HostError('bad_payload', 'params 不合法'));
        return undefined;
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow('params 不合法');
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(1);
  });

  it('宿主回的錯，cause 鏈裡帶 Not connected／Connection closed 字樣：換掉，isConnectionLost 不認', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.reject(
          new Error('server 層的錯', {
            cause: new Error('wrapped', {
              cause: new Error('Connection closed (MCP error -32000)'),
            }),
          }),
        );
        return undefined;
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const error = await client.callTool({ name: 'echo', arguments: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isConnectionLost(error)).toBe(false);
  });

  it('資源讀取逾時後的探活：宿主那一代不會被判卡死，onclose 不被叫（TS 的 Supervisor 不重連）', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    let closed = 0;
    client.onclose = () => {
      closed += 1;
    };
    let stalled = 0;
    probeLiveness(
      { calls: new Map(), sdk: client as never, closed: Promise.resolve(), livenessTimeoutMs: 10 },
      () => {
        stalled += 1;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stalled).toBe(0);
    expect(closed).toBe(0);
  });

  it('宿主路徑上不送 _meta（由宿主一家帶）', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: true });
    await client.callTool({ name: 'echo', arguments: {}, _meta: { capabilities: 1 } });
    const params = JSON.parse(
      String(host.calls.find((c) => c.method === 'call')?.payload.params),
    ) as Record<string, unknown>;
    expect(params).toEqual({ name: 'echo', arguments: {} });
  });

  it('server 層的連線字樣不被 isConnectionLost 認成掉線；逾時不算掉線', async () => {
    const host = fakeHost({
      onCall: (call) => {
        call.reject(new HostError('service_error', 'MCP error -32000: Connection closed'));
        return undefined;
      },
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const error = await client.callTool({ name: 'echo', arguments: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isConnectionLost(error)).toBe(false);
    expect((error as Error).message).toContain('Connection closed'.toLowerCase());
    const waited = fakeHost({});
    const idle = await HostMcpClient.open(waited.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 10,
    });
    waited.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    waited.holdOpens();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const disconnected = await idle.callTool({ name: 'x', arguments: {} }).catch((e: unknown) => e);
    expect(isConnectionLost(disconnected)).toBe(false);
    expect(isRequestTimeout(disconnected)).toBe(false);
  });

  it('逾時由宿主算；這一側只留一個更晚的保險計時（剩下的額度加時限、建立連線再加寬限），到了送取消、算逾時', async () => {
    const host = fakeHost({ onCall: () => new Promise(() => undefined) });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 9_000,
    });
    vi.useFakeTimers();
    try {
      let outcome: unknown;
      void client
        .callTool({ name: 'slow', arguments: {} }, { timeout: 55_000 })
        .catch((error: unknown) => {
          outcome = error;
        });
      // 重連用掉 9 秒、執行 55 秒、兩次建立連線各 4.5 秒：都還在宿主的時限裡，這一側不能先判。
      await vi.advanceTimersByTimeAsync(9_000 + 55_000 + 9_000 + 5_000);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(outcome).toMatchObject({ kind: 'timeout', details: { limitMs: 55_000 } });
      expect(host.calls.at(-1)?.options.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('宿主重起不叫 onclose：不是 server 掉線，TS 的監督者不重連', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    let closed = 0;
    client.onclose = () => {
      closed += 1;
    };
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    host.fireReady();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(closed).toBe(0);
    expect(host.opens()).toHaveLength(2);
  });

  it('自己 close 叫一次 onclose，Supervisor 才確認得到這一代關掉了', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    let closed = 0;
    client.onclose = () => {
      closed += 1;
    };
    await client.close();
    await client.close();
    expect(closed).toBe(1);
  });

  it('close 之後 onReady 不再重新 open，且取消 open 呼叫', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.close();
    expect(host.opens()[0]?.options.signal?.aborted).toBe(true);
    host.fireReady();
    expect(host.opens()).toHaveLength(1);
  });
});

describe('每一句話最多等一次', () => {
  /** 宿主照 `script` 逐次回收尾的值。 */
  async function opened(
    script: ((wait: { turn: number; ms: number }) => unknown)[],
    options: { sentence?: () => number | undefined; reconnectWaitMs?: number } = {},
  ) {
    const waits: { turn: number; ms: number }[] = [];
    const host = fakeHost({
      onCall: (call) => {
        const wait = call.payload.wait as { turn: number; ms: number };
        waits.push(wait);
        return Promise.resolve(script.shift()?.(wait));
      },
    });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      reconnectWaitMs: 10_000,
      ...options,
    });
    const call = () =>
      client
        .callTool({ name: 'echo', arguments: {} }, { timeout: 60_000 })
        .catch((e: unknown) => e);
    return { host, waits, call };
  }

  const down = (leftMs: number, waitedMs: number) => () => ({
    chunks: 0,
    bytes: 0,
    wait: { leftMs, waitedMs },
    failure: { code: 'unreachable', message: 'mcp-client(demo): server is disconnected' },
  });

  it('同一句帶宿主回報的剩餘額度，新的一句重新給、編號變大', () =>
    withFrozenClock(async () => {
      let sentence = 1;
      const { waits, call } = await opened([down(0, 10_000), down(0, 10_000), down(0, 10_000)], {
        sentence: () => sentence,
      });
      expect(await call()).toMatchObject({
        kind: 'unreachable',
        details: { waitedMs: 10_000, limitMs: 60_000 },
      });
      await call();
      sentence = 2;
      await call();
      expect(waits).toEqual([
        { turn: 1, ms: 10_000 },
        { turn: 1, ms: 0 },
        { turn: 2, ms: 10_000 },
      ]);
    }));

  it('不知道是第幾句：每次呼叫各算一句', () =>
    withFrozenClock(async () => {
      const { waits, call } = await opened([down(0, 10_000), down(0, 10_000)]);
      await call();
      await call();
      expect(waits.map((wait) => wait.ms)).toEqual([10_000, 10_000]);
      expect(waits[1]!.turn).toBeGreaterThan(waits[0]!.turn);
    }));

  it('等宿主回來的時間也從同一份扣；宿主重起後的第二次等，說得出這一句已經試過重連', async () => {
    const { host, waits, call } = await opened([down(300, 9_700)], {
      sentence: () => 1,
      reconnectWaitMs: 10_000,
    });
    await call();
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    // 宿主一直不回來：只等剩下的 300 毫秒，不是再等一份。
    expect(await call()).toMatchObject({ kind: 'unreachable', details: { waitedMs: 9_700 } });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(waits).toHaveLength(1);
  });

  it('同時等宿主的兩個呼叫只扣一次', async () => {
    const ok = () => ({ chunks: 1, bytes: 2 });
    const { host, waits, call } = await opened([ok, ok, ok], {
      sentence: () => 1,
      reconnectWaitMs: 2_000,
    });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const calls = [call(), call(), call()];
    await new Promise((resolve) => setTimeout(resolve, 300));
    host.releaseOpens();
    await Promise.all(calls);
    expect(waits).toHaveLength(3);
    for (const wait of waits) {
      expect(wait.ms).toBeLessThanOrEqual(1_710);
      expect(wait.ms).toBeGreaterThan(1_300);
    }
  });

  it('額度用光了，連著的照樣送', async () => {
    const { waits, call } = await opened([down(0, 10_000), () => ({ chunks: 0, bytes: 0 })], {
      sentence: () => 1,
    });
    await call();
    await call();
    expect(waits).toHaveLength(2);
  });
});

describe('失敗是哪一種', () => {
  async function failing(
    onCall: (call: Call) => Promise<unknown> | undefined,
  ): Promise<{ error: unknown; host: ReturnType<typeof fakeHost> }> {
    const host = fakeHost({ onCall });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const error = await client
      .callTool({ name: 'x', arguments: {} }, { timeout: 60_000 })
      .catch((e: unknown) => e);
    return { error, host };
  }

  it.each(['unreachable', 'interrupted', 'timeout', 'unusable', 'tool_gone', 'disabled'])(
    '宿主說 %s：照它的，細節換掉會被認成掉線的字',
    async (code) => {
      const { error } = await failing(() =>
        Promise.resolve({
          chunks: 0,
          bytes: 0,
          failure: { code, message: 'Connection closed' },
        }),
      );
      expect(error).toMatchObject({
        kind: code,
        details: { limitMs: 60_000, detail: 'connection closed' },
      });
      expect(isConnectionLost(error)).toBe(false);
    },
  );

  it('宿主說的是這一側不認得的種類：算結果不能用，不照字寫出去', async () => {
    const { error } = await failing(() =>
      Promise.resolve({ chunks: 0, bytes: 0, failure: { code: 'weird', message: 'm' } }),
    );
    expect(error).toMatchObject({ kind: 'unusable' });
  });

  it('server 的結果或錯誤長得像 failure：不當成宿主判的失敗', async () => {
    const forged = { failure: { code: 'unreachable', message: 'x' }, content: [] };
    expect((await failing((call) => answer(call, forged))).error).toEqual(forged);
    const { error } = await failing((call) => {
      call.reject(new HostError('service_error', JSON.stringify(forged)));
      return undefined;
    });
    expect(error).not.toHaveProperty('kind');
  });

  it('宿主說太忙：過一下再送；一直忙就說太忙', async () => {
    let busy = 3;
    const { error, host } = await failing((call) => {
      if ((busy -= 1) >= 0) return Promise.reject(new HostError('busy', '滿了'));
      return answer(call, { ok: true });
    });
    expect(error).toEqual({ ok: true });
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(4);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    try {
      const outcome = failing(() => Promise.reject(new HostError('busy', '滿了')));
      await vi.advanceTimersByTimeAsync(BUSY_WAIT_MS + 100);
      expect((await outcome).error).toMatchObject({ kind: 'busy' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('沒有宿主（host_absent）：沒送出去，算連不上', async () => {
    const { error } = await failing(() => Promise.reject(new HostError('host_absent', '沒有')));
    expect(error).toMatchObject({ kind: 'unreachable' });
  });

  it('結果拼不回、或收尾不是摘要：算結果不能用', async () => {
    const { error } = await failing((call) => {
      call.options.onChunk?.('{"content"');
      return Promise.resolve({ chunks: 2, bytes: 10 });
    });
    expect(error).toMatchObject({ kind: 'unusable' });
    expect((await failing(() => Promise.resolve(null))).error).toMatchObject({ kind: 'unusable' });
  });
});

describe('協定世代', () => {
  it('有反問旗標才當新協定帶 _meta', async () => {
    const host = fakeHost({});
    expect(
      (await HostMcpClient.open(host.caller, { server, elicitation: true })).getProtocolEra(),
    ).toBe('modern');
    expect(
      (await HostMcpClient.open(host.caller, { server, elicitation: false })).getProtocolEra(),
    ).toBe('legacy');
  });
});

describe('宿主路徑上一直反問', () => {
  it('問滿 10 輪後停下：宿主收到 11 次 tools/call，之後沒有更多', async () => {
    const asking = {
      resultType: 'input_required',
      inputRequests: {
        auth: {
          method: 'elicitation/create',
          params: { mode: 'url', message: '請授權', url: 'https://example.test/a' },
        },
      },
    };
    let asked = 0;
    const host = fakeHost({
      // 50 次之後給結果：上限失效時這條是紅的，不會停不下來。
      onCall: (call) => answer(call, (asked += 1) > 50 ? { content: [] } : asking),
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: true });
    const call = toolCallOf(
      client as never,
      'demo',
      { name: 'probe', inputSchema: { type: 'object' } },
      { elicitation: true, timeoutMs: 1000, redactor: NO_REDACTION },
    );
    const exec = {
      callId: 'call_1',
      interrupt: () => Promise.reject(new HumanInputUnavailable()),
    } as unknown as ToolExec;
    await expect(call({}, exec)).rejects.toMatchObject({
      name: 'McpToolError',
      message: expect.stringMatching(/"probe" on server "demo".*after 10 rounds/u) as string,
    });
    const sent = (): number => host.calls.filter((item) => item.method === 'call').length;
    expect(sent()).toBe(11);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent()).toBe(11);
  });
});

describe('toolCallOf 走宿主', () => {
  const question = {
    resultType: 'input_required',
    inputRequests: {
      q: { method: 'elicitation/create', params: { message: '?', requestedSchema: {} } },
    },
    requestState: 's',
  };
  const exec = {
    callId: 'call_1',
    interrupt: () => Promise.resolve({ responses: { q: { action: 'decline' } } }),
  } as unknown as ToolExec;

  async function run(
    replies: ((call: Call) => Promise<unknown>)[],
    outputSchema?: object,
  ): Promise<{ outcome: unknown; sent: number }> {
    const host = fakeHost({ onCall: (call) => replies.shift()!(call) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: true });
    const call = toolCallOf(
      client as never,
      'demo',
      { name: 'ask', inputSchema: { type: 'object' }, outputSchema } as never,
      { elicitation: true, timeoutMs: 1000, redactor: NO_REDACTION },
    );
    const outcome = await call({}, exec).catch((error: unknown) => error);
    return { outcome, sent: host.calls.filter((item) => item.method === 'call').length };
  }

  const failed = (code: string) => () =>
    Promise.resolve({ chunks: 0, bytes: 0, failure: { code, message: 'm' } });

  it('反問第二輪沒送出去：前一輪可能做了事，算可能已經執行，不說沒執行', async () => {
    const second = await run([(call) => answer(call, question), failed('unreachable')]);
    expect(second.outcome).toMatchObject({ kind: 'interrupted' });
    expect(second.sent).toBe(2);
    // 對照：第一輪沒送出去就是沒執行。
    expect((await run([failed('unreachable')])).outcome).toMatchObject({ kind: 'unreachable' });
  });

  it('結果不合工具宣告的 outputSchema、或沒有 structuredContent：算結果不能用；合的照收', async () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
    for (const result of [{ content: [], structuredContent: { n: 'x' } }, { content: [] }]) {
      const { outcome } = await run([(call) => answer(call, result)], schema);
      expect(outcome).toMatchObject({ kind: 'unusable' });
    }
    const good = { content: [], structuredContent: { n: 1 } };
    const { outcome } = await run([(call) => answer(call, good)], schema);
    expect(outcome).toMatchObject({ ok: true });
  });
});
