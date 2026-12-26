/**
 * 外溢層的預算算術：不管內容長什麼樣，換過的那一則
 * **含通知在內不超過預算**，頭尾的暗號留得住，儲存拋錯就原樣交出。組裝與日誌那一半在 `harness/apps/harness/src/spill-policy.test.ts`。
 */

import { ToolMessage } from '@langchain/core/messages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSpillPolicyListener,
  formatSpillNotice,
  SPILL_RETRIEVAL_HINT,
} from './spill-policy.js';
import type { SpillPolicyOptions, SpillSaveRequest, SpillStore } from './spill-policy.js';
import { createToolPostExecuteMiddleware } from './tool-pipeline.js';

/** 正式組裝裡外溢住的位置：`tools/post-execute` 的外層。 */
function createSpillPolicyMiddleware(options: SpillPolicyOptions): unknown {
  return createToolPostExecuteMiddleware(undefined, {
    outer: [createSpillPolicyListener(options)],
  });
}
import { estimateTextTokens } from './token-estimate.js';

const clock = vi.hoisted(() => ({ now: 0, nextEstimateCostMs: 0 }));

vi.mock('./token-estimate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./token-estimate.js')>();
  return {
    ...actual,
    estimateTextTokens: (text: string) => {
      clock.now += clock.nextEstimateCostMs;
      clock.nextEstimateCostMs = 0;
      return actual.estimateTextTokens(text);
    },
  };
});

const HEAD = 'HEAD-9931';
const TAIL = 'TAIL-4407';

interface Saved {
  readonly requests: SpillSaveRequest[];
}

function fakeStore(): SpillStore & Saved {
  const requests: SpillSaveRequest[] = [];
  return {
    requests,
    saveText: (request) => {
      requests.push(request);
      return Promise.resolve({
        locator: `/large_tool_results/abc123def456-${request.suggestedName}`,
        bytes: Buffer.byteLength(request.content, 'utf8'),
        retrievalHint: SPILL_RETRIEVAL_HINT,
      });
    },
  };
}

type Wrap = (
  request: { toolCall: { name: string; id: string; args: object } },
  handler: (request: unknown) => Promise<unknown>,
) => Promise<unknown>;

async function through(
  store: SpillStore,
  maxInlineTokens: number,
  result: ToolMessage,
  toolName = 'bulk',
  warn?: (message: string) => void,
): Promise<unknown> {
  const middleware = createSpillPolicyMiddleware({
    maxInlineTokens,
    store,
    ...(warn === undefined ? {} : { warn }),
  });
  const wrap = (middleware as unknown as { wrapToolCall: Wrap }).wrapToolCall;
  return wrap({ toolCall: { name: toolName, id: 'call_1', args: {} } }, () =>
    Promise.resolve(result),
  );
}

function message(content: ToolMessage['content'], status?: 'error' | 'success'): ToolMessage {
  return new ToolMessage({
    content,
    tool_call_id: 'call_1',
    name: 'bulk',
    ...(status ? { status } : {}),
  });
}

const SHAPES: readonly (readonly [string, string])[] = [
  [
    '英文多行',
    Array.from({ length: 4_000 }, (_, i) => `line ${i} alpha beta ${i * 7919}`).join('\n'),
  ],
  ['中文', '這是一段很長的中文說明，用來確認每個字約佔零點九個 token。'.repeat(2_000)],
  ['單一超長行', 'abcdefghij'.repeat(10_000)],
  ['大量空白與換行', `x${' \n\t'.repeat(60_000)}y`],
  ['表情符號（代理對）', '🙂🙃😀😃'.repeat(2_500)],
  ['JSON', JSON.stringify(Array.from({ length: 5_000 }, (_, i) => ({ id: i, name: `item-${i}` })))],
];

describe('不管內容長什麼樣，換過的那一則不超過預算', () => {
  it.each(SHAPES)('%s', async (_, body) => {
    const store = fakeStore();
    const text = `${HEAD}\n${body}\n${TAIL}`;
    const budget = 2_000;
    expect(estimateTextTokens(text)).toBeGreaterThan(budget);
    const out = (await through(store, budget, message(text))) as ToolMessage;
    const seen = out.content as string;
    expect(estimateTextTokens(seen)).toBeLessThanOrEqual(budget);
    expect(seen).toContain(HEAD);
    expect(seen).toContain(TAIL);
    expect(seen).toContain('Full formatted result stored at: /large_tool_results/');
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]?.content).toBe(text);
    // 來源與建議檔名照 dsh `spill-policy/src/index.ts:103-106`（#1553 N0949）。
    expect(store.requests[0]?.source).toEqual({
      kind: 'tool',
      toolName: 'bulk',
      callId: 'call_1',
      label: 'result',
    });
    expect(store.requests[0]?.suggestedName).toBe('bulk.txt');
    // 代理對不能被切成兩半：留下的字串要能無損轉成 UTF-8 再轉回來。
    expect(Buffer.from(seen, 'utf8').toString('utf8')).toBe(seen);
  });

  it('通知裡的略過位元組數是對的', async () => {
    const store = fakeStore();
    const text = `${HEAD}\n${SHAPES[0]![1]}\n${TAIL}`;
    const out = (await through(store, 1_500, message(text))) as ToolMessage;
    const seen = out.content as string;
    const omitted = Number(/Omitted (\d+) bytes\./u.exec(seen)?.[1]);
    const [head, rest] = seen.split('\n\n[...]\n\n') as [string, string];
    const tail = rest.slice(0, rest.lastIndexOf('\n\n('));
    expect(omitted).toBe(
      Buffer.byteLength(text, 'utf8') -
        Buffer.byteLength(head, 'utf8') -
        Buffer.byteLength(tail, 'utf8'),
    );
  });
});

describe('原樣交出的情形', () => {
  const big = `${HEAD}\n${SHAPES[0]![1]}`;

  it('預算內', async () => {
    const store = fakeStore();
    const result = message('短短的');
    expect(await through(store, 2_000, result)).toBe(result);
    expect(store.requests).toHaveLength(0);
  });

  it('read_file 放過', async () => {
    const store = fakeStore();
    const result = message(big);
    expect(await through(store, 500, result, 'read_file')).toBe(result);
    expect(store.requests).toHaveLength(0);
  });

  it('失敗的結果（status: error）不處理', async () => {
    const store = fakeStore();
    const result = message(big, 'error');
    expect(await through(store, 500, result)).toBe(result);
  });

  it('有非文字區塊', async () => {
    const store = fakeStore();
    const result = message([
      { type: 'text', text: big },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
    expect(await through(store, 500, result)).toBe(result);
    expect(store.requests).toHaveLength(0);
  });

  it('儲存拋錯：保留原結果並講一聲', async () => {
    const warnings: string[] = [];
    const store: SpillStore = { saveText: () => Promise.reject(new Error('磁碟滿了')) };
    const result = message(big);
    expect(await through(store, 500, result, 'bulk', (m) => warnings.push(m))).toBe(result);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('磁碟滿了');
  });

  it('算預覽超過時限：保留原結果並講一聲', async () => {
    const warnings: string[] = [];
    const result = message(big);
    const middleware = createSpillPolicyMiddleware({
      maxInlineTokens: 500,
      store: fakeStore(),
      timeBudgetMs: 0,
      warn: (m) => warnings.push(m),
    });
    const wrap = (middleware as unknown as { wrapToolCall: Wrap }).wrapToolCall;
    expect(
      await wrap({ toolCall: { name: 'bulk', id: 'call_1', args: {} } }, () =>
        Promise.resolve(result),
      ),
    ).toBe(result);
    expect(warnings[0]).toContain('算預覽花太久');
  });

  it('預算小到連通知都放不下：保留原結果，而且不留下白存的檔以外的東西', async () => {
    const store = fakeStore();
    const result = message(big);
    expect(await through(store, 20, result)).toBe(result);
  });
});

describe('算預覽的時間預算（假時鐘）', () => {
  const big = `${HEAD}\n${SHAPES[0]![1]}`;

  beforeEach(() => {
    clock.now = 0;
    clock.nextEstimateCostMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clock.nextEstimateCostMs = 0;
  });

  async function timed(duringSave: () => void, beforeFirstAwait: () => void = () => {}) {
    const warnings: string[] = [];
    const inner = fakeStore();
    const store: SpillStore = {
      saveText: async (request) => {
        beforeFirstAwait();
        await Promise.resolve();
        duringSave();
        return inner.saveText(request);
      },
    };
    const listener = createSpillPolicyMiddleware({
      maxInlineTokens: 500,
      store,
      timeBudgetMs: 100,
      warn: (m) => warnings.push(m),
    });
    const wrap = (listener as unknown as { wrapToolCall: Wrap }).wrapToolCall;
    const result = message(big);
    const out = (await wrap({ toolCall: { name: 'bulk', id: 'call_1', args: {} } }, () =>
      Promise.resolve(result),
    )) as ToolMessage;
    return { result, out, warnings, requests: inner.requests };
  }

  it('存檔慢於預算：照樣換成預覽，存下去的是全文', async () => {
    const slow = () => {
      clock.now += 10_000;
    };
    const { out, warnings, requests } = await timed(slow, slow);
    expect(out.content).toContain('Full formatted result stored at: /large_tool_results/');
    expect(estimateTextTokens(out.content as string)).toBeLessThanOrEqual(500);
    expect(requests[0]?.content).toBe(big);
    expect(warnings).toEqual([]);
  });

  it('存完之後算預覽超過預算：保留原結果並講一聲', async () => {
    const { result, out, warnings, requests } = await timed(() => {
      clock.nextEstimateCostMs = 1_000;
    });
    expect(requests).toHaveLength(1);
    expect(out).toBe(result);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('算預覽花太久');
  });

  it('存檔前後的計算時間合計：各自沒超過、加起來超過就保留原結果', async () => {
    clock.nextEstimateCostMs = 60;
    const { result, out, warnings, requests } = await timed(() => {
      clock.now += 10_000;
      clock.nextEstimateCostMs = 60;
    });
    expect(requests).toHaveLength(1);
    expect(out).toBe(result);
    expect(warnings[0]).toContain('算預覽花太久');
  });
});

describe('通知措辭', () => {
  it('溢出通知逐字固定', () => {
    expect(
      formatSpillNotice(1234, {
        locator: '/large_tool_results/x.txt',
        bytes: 1234,
        retrievalHint: 'HINT',
      }),
    ).toBe(
      '(Omitted 1234 bytes. Full formatted result stored at: /large_tool_results/x.txt. HINT)',
    );
  });
});

describe('沒有 tool_call.id 的呼叫', () => {
  it('存檔的來源用這次呼叫的 callId，不看結果上的 tool_call_id', async () => {
    const store = fakeStore();
    const middleware = createSpillPolicyMiddleware({ maxInlineTokens: 100, store });
    const wrap = (middleware as unknown as { wrapToolCall: Wrap }).wrapToolCall;
    const result = new ToolMessage({
      content: 'x'.repeat(10_000),
      tool_call_id: 'from_result',
      name: 'bulk',
    });
    await wrap({ toolCall: { name: 'bulk', args: {} } } as never, () => Promise.resolve(result));
    expect(store.requests[0]?.source).toEqual({
      kind: 'tool',
      toolName: 'bulk',
      callId: '',
      label: 'result',
    });
  });
});
