/**
 * 摘要連續失敗的退避。每條都共用同一顆 `createSummarizer`，`checkpoint_ns` 的最後一段逐步換掉，跟真的圖一樣。
 */

import { ContextOverflowError } from '@langchain/core/errors';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import {
  BIG,
  callSummarizer,
  conversation,
  countingModel,
  TOKEN_TRIGGER,
} from './summary-rig.fixture.js';
import { createSummarizer, DEFAULT_SUMMARIZATION } from './summarization.js';
import type { SummarizationSettings } from './summarization.js';
import { TokenAnchorBook } from './token-estimate.js';
import { TURN_CANCEL_CONFIG_KEY } from './turn-cancel.js';

/** 只回工具呼叫、沒有文字：摘要被拒收。 */
const toolCallOnly = () =>
  new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'read_file', args: {} }] });
const text = () => new AIMessage('## 正常摘要');

/** 一次失敗的摘要打兩次模型：索引條目一次、現況一次。 */
const CALLS_PER_ATTEMPT = 2;

function rig(settings: Partial<SummarizationSettings> = TOKEN_TRIGGER) {
  const reports: string[] = [];
  let reply: () => unknown = toolCallOnly;
  const model = countingModel(() => reply());
  const middleware = createSummarizer(
    { write: async (path: string) => ({ path }) } as never,
    { ...DEFAULT_SUMMARIZATION, retainTokens: 1, ...settings },
    new TokenAnchorBook(),
    undefined,
    false,
    undefined,
    undefined,
    (message) => reports.push(message),
  );
  let steps = 0;
  /** 跑一步；回這一步打了幾次摘要模型與送出去的請求。 */
  async function step(
    options: {
      messages?: BaseMessage[];
      thread?: string;
      /** `checkpoint_ns` 最後一段之前的部分：給了就是子代理。 */
      parent?: string;
      signal?: AbortSignal;
      handlerThrows?: (call: number) => Error | undefined;
    } = {},
  ) {
    steps += 1;
    const messages = options.messages ?? conversation();
    const own = `model_request:${steps}`;
    const handled: BaseMessage[][] = [];
    const before = model.invokes;
    const outcome = await callSummarizer(
      middleware,
      {
        messages,
        state: { messages },
        model,
        runtime: {
          configurable: {
            thread_id: options.thread ?? 't',
            checkpoint_ns: options.parent === undefined ? own : `${options.parent}|${own}`,
            ...(options.signal === undefined ? {} : { [TURN_CANCEL_CONFIG_KEY]: options.signal }),
          },
        },
      },
      handled,
      options.handlerThrows,
    );
    return { ...outcome, handled, calls: model.invokes - before };
  }
  return {
    step,
    reports,
    model,
    replyWith: (next: () => unknown) => {
      reply = next;
    },
  };
}

/** 跑 `count` 步，回有打摘要模型的是第幾步（1 起算）。 */
async function attemptedSteps(r: ReturnType<typeof rig>, count: number): Promise<number[]> {
  const attempted: number[] = [];
  for (let index = 1; index <= count; index += 1) {
    if ((await r.step()).calls > 0) attempted.push(index);
  }
  return attempted;
}

const overflow = (at: ContextOverflowError) => (call: number) => (call === 1 ? at : undefined);

describe('摘要一直拿不到文字：退避', () => {
  it('連續 20 個超過門檻的步：摘要模型呼叫不超過 10 次，20 個主請求原樣送出', async () => {
    const r = rig();
    for (let index = 0; index < 20; index += 1) {
      const out = await r.step();
      expect(out.error).toBeUndefined();
      expect(out.handled).toHaveLength(1);
      expect(out.handled[0]).toHaveLength(7);
    }
    expect(r.model.invokes).toBeLessThanOrEqual(10);
  });

  it('隔的步數越來越大、有上限；每次失敗的警告寫出連續次數與隔幾步', async () => {
    const r = rig();
    expect(await attemptedSteps(r, 40)).toEqual([1, 2, 5, 10, 19, 28, 37]);
    expect(
      r.reports.map((line) =>
        /連續失敗 (\d+) 次，(?:下一步再試|接下來 (\d+) 步不試)/.exec(line)?.slice(1),
      ),
    ).toEqual([
      ['1', undefined],
      ['2', '2'],
      ['3', '4'],
      ['4', '8'],
      ['5', '8'],
      ['6', '8'],
      ['7', '8'],
    ]);
  });

  it('訊息數門檻觸發的也退避', async () => {
    const r = rig({ trigger: [{ type: 'messages', value: 3 }] });
    expect(await attemptedSteps(r, 10)).toEqual([1, 2, 5, 10]);
  });

  it.each(Array.from({ length: 20 }, (_, index) => index))(
    '失敗 %i 步之後模型恢復回文字：最多再過 10 步就壓縮成功',
    async (failingSteps) => {
      const r = rig();
      for (let index = 0; index < failingSteps; index += 1) await r.step();
      r.replyWith(text);
      let waited = 0;
      let sent: BaseMessage[] = [];
      do {
        sent = (await r.step()).handled[0]!;
        waited += 1;
      } while (sent.length === 7 && waited < 20);
      expect(sent.length).toBeLessThan(7);
      expect(waited).toBeLessThanOrEqual(10);
    },
  );

  it('成功之後計數歸零：下次再失敗從頭算', async () => {
    const r = rig();
    const messages = conversation();
    // 失敗三次（第 1、2、5 步），第 10 步成功。
    for (let index = 0; index < 9; index += 1) await r.step({ messages });
    r.replyWith(text);
    expect((await r.step({ messages })).handled[0]!.length).toBeLessThan(7);
    r.replyWith(toolCallOnly);
    messages.push(new HumanMessage(BIG), new AIMessage('六'), new HumanMessage('再問'));
    r.reports.length = 0;
    expect((await r.step({ messages })).calls).toBe(CALLS_PER_ATTEMPT);
    expect((await r.step({ messages })).calls).toBe(CALLS_PER_ATTEMPT);
    expect(r.reports[0]).toContain('連續失敗 1 次');
  });

  it('只失敗一次：下一步就再試', async () => {
    const r = rig();
    await r.step();
    r.replyWith(text);
    const next = await r.step();
    expect(next.calls).toBe(CALLS_PER_ATTEMPT);
    expect(next.handled[0]!.length).toBeLessThan(7);
  });
});

describe('退避中端點真的回超窗', () => {
  /** 失敗兩次之後，下一步在退避。 */
  async function backingOff() {
    const r = rig();
    await r.step();
    await r.step();
    r.reports.length = 0;
    return r;
  }

  it('緊急摘要照樣試；失敗時保留端點原本的錯誤', async () => {
    const r = await backingOff();
    const endpointError = new ContextOverflowError('端點說：超窗了');
    const out = await r.step({ handlerThrows: overflow(endpointError) });
    expect(out.calls).toBe(CALLS_PER_ATTEMPT);
    expect(out.error).toBe(endpointError);
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]).toContain('保留原本的請求錯誤');
    expect(r.reports[0]).toContain('連續失敗 3 次，接下來 4 步不試');
  });

  it('緊急摘要成功：壓縮生效，計數歸零', async () => {
    const r = await backingOff();
    r.replyWith(text);
    const messages = conversation();
    const out = await r.step({
      messages,
      handlerThrows: overflow(new ContextOverflowError('端點說：超窗了')),
    });
    expect(out.error).toBeUndefined();
    expect(out.handled.at(-1)!.length).toBeLessThan(7);
    r.replyWith(toolCallOnly);
    messages.push(new HumanMessage(BIG), new AIMessage('六'), new HumanMessage('再問'));
    expect((await r.step({ messages })).calls).toBe(CALLS_PER_ATTEMPT);
  });
});

describe('退避不外溢', () => {
  it.each([
    ['另一段對話', { thread: 'other' }],
    ['同一段對話裡的子代理', { parent: 'tools:abc' }],
  ])('%s照常嘗試', async (_name, other) => {
    const r = rig();
    await r.step();
    await r.step();
    expect((await r.step()).calls).toBe(0);
    expect((await r.step(other)).calls).toBe(CALLS_PER_ATTEMPT);
  });
});

describe('使用者按停止打斷摘要：不算一次失敗', () => {
  it('摘要呼叫拋 AbortError：之後第一次真的失敗仍是第 1 次', async () => {
    const r = rig();
    const abort = Object.assign(new Error('中止'), { name: 'AbortError' });
    r.replyWith(() => {
      throw abort;
    });
    expect((await r.step()).error).toBe(abort);
    r.replyWith(toolCallOnly);
    await r.step();
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]).toContain('連續失敗 1 次');
  });

  it('中止訊號已經 abort、拋的是別種錯：同樣不算', async () => {
    const r = rig();
    const controller = new AbortController();
    r.replyWith(() => {
      controller.abort();
      throw new Error('連線被切');
    });
    await r.step({ signal: controller.signal });
    r.reports.length = 0;
    r.replyWith(toolCallOnly);
    await r.step();
    expect(r.reports[0]).toContain('連續失敗 1 次');
    expect((await r.step()).calls).toBe(CALLS_PER_ATTEMPT);
  });
});

describe('摘要一直成功：不受影響', () => {
  it('每個超過門檻的步照常摘要，沒有警告', async () => {
    const r = rig();
    r.replyWith(text);
    const messages = conversation();
    for (let index = 0; index < 5; index += 1) {
      const out = await r.step({ messages });
      expect(out.calls).toBe(CALLS_PER_ATTEMPT);
      messages.push(new HumanMessage(BIG), new AIMessage('六'), new HumanMessage('再問'));
    }
    expect(r.reports).toEqual([]);
  });
});

describe('同一步裡第二次嘗試：照原請求送出後端點回超窗', () => {
  /** 第一次摘要（門檻觸發）被拒收；照原請求送出撞超窗，緊急摘要拋 `second`。 */
  async function twoAttempts(second: () => unknown) {
    const r = rig();
    r.replyWith(() => (r.model.invokes <= CALLS_PER_ATTEMPT ? toolCallOnly() : second()));
    const endpointError = new ContextOverflowError('端點說：超窗了');
    const out = await r.step({ handlerThrows: overflow(endpointError) });
    expect(out.error).toBe(endpointError);
    expect(r.reports).toHaveLength(2);
    return r;
  }

  it('也失敗：算第 2 次', async () => {
    const r = await twoAttempts(toolCallOnly);
    expect(r.reports[1]).toContain('連續失敗 2 次，接下來 2 步不試');
  });

  it('被使用者按停止打斷：不算', async () => {
    const r = await twoAttempts(() => {
      throw Object.assign(new Error('中止'), { name: 'AbortError' });
    });
    expect(r.reports[1]).not.toContain('連續失敗');
    r.replyWith(toolCallOnly);
    expect((await r.step()).calls).toBe(CALLS_PER_ATTEMPT);
  });
});

describe('認不出身分的呼叫', () => {
  it('不退避：分不出是哪一段對話', async () => {
    const reports: string[] = [];
    const model = countingModel(toolCallOnly);
    const middleware = createSummarizer(
      { write: async (path: string) => ({ path }) } as never,
      { ...DEFAULT_SUMMARIZATION, retainTokens: 1, ...TOKEN_TRIGGER },
      new TokenAnchorBook(),
      undefined,
      false,
      undefined,
      undefined,
      (message) => reports.push(message),
    );
    for (let index = 0; index < 4; index += 1) {
      await callSummarizer(middleware, { messages: conversation(), state: {}, model }, []);
    }
    expect(model.invokes).toBe(4 * CALLS_PER_ATTEMPT);
    expect(reports.join()).not.toContain('連續失敗');
  });
});
