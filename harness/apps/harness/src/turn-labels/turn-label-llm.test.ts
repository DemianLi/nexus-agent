/**
 * 每輪標籤（#3950）：什麼時候貼、送出去的是什麼、失敗與逾時留成未標記、全機名額、主題清單改版、補標冪等。
 * 一律用假模型，零外部連線。
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { SessionLog, toLoggedMessage } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { turnLabelLlmConfigSchema } from '../settings/turn-label-llm.js';
import type { TurnLabelLlmConfig } from '../settings/turn-label-llm.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { acquireLabelSlot, TURN_LABEL_SLOTS_DIR } from './label-slots.js';
import { createTurnTopicStore, DEFAULT_TURN_TOPICS } from './topic-list.js';
import { effectiveTurnLabels } from './turn-label-events.js';
import {
  attachTurnLabels,
  frameTurn,
  labelableTurns,
  labelFromOutput,
  labelSystemPrompt,
} from './turn-label-llm.js';
import type { LabelModel } from './turn-label-llm.js';

const temps = useTempDirs();
const ROUTE = { provider: 'http://label.test/v1', model: 'nexus-test/label-model' };

interface FakeCall {
  readonly messages: readonly BaseMessage[];
  readonly signal: AbortSignal | undefined;
}

function fakeModel(reply: (call: FakeCall) => Promise<AIMessage>): {
  model: LabelModel;
  calls: FakeCall[];
  peak: () => number;
} {
  const calls: FakeCall[] = [];
  let active = 0;
  let peak = 0;
  const model = {
    invoke: async (messages: BaseMessage[], options?: { signal?: AbortSignal }) => {
      const call = { messages, signal: options?.signal };
      calls.push(call);
      active += 1;
      peak = Math.max(peak, active);
      try {
        return await reply(call);
      } finally {
        active -= 1;
      }
    },
  } as unknown as LabelModel;
  return { model, calls, peak: () => peak };
}

function stop(content: string): Promise<AIMessage> {
  return Promise.resolve(new AIMessage({ content, response_metadata: { finish_reason: 'stop' } }));
}

function hang(call: FakeCall): Promise<AIMessage> {
  return new Promise((_resolve, reject) => {
    call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true });
  });
}

async function until(predicate: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function ofType<T extends SessionEvent['type']>(
  events: readonly SessionEvent[],
  type: T,
): SessionEvent<T>[] {
  return events.filter((event): event is SessionEvent<T> => event.type === type);
}

function setup(
  reply: (call: FakeCall) => Promise<AIMessage>,
  config: Partial<TurnLabelLlmConfig> = {},
  home = temps.tempDir('nx-label-'),
) {
  const fake = fakeModel(reply);
  const options = {
    model: fake.model,
    route: ROUTE,
    config: { ...turnLabelLlmConfigSchema.parse({}), ...config },
    maxTokens: 64,
    home,
  };
  const open = (log = new SessionLog('t')) => {
    const warnings: string[] = [];
    const attachment = attachTurnLabels(options, log, (message) => void warnings.push(message));
    return { log, warnings, attachment };
  };
  return { ...fake, options, open, home };
}

/** 一整題：人話、助手回覆、收尾。 */
function ask(log: SessionLog, question: string, answer: string): SessionEvent {
  const start = log.append('turn/start', { kind: 'message', text: question });
  log.append('assistant/message', { message: toLoggedMessage(new AIMessage(answer)) });
  log.append('turn/end', {});
  return start;
}

describe('線上貼標', () => {
  it('一題收尾後記請求再記標籤；送出去的就是記下來的那一份', async () => {
    const t = setup(() => stop('{"topic":"procedure","status":"answered"}'));
    const { log } = t.open();
    const start = ask(log, '怎麼申請停車證？', '到總務處填表。');
    await until(() => ofType(log.events, 'turn/label').length === 1);

    const framed = frameTurn(DEFAULT_TURN_TOPICS, '怎麼申請停車證？', '到總務處填表。', 8192)!;
    expect(framed.answerTruncated).toBe(false);
    expect(ofType(log.events, 'turn/label-request').map((event) => event.data)).toEqual([
      {
        labeler: 'turn-label-llm',
        turnSeq: start.seq,
        route: ROUTE,
        system: labelSystemPrompt(),
        messages: [{ role: 'user', content: framed.content }],
        maxTokens: 64,
        topicsVersion: 1,
      },
    ]);
    expect(t.calls[0]!.messages.map((message) => [message.getType(), message.text])).toEqual([
      ['system', labelSystemPrompt()],
      ['human', framed.content],
    ]);
    expect(ofType(log.events, 'turn/label').map((event) => event.data)).toEqual([
      { turnSeq: start.seq, topic: 'procedure', status: 'answered', topicsVersion: 1 },
    ]);
    // 兩顆都標 ignorable、寫在那一題的 `turn/end` 之後。
    const end = ofType(log.events, 'turn/end')[0]!;
    for (const event of [
      ...ofType(log.events, 'turn/label-request'),
      ...ofType(log.events, 'turn/label'),
    ]) {
      expect(event.seq).toBeGreaterThan(end.seq);
      expect(event.ignorable).toBe(true);
    }
  });

  it('模型沒有正常收尾、回的不是 JSON、status 不認得、逾時：都不寫標籤、講一聲', async () => {
    const replies: Array<(call: FakeCall) => Promise<AIMessage>> = [
      () =>
        Promise.resolve(
          new AIMessage({
            content: '{"topic":"data","status":"answered"}',
            response_metadata: { finish_reason: 'length' },
          }),
        ),
      () => stop('看起來是資料題'),
      () => stop('{"topic":"data","status":"maybe"}'),
      hang,
    ];
    for (const reply of replies) {
      const t = setup(reply, { timeoutMs: 100 });
      const { log, warnings, attachment } = t.open();
      ask(log, '問題', '回答');
      await until(() => warnings.length === 1);
      await attachment.detach();
      expect(ofType(log.events, 'turn/label-request')).toHaveLength(1);
      expect(ofType(log.events, 'turn/label')).toEqual([]);
      expect(warnings[0]).toContain('留成未標記');
    }
  });

  it('清單外的主題記成 other', () => {
    expect(
      labelFromOutput('```json\n{"topic":"weather","status":"partial"}\n```', DEFAULT_TURN_TOPICS),
    ).toEqual({
      topic: 'other',
      status: 'partial',
    });
  });

  it('全機名額 1：三條 thread 各問一題，同一時刻只有一個請求在飛，三題都貼上', async () => {
    const releases: Array<() => void> = [];
    const t = setup(
      () =>
        new Promise((resolve) => {
          releases.push(() =>
            resolve(
              new AIMessage({
                content: '{"topic":"general","status":"answered"}',
                response_metadata: { finish_reason: 'stop' },
              }),
            ),
          );
        }),
      { maxConcurrent: 1 },
    );
    const threads = [
      t.open(new SessionLog('a')),
      t.open(new SessionLog('b')),
      t.open(new SessionLog('c')),
    ];
    for (const thread of threads) ask(thread.log, '問題', '回答');
    for (let round = 1; round <= 3; round += 1) {
      await until(() => releases.length === round);
      await settle();
      expect(t.calls).toHaveLength(round);
      releases[round - 1]!();
    }
    await until(() =>
      threads.every((thread) => ofType(thread.log.events, 'turn/label').length === 1),
    );
    expect(t.peak()).toBe(1);
  });

  it('排不到名額超過 timeoutMs 就跳過，不送也不記請求', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    const t = setup(
      () => stop('{"topic":"general","status":"answered"}'),
      { timeoutMs: 300 },
      home,
    );
    const { log, warnings } = t.open();
    ask(log, '問題', '回答');
    await until(() => warnings.length === 1);
    expect(warnings[0]).toContain('排不到名額');
    expect(t.calls).toEqual([]);
    expect(ofType(log.events, 'turn/label-request')).toEqual([]);
    await held.release();
  });

  it('主題清單改版：下一次分類用新清單、記新版本號，舊的標籤不重貼', async () => {
    const t = setup((call) =>
      stop(
        call.messages[1]!.text.includes('"budget"')
          ? '{"topic":"budget","status":"answered"}'
          : '{"topic":"general","status":"answered"}',
      ),
    );
    const { log } = t.open();
    ask(log, '第一題', '答');
    await until(() => ofType(log.events, 'turn/label').length === 1);
    const store = createTurnTopicStore(t.home);
    expect(await store.write(1, [{ id: 'budget', label: '預算' }])).toMatchObject({ ok: true });
    ask(log, '第二題', '答');
    await until(() => ofType(log.events, 'turn/label').length === 2);
    expect(
      ofType(log.events, 'turn/label').map((event) => [event.data.topic, event.data.topicsVersion]),
    ).toEqual([
      ['general', 1],
      ['budget', 2],
    ]);
  });

  it('停在核准點的一輪不貼；續跑收尾後才貼，回答含兩段', async () => {
    const t = setup(() => stop('{"topic":"it-support","status":"answered"}'));
    const { log } = t.open();
    const start = log.append('turn/start', { kind: 'message', text: '幫我重設密碼' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('需要核准。')) });
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', { reason: { kind: 'interrupted' } });
    await settle();
    expect(t.calls).toEqual([]);
    log.append('turn/start', { kind: 'resume' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('已重設。')) });
    log.append('turn/end', {});
    await until(() => ofType(log.events, 'turn/label').length === 1);
    expect(t.calls[0]!.messages[1]!.text).toContain(JSON.stringify('需要核准。\n已重設。'));
    expect(ofType(log.events, 'turn/label')[0]!.data.turnSeq).toBe(start.seq);
  });

  it('goal 輪不貼；失敗的一題以空回答送', async () => {
    const t = setup(() => stop('{"topic":"general","status":"unanswered"}'));
    const { log } = t.open();
    log.append('turn/start', {
      kind: 'goal',
      text: '目標',
      goalId: 'g1' as never,
      revision: 1,
      round: 1,
    });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('做目標')) });
    log.append('turn/end', {});
    await settle();
    expect(t.calls).toEqual([]);
    log.append('turn/start', { kind: 'message', text: '問題' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('寫了一半')) });
    log.append('turn/failed', { message: 'boom' });
    await until(() => ofType(log.events, 'turn/label').length === 1);
    expect(t.calls[0]!.messages[1]!.text).toContain('"answer":""');
  });
});

describe('截斷', () => {
  it('超過 maxInputBytes 截掉回答尾端、記 answerTruncated；不切斷代理對', () => {
    const answer = '😀'.repeat(500);
    const full = frameTurn(DEFAULT_TURN_TOPICS, '問', answer, 1_000_000)!;
    const max = Buffer.byteLength(full.content, 'utf8') - 101;
    const framed = frameTurn(DEFAULT_TURN_TOPICS, '問', answer, max)!;
    expect(framed.answerTruncated).toBe(true);
    expect(Buffer.byteLength(framed.content, 'utf8')).toBeLessThanOrEqual(max);
    expect(framed.content).not.toContain('\\ud83d');
    // 再多一個字元就超過：截到最長。
    const kept = (
      JSON.parse(framed.content.slice(framed.content.indexOf('{'))) as { answer: string }
    ).answer;
    expect(
      Buffer.byteLength(frameTurn(DEFAULT_TURN_TOPICS, '問', `${kept}😀`, 1_000_000)!.content),
    ).toBeGreaterThan(max);
  });

  it('記進請求的 answerTruncated；問題本身就超過的那一題不送', async () => {
    const t = setup(() => stop('{"topic":"general","status":"answered"}'), { maxInputBytes: 700 });
    const { log, warnings } = t.open();
    ask(log, '短', '長'.repeat(1000));
    await until(() => ofType(log.events, 'turn/label').length === 1);
    expect(ofType(log.events, 'turn/label-request')[0]!.data.answerTruncated).toBe(true);
    ask(log, '長'.repeat(1000), '短');
    await until(() => warnings.length === 1);
    expect(warnings[0]).toContain('超過 maxInputBytes');
    expect(t.calls).toHaveLength(1);
  });
});

describe('補標', () => {
  it('只補範圍內沒標的；重跑一次不再送（冪等）；有人工更正的不送', async () => {
    const t = setup(() => stop('{"topic":"general","status":"answered"}'));
    const log = new SessionLog('t');
    ask(log, '一', '答');
    const corrected = ask(log, '二', '答');
    log.append(
      'turn/label-correction',
      { turnSeq: corrected.seq, topic: 'data', status: 'partial', topicsVersion: 1, by: 'admin' },
      { ignorable: true },
    );
    const third = ask(log, '三', '答');
    // 接上之前就已經在日誌裡：線上那一條不貼，只有補標貼。
    const { attachment } = t.open(log);
    const first = await attachment.backfill(0, Date.now() + 1000);
    expect(first).toEqual({ labeled: 2, skipped: 0, failed: 0 });
    expect(await attachment.backfill(0, Date.now() + 1000)).toEqual({
      labeled: 0,
      skipped: 0,
      failed: 0,
    });
    expect(t.calls).toHaveLength(2);
    expect(effectiveTurnLabels(log.events).get(corrected.seq)).toMatchObject({
      topic: 'data',
      source: 'correction',
    });
    // 範圍外的不補。
    expect(await attachment.backfill(0, 1)).toEqual({ labeled: 0, skipped: 0, failed: 0 });
    expect(effectiveTurnLabels(log.events).get(third.seq)?.source).toBe('model');
    await attachment.detach();
  });

  it('停在核准點時重啟過的那一題，續跑收尾時照常收尾、回答含兩段', () => {
    const log = new SessionLog('t');
    const paused = log.append('turn/start', { kind: 'message', text: '要核准的' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('先')) });
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', { reason: { kind: 'interrupted' } });
    log.append('session/end-seed', {});
    log.append('turn/start', { kind: 'resume' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('後')) });
    const end = log.append('turn/end', {});
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({
        turnSeq: paused.seq,
        how: 'closed',
        closedAt: end.seq,
        answer: '先\n後',
      }),
    ]);
  });

  it('被下一題拋下的停頓題只給補標', () => {
    const log = new SessionLog('t');
    const paused = log.append('turn/start', { kind: 'message', text: '要核准的' });
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', { reason: { kind: 'interrupted' } });
    const next = log.append('turn/start', { kind: 'message', text: '下一題' });
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({ turnSeq: paused.seq, how: 'abandoned', closedAt: next.seq }),
    ]);
  });
});

describe('全機名額', () => {
  it('持有者行程已經不在的鎖檔算空出來', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    // 一個不存在的 pid。
    await writeFile(join(home, TURN_LABEL_SLOTS_DIR, '0'), '2147483646 dead');
    const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await slot.release();
  });

  it('滿了就等到時限拋出', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await expect(acquireLabelSlot(home, 1, AbortSignal.timeout(300))).rejects.toThrow();
    await held.release();
    const again = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await again.release();
  });
});

describe('主題清單', () => {
  it('版本對不上不寫、回現在那一份', async () => {
    const store = createTurnTopicStore(temps.tempDir('nx-label-'));
    expect(await store.read()).toEqual(DEFAULT_TURN_TOPICS);
    const first = await store.write(1, [{ id: 'a', label: '甲' }]);
    expect(first).toEqual({ ok: true, list: { version: 2, topics: [{ id: 'a', label: '甲' }] } });
    expect(await store.write(1, [{ id: 'b', label: '乙' }])).toEqual({
      ok: false,
      current: { version: 2, topics: [{ id: 'a', label: '甲' }] },
    });
  });
});
