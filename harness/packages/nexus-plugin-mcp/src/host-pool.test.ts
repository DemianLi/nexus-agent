import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_REBIND_WAIT_MS,
  HostMcpClient,
  REPEAT_RETAKE_WAIT_MS,
  unlessAborted,
  Reassembly,
} from './host-pool.js';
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
        const call: Call = {
          method,
          payload: payload as Record<string, unknown>,
          options: callOptions,
          id,
          reject,
        };
        calls.push(call);
        callOptions.signal?.addEventListener('abort', () => {
          reject(new HostError('cancelled', '取消了'));
        });
        if (method === 'open') {
          const complete = (): void => {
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

describe('HostMcpClient.retake', () => {
  const hiddenDoc = () => ({ tools: [], instructions: '', warning: null, hidden: true });

  it('沒藏著（含正在重試）不再 open', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.retake();
    expect(host.opens()).toHaveLength(1);
  });

  it('藏著：放掉舊的綁定再 open 一次，舊的之後推的不算', async () => {
    const doc = hiddenDoc();
    const host = fakeHost({ doc, onCall: (call) => answer(call, { resources: [] }) });
    const logs: string[] = [];
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      log: (message) => logs.push(message),
    });
    doc.hidden = false;
    host.holdOpens();
    const taking = client.retake();
    // 新的還沒 ready，舊的已經放掉：同時取用好幾台也不多佔綁定。
    expect(host.opens()[0]?.options.signal?.aborted).toBe(true);
    host.releaseOpens();
    await taking;
    const [first, second] = host.opens();
    expect(client.hidden).toBe(false);
    expect(first?.options.signal?.aborted).toBe(true);
    expect(second?.options.signal?.aborted).toBe(false);
    first?.options.onChunk?.({ state: { hidden: true } });
    expect(client.hidden).toBe(false);
    await client.listResources();
    expect(host.calls.at(-1)?.payload).toMatchObject({ open: second?.id });
    expect(logs).toEqual([]);
  });

  it('等新的 ready 才回；同時兩次只發一次 open；工具呼叫也先等它', async () => {
    const host = fakeHost({ doc: hiddenDoc(), onCall: (call) => answer(call, { resources: [] }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    let done = 0;
    const count = (): void => {
      done += 1;
    };
    const taking = [client.retake().then(count), client.retake().then(count)];
    const calling = client.listResources().then(count);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([done, host.opens().length, host.calls.length]).toEqual([0, 2, 2]);
    host.releaseOpens();
    await Promise.all([...taking, calling]);
    expect(done).toBe(3);
    expect(host.calls.at(-1)?.payload).toMatchObject({ open: host.opens()[1]?.id });
  });

  it('呼叫端中止就不等換綁定', async () => {
    const host = fakeHost({ doc: hiddenDoc() });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    void client.retake();
    const abort = new AbortController();
    const calling = client.listResources(undefined, { signal: abort.signal });
    abort.abort();
    await expect(calling).rejects.toThrow();
    expect(host.calls.filter((call) => call.method === 'call')).toEqual([]);
  });

  it('宿主回錯：還是藏著，下一次再開', async () => {
    const host = fakeHost({ doc: hiddenDoc() });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    host.holdOpens();
    const taking = client.retake();
    host.opens()[1]?.reject(new HostError('service_error', 'failOnStartupError'));
    await taking;
    expect(client.hidden).toBe(true);
    host.releaseOpens();
    await client.retake();
    expect(host.opens()).toHaveLength(3);
  });

  it('上一次回來還藏著：之後最多等一小段；宿主推放回過就照平常等', async () => {
    const doc = hiddenDoc();
    const host = fakeHost({ doc });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.retake();
    vi.useFakeTimers();
    try {
      host.holdOpens();
      let done = false;
      const again = client.retake().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(REPEAT_RETAKE_WAIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      await again;
      host.releaseOpens();
      await vi.advanceTimersByTimeAsync(0);
      // 放回又藏起來（另一次放棄）：這一次照平常等到 `ready`。
      const bound = host.opens().at(-1);
      bound?.options.onChunk?.({ state: { hidden: false } });
      bound?.options.onChunk?.({ state: { hidden: true } });
      host.holdOpens();
      done = false;
      const next = client.retake().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(REPEAT_RETAKE_WAIT_MS * 4);
      expect(done).toBe(false);
      host.releaseOpens();
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlessAborted：進來之前就中止的不等', async () => {
    const abort = new AbortController();
    abort.abort();
    await unlessAborted(new Promise<void>(() => undefined), abort.signal);
  });

  it('關掉的 client 不 open', async () => {
    const host = fakeHost({ doc: hiddenDoc() });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.close();
    await client.retake();
    expect(host.opens()).toHaveLength(1);
  });
});

describe('HostMcpClient 的呼叫', () => {
  it('call 指到 open 的編號，params 是 JSON 文字，結果拼回', async () => {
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
    });
  });

  it('callTool 的 callId 走呼叫選項，不進宿主的 call payload；沒給就不帶（#4261）', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { content: [] }) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await client.callTool({ name: 'echo' }, { callId: 'call-1' });
    await client.callTool({ name: 'echo' });
    const [first, second] = host.calls.filter((item) => item.method === 'call');
    expect(first?.options.callId).toBe('call-1');
    expect(first?.payload).not.toHaveProperty('callId');
    expect(second?.options).not.toHaveProperty('callId');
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

describe('outputSchema 驗證（SDK 替我們做的，宿主給的是原文）', () => {
  const definition = {
    name: 'typed',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  };

  it('structuredContent 對不上 schema 就丟錯', async () => {
    const host = fakeHost({
      onCall: (call) => answer(call, { content: [], structuredContent: { n: 'x' } }),
    });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    await expect(
      client.callTool({ name: 'typed', arguments: {} }, { toolDefinition: definition as never }),
    ).rejects.toThrow('output schema');
  });

  it('沒有 structuredContent 也丟錯；isError 不驗；對得上就過', async () => {
    const results = [
      { content: [] },
      { content: [], isError: true },
      { content: [], structuredContent: { n: 1 } },
    ];
    const host = fakeHost({ onCall: (call) => answer(call, results.shift()) });
    const client = await HostMcpClient.open(host.caller, { server, elicitation: false });
    const options = { toolDefinition: definition as never };
    await expect(client.callTool({ name: 'typed', arguments: {} }, options)).rejects.toThrow(
      'did not return structured content',
    );
    await expect(client.callTool({ name: 'typed', arguments: {} }, options)).resolves.toMatchObject(
      {
        isError: true,
      },
    );
    await expect(client.callTool({ name: 'typed', arguments: {} }, options)).resolves.toMatchObject(
      {
        structuredContent: { n: 1 },
      },
    );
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
    await expect(client.callTool({ name: 'pay', arguments: {} })).rejects.toThrow(
      'result is unknown',
    );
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

  it('等到期限（W）還沒有綁定：回 server is disconnected，不送出，之後綁定回來又能呼叫', async () => {
    const host = fakeHost({ onCall: (call) => answer(call, { ok: true }) });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      rebindWaitMs: 30,
    });
    host.holdOpens();
    host.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      'server is disconnected',
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(host.calls.filter((c) => c.method === 'call')).toHaveLength(0);
    host.releaseOpens();
    await expect(client.callTool({ name: 'echo', arguments: {} })).resolves.toEqual({ ok: true });
  });

  it('沒指定 rebindWaitMs 時期限就是 DEFAULT_REBIND_WAIT_MS：差一毫秒還在等，到了才回 server is disconnected', async () => {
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
      await vi.advanceTimersByTimeAsync(DEFAULT_REBIND_WAIT_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(String(outcome)).toContain('server is disconnected');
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

  it('已失效的編號重試時 W 照算：新綁定一直沒 ready，呼叫在 W 之內回 server is disconnected', async () => {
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
      rebindWaitMs: 150,
    });
    const started = Date.now();
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      'server is disconnected',
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('重新 open 連續失敗：重試間隔加倍，不是固定 50 毫秒連打宿主', async () => {
    const host = fakeHost({});
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      rebindWaitMs: 900,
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
    expect(String(await calling)).toContain('server is disconnected');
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
      rebindWaitMs: 10,
    });
    waited.opens()[0]?.reject(new HostError('host_lost', '斷了'));
    waited.holdOpens();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const disconnected = await idle.callTool({ name: 'x', arguments: {} }).catch((e: unknown) => e);
    expect(isConnectionLost(disconnected)).toBe(false);
    expect(isRequestTimeout(disconnected)).toBe(false);
  });

  it('逾時由宿主算；門面只留一個比它晚 W 的保險計時，到了送取消並丟 REQUEST_TIMEOUT', async () => {
    const host = fakeHost({ onCall: () => new Promise(() => undefined) });
    const client = await HostMcpClient.open(host.caller, {
      server,
      elicitation: false,
      rebindWaitMs: 20,
    });
    const started = Date.now();
    const error = await client
      .callTool({ name: 'slow', arguments: {} }, { timeout: 20 })
      .catch((e: unknown) => e);
    expect(isRequestTimeout(error)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(host.calls.at(-1)?.options.signal?.aborted).toBe(true);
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
