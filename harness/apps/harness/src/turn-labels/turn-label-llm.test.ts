/**
 * 每輪標籤（#3950）：什麼時候貼、送出去的是什麼、失敗與逾時留成未標記、全機名額、主題清單改版、補標冪等。
 * 一律用假模型，零外部連線。
 */

import { chmod, mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { noteStreamFailure, SessionLog, toLoggedMessage } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { describe, expect, it, vi } from 'vitest';

import { conversationWriteRoots } from '../process-launcher.js';
import {
  TURN_LABEL_MAX_OUTPUT_TOKENS,
  turnLabelLlmConfigSchema,
} from '../settings/turn-label-llm.js';
import type { TurnLabelLlmConfig } from '../settings/turn-label-llm.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { acquireLabelSlot, labelSlotsDir, SLOT_LEASE_MS, whenLiveWaits } from './label-slots.js';
import {
  createTurnTopicStore,
  DEFAULT_TURN_TOPICS,
  readTurnTopics,
  TURN_TOPICS_FILE,
} from './topic-list.js';
import { effectiveTurnLabels, labelTopics, needsLabel } from './turn-label-events.js';
import {
  attachTurnLabels,
  frameTurn,
  labelableTurns,
  labelFromOutput,
  labelSystemPrompt,
  labelTurn,
  turnLabelRegistry,
} from './turn-label-llm.js';
import { applyCorrection } from './turn-label-writer.js';
import type { AttachTurnLabels, LabelModel, TurnLabelAttachment } from './turn-label-llm.js';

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

/** 照現在的清單挑出該貼的題目，交給補貼，回各數。 */
async function backfillAll(
  t: { readonly home: string },
  { log, attachment }: { readonly log: SessionLog; readonly attachment: TurnLabelAttachment },
  signal = new AbortController().signal,
): Promise<{ labeled: number; skipped: number; failed: number }> {
  const topics = await readTurnTopics(t.home).catch(() => undefined);
  const turnSeqs = labelableTurns(log.events)
    .map((turn) => turn.turnSeq)
    .filter((seq) => needsLabel(log.events, seq, topics?.addedVersion));
  const counts = { labeled: 0, skipped: 0, failed: 0 };
  await attachment.backfill(
    { turnSeqs, ...(topics?.addedVersion !== undefined && { addedVersion: topics.addedVersion }) },
    (_, outcome) => {
      counts[outcome] += 1;
    },
    signal,
  );
  return counts;
}

describe('線上貼標', () => {
  it('一題收尾後記請求再記標籤；送出去的就是記下來的那一份', async () => {
    const t = setup(() => stop('{"topics":["procedure"],"status":"answered"}'));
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
            content: '{"topics":["data"],"status":"answered"}',
            response_metadata: { finish_reason: 'length' },
          }),
        ),
      () => stop('看起來是資料題'),
      () => stop('{"topics":["data"],"status":"maybe"}'),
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
      labelFromOutput(
        '```json\n{"topics":["weather"],"status":"partial"}\n```',
        DEFAULT_TURN_TOPICS,
      ),
    ).toEqual({
      topics: ['other'],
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
                content: '{"topics":["general"],"status":"answered"}',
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

  it('對話行程只准寫自己的寫根（per-thread 的 Landlock）：home 那一層唯讀照樣排得到名額、貼上', async () => {
    const home = temps.tempDir('nx-label-');
    // 只有寫根可寫：home 那一層唯讀，模擬 `conversationWriteRoots` 交給 Landlock 的那一組。
    conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [],
      sessionLog: join(home, 'sessions'),
    });
    await chmod(home, 0o555);
    try {
      const t = setup(() => stop('{"topics":["general"],"status":"answered"}'), {}, home);
      const { log, warnings, attachment } = t.open();
      ask(log, '問題', '回答');
      await until(() => ofType(log.events, 'turn/label').length === 1 || warnings.length > 0);
      await attachment.detach();
      expect(warnings).toEqual([]);
      expect(ofType(log.events, 'turn/label')).toHaveLength(1);
    } finally {
      await chmod(home, 0o700);
    }
  });

  it('排不到名額超過 timeoutMs 就跳過，不送也不記請求', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    const t = setup(
      () => stop('{"topics":["general"],"status":"answered"}'),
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

  it('主題清單改版：下一次分類用新清單、記新版本號，舊的標籤不重貼（不是 other）', async () => {
    const t = setup((call) =>
      stop(
        call.messages[1]!.text.includes('"budget"')
          ? '{"topics":["budget"],"status":"answered"}'
          : '{"topics":["general"],"status":"answered"}',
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

  it('停在核准點的一輪不貼；續跑收尾後才貼，回答只取最後一則', async () => {
    const t = setup(() => stop('{"topics":["it-support"],"status":"answered"}'));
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
    expect(t.calls[0]!.messages[1]!.text).toContain('"answer":"已重設。"');
    expect(ofType(log.events, 'turn/label')[0]!.data.turnSeq).toBe(start.seq);
  });

  it('goal 輪不貼；失敗的一題以空回答送', async () => {
    const t = setup(() => stop('{"topics":["general"],"status":"unanswered"}'));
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

const framedBytes = (content: string): number => {
  const { question, answer } = JSON.parse(content.slice(content.indexOf('{'))) as {
    question: string;
    answer: string;
  };
  return Buffer.byteLength(JSON.stringify({ question, answer }), 'utf8');
};

describe('截斷', () => {
  it('超過 maxInputBytes 截掉回答尾端、記 answerTruncated；不切斷代理對', () => {
    const answer = '😀'.repeat(500);
    const full = frameTurn(DEFAULT_TURN_TOPICS, '問', answer, 1_000_000)!;
    const max = framedBytes(full.content) - 101;
    const framed = frameTurn(DEFAULT_TURN_TOPICS, '問', answer, max)!;
    expect(framed.answerTruncated).toBe(true);
    expect(framedBytes(framed.content)).toBeLessThanOrEqual(max);
    expect(framed.content).not.toContain('\\ud83d');
    // 再多一個字元就超過：截到最長。
    const kept = (
      JSON.parse(framed.content.slice(framed.content.indexOf('{'))) as { answer: string }
    ).answer;
    expect(
      framedBytes(frameTurn(DEFAULT_TURN_TOPICS, '問', `${kept}😀`, 1_000_000)!.content),
    ).toBeGreaterThan(max);
  });

  const sent = (question: string, answer: string, max = 8192) => {
    const framed = frameTurn(DEFAULT_TURN_TOPICS, question, answer, max)!;
    const body = JSON.parse(framed.content.slice(framed.content.indexOf('{'))) as {
      question: string;
      answer: string;
    };
    return { ...framed, ...body, bytes: framedBytes(framed.content) };
  };

  it('長問題配長回答：回答留得到四分之一，兩個都截結尾', () => {
    const framed = sent('問'.repeat(3000), '答'.repeat(1500));
    // 2,048 位元組放得下 682 個三位元組的字。
    expect(framed.answer).toBe('答'.repeat(682));
    expect(framed.question).toBe('問'.repeat(framed.question.length));
    expect(framed.answerTruncated).toBe(true);
    expect(framed.questionTruncated).toBe(true);
    expect(framed.bytes).toBeLessThanOrEqual(8192);
    expect(framed.bytes).toBeGreaterThan(8192 - 3);
  });

  it('回答用不到保留的那一份：回答全送，多的還給問題', () => {
    const framed = sent('問'.repeat(3000), '答'.repeat(10));
    expect(framed.answer).toBe('答'.repeat(10));
    expect(framed.answerTruncated).toBe(false);
    expect(framed.questionTruncated).toBe(true);
    expect(framed.bytes).toBeLessThanOrEqual(8192);
    expect(framed.bytes).toBeGreaterThan(8192 - 3);
  });

  it('問題短：剩下的都給回答，超過保留的那一份', () => {
    const framed = sent('問', '答'.repeat(5000));
    expect(framed.question).toBe('問');
    expect(framed.questionTruncated).toBe(false);
    expect(framed.answer.length).toBeGreaterThan(2700);
    expect(framed.bytes).toBeGreaterThan(8192 - 3);
  });

  it('放得下就兩個原樣送，回答超過四分之一也一樣', () => {
    const framed = sent('問'.repeat(100), '答'.repeat(2000));
    expect(framed.question).toBe('問'.repeat(100));
    expect(framed.answer).toBe('答'.repeat(2000));
    expect(framed.answerTruncated).toBe(false);
    expect(framed.questionTruncated).toBe(false);
  });

  it('問答都長時在每個上限上都不超過、不留半個代理對，回答留得到保留的那一份', () => {
    const question = 'q😀問'.repeat(20);
    const answer = '答😀a'.repeat(20);
    const full = sent(question, answer, 1_000_000).bytes;
    for (let max = 60; max <= full; max += 1) {
      const framed = sent(question, answer, max);
      expect(framed.bytes, String(max)).toBeLessThanOrEqual(max);
      expect(framed.content).not.toMatch(/\\ud[89ab]/u);
      expect(question.startsWith(framed.question), String(max)).toBe(true);
      expect(answer.startsWith(framed.answer), String(max)).toBe(true);
      // 保留的那一份放不下下一個字，最多差 4 個位元組。
      const reserved = Math.min(Math.floor(max / 4), Buffer.byteLength(answer));
      expect(Buffer.byteLength(framed.answer), String(max)).toBeGreaterThan(reserved - 4);
    }
  });

  it('兩個都超過時兩個截掉都記進請求，只截回答時不記問題', async () => {
    const t = setup(() => stop('{"topics":["general"],"status":"answered"}'), {
      maxInputBytes: 700,
    });
    const { log } = t.open();
    ask(log, '短', '長'.repeat(1000));
    await until(() => ofType(log.events, 'turn/label').length === 1);
    expect(ofType(log.events, 'turn/label-request')[0]!.data.answerTruncated).toBe(true);
    expect(ofType(log.events, 'turn/label-request')[0]!.data).not.toHaveProperty(
      'questionTruncated',
    );
    ask(log, '長'.repeat(1000), '長'.repeat(1000));
    await until(() => ofType(log.events, 'turn/label').length === 2);
    expect(ofType(log.events, 'turn/label-request')[1]!.data).toMatchObject({
      answerTruncated: true,
      questionTruncated: true,
    });
  });

  it('上限小到保留的回答會擠掉整個問題：保留讓給問題的第一個字', () => {
    const max = framedBytes(frameTurn(DEFAULT_TURN_TOPICS, '問', '', 1_000_000)!.content);
    expect(sent('問', '答'.repeat(100), max)).toMatchObject({ question: '問', answer: '' });
  });

  it('上限小到問題一個字都留不下：不送', () => {
    expect(frameTurn(DEFAULT_TURN_TOPICS, '長', '', 10)).toBeUndefined();
    expect(frameTurn(DEFAULT_TURN_TOPICS, '長', '', 27)).toBeUndefined();
    expect(frameTurn(DEFAULT_TURN_TOPICS, '', '', 10)).toBeUndefined();
    expect(frameTurn(DEFAULT_TURN_TOPICS, '', '答', 27)).toMatchObject({ answerTruncated: true });
  });

  it('清單不佔 maxInputBytes：100 個主題加一萬字的問題貼得上', () => {
    const topics = {
      version: 1,
      topics: Array.from({ length: 100 }, (_, i) => ({ id: `t${String(i)}`, label: '主題名稱' })),
    };
    const framed = frameTurn(topics, '問'.repeat(10_000), '答', 8192)!;
    expect(framed.questionTruncated).toBe(true);
    expect(framedBytes(framed.content)).toBeLessThanOrEqual(8192);
    expect(framed.content).toContain('"t99"');
  });
});

describe('補標', () => {
  it('只補範圍內沒標的；重跑一次不再送（冪等）；有人工更正的不送', async () => {
    const t = setup(() => stop('{"topics":["general"],"status":"answered"}'));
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
    const first = await backfillAll(t, { log, attachment });
    expect(first).toEqual({ labeled: 2, skipped: 0, failed: 0 });
    expect(await backfillAll(t, { log, attachment })).toEqual({
      labeled: 0,
      skipped: 0,
      failed: 0,
    });
    expect(t.calls).toHaveLength(2);
    expect(effectiveTurnLabels(log.events).get(corrected.seq)).toMatchObject({
      topic: 'data',
      source: 'correction',
    });
    expect(effectiveTurnLabels(log.events).get(third.seq)?.source).toBe('model');
    await attachment.detach();
  });

  it('補標中止（停交件匣）：手上那一題中止、之後不送；放回再跑一次，標籤和一次跑完相同、沒有重複也沒有少', async () => {
    const labelsOf = (log: SessionLog) =>
      ofType(log.events, 'turn/label')
        .map((event) => event.data.turnSeq)
        .sort((a, b) => a - b);
    const fill = (log: SessionLog) => ['一', '二', '三'].map((q) => ask(log, q, '答').seq);

    const once = setup(() => stop('{"topics":["general"],"status":"answered"}'));
    const whole = new SessionLog('t');
    fill(whole);
    const reference = once.open(whole).attachment;
    expect(await backfillAll(once, { log: whole, attachment: reference })).toEqual({
      labeled: 3,
      skipped: 0,
      failed: 0,
    });
    await reference.detach();

    let holdSecond = true;
    const t = setup((call) =>
      holdSecond && t.calls.length === 2
        ? hang(call)
        : stop('{"topics":["general"],"status":"answered"}'),
    );
    const log = new SessionLog('t');
    const seqs = fill(log);
    const { attachment } = t.open(log);
    const stopping = new AbortController();
    const cut = backfillAll(t, { log, attachment }, stopping.signal);
    await until(() => t.calls.length === 2);
    stopping.abort();
    const counts = await cut;
    // 中止的那一題沒有結果，下一次再做。
    expect(counts).toEqual({ labeled: 1, skipped: 0, failed: 0 });
    await settle();
    // 第三題沒送；已經貼上的那一題留著。
    expect(t.calls).toHaveLength(2);
    expect(labelsOf(log)).toEqual([seqs[0]]);

    holdSecond = false;
    expect(await backfillAll(t, { log, attachment })).toEqual({
      labeled: 2,
      skipped: 0,
      failed: 0,
    });
    // 兩份日誌寫法相同、題號相同：放回重跑的結果就是一次跑完的結果。
    expect(labelsOf(log)).toEqual(labelsOf(whole));
    expect(labelsOf(log)).toEqual(seqs);
    expect([...effectiveTurnLabels(log.events).keys()].sort((a, b) => a - b)).toEqual(seqs);
    await attachment.detach();
  });

  it('收尾一次停下還掛著的；已經拆掉的不再碰', async () => {
    const registry = turnLabelRegistry();
    const halted: string[] = [];
    let busy = false;
    const fake =
      (name: string): AttachTurnLabels =>
      () => ({
        detach: Object.assign(() => Promise.resolve(), { busy: () => busy }),
        halt: () => void halted.push(name),
        backfill: () => Promise.resolve(),
      });
    const kept = registry.wrap(fake('kept'))(new SessionLog('a'), () => undefined);
    const gone = registry.wrap(fake('gone'))(new SessionLog('b'), () => undefined);
    await gone.detach();
    registry.haltAll();
    expect(halted).toEqual(['kept']);
    expect(kept.detach.busy()).toBe(false);
    busy = true;
    expect(kept.detach.busy()).toBe(true);
  });

  it('halt：手上那一題的分類中止、不講話，之後收尾的題目不再送；detach 照樣收得完', async () => {
    const t = setup(hang);
    const { log, warnings, attachment } = t.open();
    ask(log, '一', '答');
    await until(() => t.calls.length === 1);
    attachment.halt();
    await until(() => !attachment.detach.busy());
    expect(attachment.detach.busy()).toBe(false);
    ask(log, '二', '答');
    await settle();
    expect(t.calls).toHaveLength(1);
    expect(warnings).toEqual([]);
    expect(ofType(log.events, 'turn/label')).toEqual([]);
    await attachment.detach();
  });

  it('拆掉之後再補標：一題都不碰，各數都是 0', async () => {
    const t = setup(() => stop('{"topics":["general"],"status":"answered"}'));
    const log = new SessionLog('t');
    ask(log, '一', '答');
    const { attachment } = t.open(log);
    await attachment.detach();
    expect(await backfillAll(t, { log, attachment })).toEqual({
      labeled: 0,
      skipped: 0,
      failed: 0,
    });
    expect(t.calls).toEqual([]);
  });

  it('停在核准點時重啟過的那一題，續跑收尾時照常收尾、回答只取最後一則', () => {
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
        answer: '後',
      }),
    ]);
  });

  it('被下一題拋下的停頓題只給補標，回答欄是空的', () => {
    const log = new SessionLog('t');
    const paused = log.append('turn/start', { kind: 'message', text: '要核准的' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('先寫的一段')) });
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', { reason: { kind: 'interrupted' } });
    const next = log.append('turn/start', { kind: 'message', text: '下一題' });
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({
        turnSeq: paused.seq,
        how: 'abandoned',
        closedAt: next.seq,
        answer: '',
      }),
    ]);
  });

  it('跑到一半時重啟的那一題只給補標，回答欄是空的', () => {
    const log = new SessionLog('t');
    const open = log.append('turn/start', { kind: 'message', text: '問' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('答一半')) });
    const seed = log.append('session/end-seed', {});
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({
        turnSeq: open.seq,
        how: 'abandoned',
        closedAt: seed.seq,
        answer: '',
      }),
    ]);
  });
});

describe('全機名額', () => {
  it('持有者行程已經不在的鎖檔算空出來', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    // 一個不存在的 pid。
    await writeFile(join(labelSlotsDir(home), '0'), '2147483646 dead');
    const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await slot.release();
  });

  it('名額目錄在對話行程的寫根底下', () => {
    const home = temps.tempDir('nx-label-');
    const roots = conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [],
      sessionLog: join(home, 'sessions'),
    });
    expect(roots.some((root) => labelSlotsDir(home).startsWith(root + sep))).toBe(true);
  });

  it('持有者的 pid 還活著（被自己、pid 1 接走）但鎖檔超過租約沒更新：算空出來', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    const path = join(labelSlotsDir(home), '0');
    const old = new Date(Date.now() - SLOT_LEASE_MS * 2);
    for (const pid of [process.pid, 1]) {
      await writeFile(path, `${String(pid)} leftover`);
      await utimes(path, old, old);
      const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
      await slot.release();
    }
  });

  it('持有者活著、鎖檔還在租約內：不收', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    await writeFile(join(labelSlotsDir(home), '0'), `${String(process.pid)} fresh`);
    await expect(acquireLabelSlot(home, 1, AbortSignal.timeout(300))).rejects.toThrow();
  });

  it('拿著名額時照租約更新鎖檔：持有期間另一個一直在排，等過好幾個租約也收不走', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000), 300);
    await expect(acquireLabelSlot(home, 1, AbortSignal.timeout(1400), 300)).rejects.toThrow();
    await held.release();
    const again = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000), 300);
    await again.release();
  });

  it('還過的名額不再續租：之後同一格留下的殘檔（pid 活著）照租約收得回來', async () => {
    const home = temps.tempDir('nx-label-');
    const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000), 150);
    await slot.release();
    const path = join(labelSlotsDir(home), '0');
    await writeFile(path, `${String(process.pid)} leftover`);
    const old = new Date(Date.now() - 10_000);
    await utimes(path, old, old);
    // 等過好幾個續租間隔：還掉的那一把還在續租的話，殘檔的修改時間會被刷新。
    await new Promise((resolve) => setTimeout(resolve, 400));
    const again = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000), 150);
    await again.release();
  });

  it('鎖檔內容讀不出活的 pid（壞掉、0）算空出來', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    for (const content of ['garbage', '0 zero']) {
      await writeFile(join(labelSlotsDir(home), '0'), content);
      const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
      await slot.release();
    }
  });

  it('讀不到的那一格當作有人占著、不刪，改搶下一格', async () => {
    const home = temps.tempDir('nx-label-');
    // 名額檔的位置是個目錄：link 撞到、內容讀不出來（持有者剛還掉的那一刻也是讀不到）。
    await mkdir(join(labelSlotsDir(home), '0'), { recursive: true });
    const slot = await acquireLabelSlot(home, 2, AbortSignal.timeout(1000));
    expect((await readdir(labelSlotsDir(home))).sort()).toEqual(['0', '1']);
    await slot.release();
  });

  it('從死檔收回的名額真的占住：下一個排不到', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await held.release();
    await writeFile(join(labelSlotsDir(home), '0'), '2147483646 dead');
    const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    await expect(acquireLabelSlot(home, 1, AbortSignal.timeout(300))).rejects.toThrow();
    await slot.release();
  });

  it('還名額只刪自己那一格：檔已經換成別人的就不動', async () => {
    const home = temps.tempDir('nx-label-');
    const slot = await acquireLabelSlot(home, 1, AbortSignal.timeout(1000));
    const path = join(labelSlotsDir(home), '0');
    await writeFile(path, `${String(process.pid)} someone-else`);
    await slot.release();
    expect(await readFile(path, 'utf8')).toBe(`${String(process.pid)} someone-else`);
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
    expect(first).toEqual({
      ok: true,
      list: { version: 2, addedVersion: 2, topics: [{ id: 'a', label: '甲' }] },
    });
    expect(await store.write(1, [{ id: 'b', label: '乙' }])).toEqual({
      ok: false,
      current: { version: 2, addedVersion: 2, topics: [{ id: 'a', label: '甲' }] },
    });
  });
});

describe('輪的邊角', () => {
  function goalStart(log: SessionLog): void {
    log.append('turn/start', {
      kind: 'goal',
      text: '目標',
      goalId: 'g1' as never,
      revision: 1,
      round: 1,
    });
  }
  function say(log: SessionLog, text: string): void {
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage(text)) });
  }

  it('goal 輪不續跑停住的那一題，它的回覆也不算進回答', () => {
    const log = new SessionLog('t');
    const paused = log.append('turn/start', { kind: 'message', text: '要核准的' });
    say(log, '先');
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', { reason: { kind: 'interrupted' } });
    goalStart(log);
    say(log, '目標的回覆');
    log.append('turn/end', {});
    log.append('turn/start', { kind: 'resume' });
    say(log, '');
    const end = log.append('turn/end', {});
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({
        turnSeq: paused.seq,
        how: 'closed',
        closedAt: end.seq,
        answer: '先',
      }),
    ]);
  });

  it('沒收尾就接上 goal 輪的那一題：goal 輪的回覆、中斷、收尾都不算它的，重啟時拋下', () => {
    const log = new SessionLog('t');
    const open = log.append('turn/start', { kind: 'message', text: '問' });
    say(log, '答一半');
    goalStart(log);
    say(log, '目標的回覆');
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', {});
    const seed = log.append('session/end-seed', {});
    expect(labelableTurns(log.events)).toEqual([
      expect.objectContaining({
        turnSeq: open.seq,
        how: 'abandoned',
        closedAt: seed.seq,
        answer: '',
      }),
    ]);
  });

  it('沒有開著的題時續跑：不讀出題目，也不拋', () => {
    const log = new SessionLog('t');
    log.append('turn/start', { kind: 'resume' });
    say(log, '續跑的回覆');
    log.append('turn/end', {});
    expect(labelableTurns(log.events)).toEqual([]);
  });

  it('沒有文字的回覆不留空行；中止、被擋、被中斷收尾的一題回答是空的', () => {
    const log = new SessionLog('t');
    log.append('turn/start', { kind: 'message', text: '問' });
    say(log, '');
    say(log, '答');
    log.append('turn/end', {});
    for (const reason of [
      { kind: 'aborted', cause: { kind: 'user' } },
      { kind: 'blocked' },
      { kind: 'interrupted' },
    ]) {
      log.append('turn/start', { kind: 'message', text: reason.kind });
      say(log, '寫了一半');
      log.append('turn/end', { reason } as never);
    }
    expect(labelableTurns(log.events).map((turn) => turn.answer)).toEqual(['答', '', '', '']);
  });

  it('分段的回覆只取文字段，接起來', () => {
    const log = new SessionLog('t');
    log.append('turn/start', { kind: 'message', text: '問' });
    const message = new AIMessage({
      content: [
        { type: 'text', text: '甲' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
        { type: 'text', text: '乙' },
      ],
    });
    log.append('assistant/message', { message: toLoggedMessage(message) });
    log.append('turn/end', {});
    expect(labelableTurns(log.events).map((turn) => turn.answer)).toEqual(['甲乙']);
  });

  it('只取最後一則有文字的回覆：後面只有空白或推理的那幾則不蓋掉它', () => {
    const log = new SessionLog('t');
    log.append('turn/start', { kind: 'message', text: '問' });
    say(log, '先查');
    say(log, '查到了');
    say(log, ' \n\n ');
    const thinking = new AIMessage({ content: [{ type: 'reasoning', reasoning: '想一想' }] });
    log.append('assistant/message', { message: toLoggedMessage(thinking) });
    log.append('turn/end', {});
    expect(labelableTurns(log.events).map((turn) => turn.answer)).toEqual(['查到了']);
  });

  it('max-tokens、max-turns 收尾的取最後一則有文字的', () => {
    const log = new SessionLog('t');
    for (const kind of ['max-tokens', 'max-turns']) {
      log.append('turn/start', { kind: 'message', text: kind });
      say(log, '先查');
      say(log, '寫到上限');
      say(log, '');
      log.append('turn/end', { reason: { kind } } as never);
    }
    expect(labelableTurns(log.events).map((turn) => turn.answer)).toEqual(['寫到上限', '寫到上限']);
  });

  it('一題中間的工具呼叫與結果不算回答，也不打斷讀回答', () => {
    const log = new SessionLog('t');
    log.append('turn/start', { kind: 'message', text: '問' });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('先查')) });
    log.append('tool/call', { callId: 'c1', name: 'grep', arguments: '{}' });
    log.append('tool/result', { callId: 'c1', isError: false });
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('查到了')) });
    log.append('turn/end', {});
    expect(labelableTurns(log.events).map((turn) => turn.answer)).toEqual(['查到了']);
  });

  it('截斷在每個長度上都截到最長、不留半個代理對', () => {
    for (const answer of ['😀'.repeat(8), 'ab😀c😀😀d', 'abcdefgh', 'a😀b', 'aa😀😀']) {
      const full = framedBytes(frameTurn(DEFAULT_TURN_TOPICS, '問', answer, 1_000_000)!.content);
      const empty = framedBytes(frameTurn(DEFAULT_TURN_TOPICS, '問', '', 1_000_000)!.content);
      for (let max = empty; max < full; max += 1) {
        const framed = frameTurn(DEFAULT_TURN_TOPICS, '問', answer, max)!;
        const kept = (
          JSON.parse(framed.content.slice(framed.content.indexOf('{'))) as { answer: string }
        ).answer;
        expect(framedBytes(framed.content), `${answer} @${String(max)}`).toBeLessThanOrEqual(max);
        expect(answer.startsWith(kept), `${answer} @${String(max)}`).toBe(true);
        expect(framed.content).not.toMatch(/\\ud[89ab]/u);
        const next = [...answer.slice(kept.length)][0]!;
        const longer = frameTurn(DEFAULT_TURN_TOPICS, '問', kept + next, 1_000_000)!.content;
        expect(framedBytes(longer), `${answer} @${String(max)}`).toBeGreaterThan(max);
      }
    }
  });

  it('模型輸出：沒有成對的大括號、status 不認得都拋', () => {
    for (const text of ['沒有 JSON', '}', '} {']) {
      expect(() => labelFromOutput(text, DEFAULT_TURN_TOPICS), text).toThrow('分類模型沒有回 JSON');
    }
    expect(() =>
      labelFromOutput('{"topics":["general"],"status":"maybe"}', DEFAULT_TURN_TOPICS),
    ).toThrow('分類模型回的 status 不認得：maybe');
  });
});

describe('貼標的競態與失敗', () => {
  it('goal 輪收尾不排分類：收尾那一刻就不忙', () => {
    const t = setup(() => stop('{"topics":["general"],"status":"answered"}'));
    const { log, attachment } = t.open();
    log.append('turn/start', {
      kind: 'goal',
      text: '目標',
      goalId: 'g1' as never,
      revision: 1,
      round: 1,
    });
    log.append('turn/end', {});
    expect(attachment.detach.busy()).toBe(false);
  });

  it('等名額時被人工更正了：拿到名額也不送', async () => {
    const t = setup(() => stop('{"topics":["general"],"status":"answered"}'), { maxConcurrent: 1 });
    const held = await acquireLabelSlot(t.home, 1, AbortSignal.timeout(1000));
    const { log, attachment } = t.open();
    const start = ask(log, '問', '答');
    await until(() => attachment.detach.busy());
    log.append('turn/label-correction', {
      turnSeq: start.seq,
      topic: 'general',
      status: 'answered',
      by: 'admin',
    } as never);
    await held.release();
    await until(() => !attachment.detach.busy());
    expect(t.calls).toEqual([]);
    expect(ofType(log.events, 'turn/label-request')).toEqual([]);
  });

  it('模型在飛時被人工更正了：回來的標籤不寫', async () => {
    let answer: () => void = () => undefined;
    const t = setup(
      () =>
        new Promise<AIMessage>((resolve) => {
          answer = () => void resolve(stop('{"topics":["procedure"],"status":"answered"}'));
        }),
    );
    const { log, attachment, warnings } = t.open();
    const start = ask(log, '問', '答');
    await until(() => t.calls.length === 1);
    log.append('turn/label-correction', {
      turnSeq: start.seq,
      topic: 'general',
      status: 'answered',
      by: 'admin',
    } as never);
    answer();
    await until(() => !attachment.detach.busy());
    expect(ofType(log.events, 'turn/label')).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('拆掉時正在排名額或等模型：不講話', async () => {
    for (const phase of ['queue', 'model'] as const) {
      const t = setup(hang, { maxConcurrent: 1 });
      const held =
        phase === 'queue'
          ? await acquireLabelSlot(t.home, 1, AbortSignal.timeout(5000))
          : undefined;
      const { log, attachment, warnings } = t.open();
      ask(log, '問', '答');
      if (phase === 'model') await until(() => t.calls.length === 1);
      else await until(() => attachment.detach.busy());
      await settle();
      await attachment.detach();
      await held?.release();
      expect(warnings, phase).toEqual([]);
    }
  });

  it('要求呼叫工具的回覆不收', async () => {
    const t = setup(() =>
      Promise.resolve(
        new AIMessage({
          content: '{"topics":["general"],"status":"answered"}',
          tool_calls: [{ id: 'c1', name: 'search', args: {} }],
          response_metadata: { finish_reason: 'stop' },
        }),
      ),
    );
    const { log, warnings } = t.open();
    ask(log, '問', '答');
    await until(() => warnings.length === 1);
    expect(warnings[0]).toContain('分類模型要求呼叫工具，只收文字');
    expect(ofType(log.events, 'turn/label')).toEqual([]);
  });

  it('給了重試政策：回報過可重試的失敗就重打', async () => {
    let attempts = 0;
    const fake = fakeModel(() => {
      attempts += 1;
      if (attempts === 1) {
        noteStreamFailure({ code: 'SERVER', status: 500 });
        return Promise.reject(new Error('500'));
      }
      return stop('{"topics":["general"],"status":"answered"}');
    });
    const log = new SessionLog('t');
    const warnings: string[] = [];
    attachTurnLabels(
      {
        model: fake.model,
        route: ROUTE,
        config: turnLabelLlmConfigSchema.parse({}),
        maxTokens: 64,
        home: temps.tempDir('nx-label-'),
        retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
      log,
      (message) => void warnings.push(message),
    );
    ask(log, '問', '答');
    await until(() => ofType(log.events, 'turn/label').length === 1);
    expect(attempts).toBe(2);
    expect(warnings).toEqual([]);
  });
});

describe('多個主題', () => {
  const topics = {
    version: 1,
    topics: [
      ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, label: id })),
      { id: 'off', label: '停用的', disabled: true as const },
      { id: 'old', label: '併掉的', mergedInto: 'a' },
    ],
  };
  const read = (ids: unknown) =>
    labelFromOutput(JSON.stringify({ topics: ids, status: 'answered' }), topics).topics;

  it('清單外、停用、併掉、不是字串的丟掉，重複只留一個，超過 5 個取前 5 個', () => {
    expect(read(['a', 'nope', 'a', 'b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(read(['off', 'old', 5, 'b'])).toEqual(['b']);
    expect(read(['f', 'e', 'd', 'c', 'b', 'a'])).toEqual(['f', 'e', 'd', 'c', 'b']);
  });

  it('一個都不剩是 other；other 不跟別的並存', () => {
    expect(read([])).toEqual(['other']);
    expect(read(['off', 'nope'])).toEqual(['other']);
    expect(read(['other', 'a'])).toEqual(['a']);
  });

  it('topics 不是陣列就是失敗', () => {
    for (const bad of ['{"status":"answered"}', '{"topics":"a","status":"answered"}']) {
      expect(() => labelFromOutput(bad, topics), bad).toThrow('topics 不是陣列');
    }
  });

  it('送出的清單只有使用中的', () => {
    const { content } = frameTurn(topics, '問', '答', 8192)!;
    expect(content).toContain('"id":"a"');
    expect(content).not.toContain('"id":"off"');
    expect(content).not.toContain('"id":"old"');
  });

  it('兩個以上寫 topics、一個不寫；topic 是第一個', async () => {
    const t = setup((call) =>
      stop(
        call.messages[1]!.text.includes('兩個')
          ? '{"topics":["data","general"],"status":"answered"}'
          : '{"topics":["data"],"status":"answered"}',
      ),
    );
    const { log } = t.open();
    ask(log, '兩個', '答');
    ask(log, '一個', '答');
    await until(() => ofType(log.events, 'turn/label').length === 2);
    const [two, one] = ofType(log.events, 'turn/label').map((event) => event.data);
    expect(two).toMatchObject({ topic: 'data', topics: ['data', 'general'] });
    expect(one).not.toHaveProperty('topics');
    expect([...effectiveTurnLabels(log.events).values()].map(labelTopics)).toEqual([
      ['data', 'general'],
      ['data'],
    ]);
    // 讀回來的標籤也一樣：一個的時候沒有這個 key。
    expect(effectiveTurnLabels(log.events).get(one!.turnSeq)).not.toHaveProperty('topics');
  });

  it('最長的 5 個 id 的回答在輸出上限內（一個 token 至少一個位元組）', () => {
    const ids = [1, 2, 3, 4, 5].map((n) => `${String(n)}${'a'.repeat(63)}`);
    const line = JSON.stringify({ topics: ids, status: 'unanswered' });
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(TURN_LABEL_MAX_OUTPUT_TOKENS);
  });
});

describe('新題先走', () => {
  const GOOD = '{"topics":["general"],"status":"answered"}';
  const forever = () => new AbortController().signal;
  const marks = async (home: string) =>
    (await readdir(labelSlotsDir(home))).filter((name) => name.startsWith('live-'));
  const background = (home: string, signal: AbortSignal, leaseMs = SLOT_LEASE_MS) =>
    acquireLabelSlot(home, 1, signal, leaseMs, 'background');

  it('別的對話的新題在等名額：在飛的補貼中止、讓出名額，新題先貼，補貼之後重做、算一次貼上', async () => {
    const home = temps.tempDir('nx-label-');
    const asked: string[] = [];
    let first = true;
    const t = setup(
      (call) => {
        const text = String(call.messages[1]?.content);
        asked.push(text.includes('舊的') ? '舊的' : '新的');
        if (!first) return stop(GOOD);
        first = false;
        return hang(call);
      },
      {},
      home,
    );
    const old = new SessionLog('old');
    ask(old, '舊的', '答');
    const running = backfillAll(t, t.open(old));
    await until(() => asked.length === 1);
    const fresh = t.open(new SessionLog('fresh'));
    ask(fresh.log, '新的', '答');
    await until(() => ofType(fresh.log.events, 'turn/label').length === 1);
    expect(await running).toEqual({ labeled: 1, skipped: 0, failed: 0 });
    expect(asked).toEqual(['舊的', '新的', '舊的']);
    expect(await marks(home)).toEqual([]);
  });

  it('同一條對話的新題：手上那一題馬上中止，新題排在剩下的補貼前面', async () => {
    const asked: string[] = [];
    const t = setup((call) => {
      asked.push(/"question":"([^"]*)"/u.exec(String(call.messages[1]?.content))![1]!);
      return asked.length === 1 ? hang(call) : stop(GOOD);
    });
    const log = new SessionLog('t');
    for (const question of ['一', '二', '三']) ask(log, question, '答');
    const opened = t.open(log);
    const running = backfillAll(t, opened);
    await until(() => asked.length === 1);
    ask(log, '新的', '答');
    expect(await running).toEqual({ labeled: 3, skipped: 0, failed: 0 });
    expect(asked).toEqual(['一', '新的', '一', '二', '三']);
  });

  it('補貼排名額不設時限：讓路超過 timeoutMs 也不會變成失敗', async () => {
    const t = setup(() => stop(GOOD), { timeoutMs: 300 });
    const held = await acquireLabelSlot(t.home, 1, AbortSignal.timeout(1000));
    const log = new SessionLog('t');
    ask(log, '一', '答');
    const running = backfillAll(t, t.open(log));
    await new Promise((resolve) => setTimeout(resolve, 900));
    await held.release();
    expect(await running).toEqual({ labeled: 1, skipped: 0, failed: 0 });
  });

  it('補貼還在排名額時同一條對話有新題：不算失敗，排到新題後面', async () => {
    const asked: string[] = [];
    const t = setup((call) => {
      asked.push(/"question":"([^"]*)"/u.exec(String(call.messages[1]?.content))![1]!);
      return stop(GOOD);
    });
    const held = await acquireLabelSlot(t.home, 1, forever());
    const log = new SessionLog('t');
    ask(log, '舊的', '答');
    const opened = t.open(log);
    const running = backfillAll(t, opened);
    await new Promise((resolve) => setTimeout(resolve, 100));
    ask(log, '新的', '答');
    await held.release();
    expect(await running).toEqual({ labeled: 1, skipped: 0, failed: 0 });
    expect(asked).toEqual(['新的', '舊的']);
    expect(opened.warnings).toEqual([]);
  });

  it('排在一題新題後面等的時候又來一題新題：兩題都先做', async () => {
    const asked: string[] = [];
    let answer = (_: AIMessage): void => undefined;
    const t = setup((call) => {
      asked.push(/"question":"([^"]*)"/u.exec(String(call.messages[1]?.content))![1]!);
      return asked.length === 1 ? new Promise((resolve) => (answer = resolve)) : stop(GOOD);
    });
    const log = new SessionLog('t');
    ask(log, '舊的', '答');
    const opened = t.open(log);
    ask(log, '新一', '答');
    await until(() => asked.length === 1);
    const stopping = forever();
    const old = labelableTurns(log.events)[0]!.turnSeq;
    const running = opened.attachment.backfill({ turnSeqs: [old] }, () => undefined, stopping);
    ask(log, '新二', '答');
    answer(await stop(GOOD));
    await running;
    expect(asked).toEqual(['新一', '新二', '舊的']);
  });

  it('剛貼上就來了新題：算貼上，不重做成跳過', async () => {
    const t = setup(() => stop(GOOD));
    const log = new SessionLog('t');
    const start = ask(log, '舊的', '答');
    const opened = t.open(log);
    let done = false;
    log.subscribe((event) => {
      if (done || event.type !== 'turn/label') return;
      done = true;
      queueMicrotask(() => ask(log, '新的', '答'));
    });
    const outcomes: unknown[] = [];
    await opened.attachment.backfill(
      { turnSeqs: [start.seq] },
      (...turn) => void outcomes.push(turn),
      forever(),
    );
    expect(outcomes).toEqual([[start.seq, 'labeled']]);
    // 新題還在貼：等它收完，暫存目錄才刪得掉。
    await opened.attachment.detach();
  });

  it('名額目錄建不起來：記失敗、講原因，不會一直重試', async () => {
    const t = setup(() => stop(GOOD));
    await writeFile(join(t.home, 'cache'), '擋住目錄');
    const log = new SessionLog('t');
    ask(log, '一', '答');
    const opened = t.open(log);
    expect(await backfillAll(t, opened)).toEqual({ labeled: 0, skipped: 0, failed: 1 });
    expect(opened.warnings).toHaveLength(1);
  });

  it('寫到一半的記號不算有人在等', async () => {
    const home = temps.tempDir('nx-label-');
    await mkdir(labelSlotsDir(home), { recursive: true });
    await writeFile(join(labelSlotsDir(home), 'live-x.y.tmp'), `${String(process.pid)} someone`);
    await (await background(home, AbortSignal.timeout(500))).release();
  });

  it('補貼真的失敗還是失敗，不重做', async () => {
    const t = setup(() => stop('壞掉'));
    const log = new SessionLog('t');
    ask(log, '一', '答');
    expect(await backfillAll(t, t.open(log))).toEqual({ labeled: 0, skipped: 0, failed: 1 });
    expect(t.calls).toHaveLength(1);
  });

  it('按下之後清單又多了主題：不照新的重貼，只照按下那一刻的', async () => {
    const t = setup(() => stop(GOOD));
    const log = new SessionLog('t');
    const start = ask(log, '一', '答');
    log.append(
      'turn/label',
      { turnSeq: start.seq, topic: 'other', status: 'answered', topicsVersion: 2 },
      { ignorable: true },
    );
    const store = createTurnTopicStore(t.home);
    await store.write(1, [...DEFAULT_TURN_TOPICS.topics, { id: 'x', label: '甲' }]);
    await store.write(2, [...(await store.read()).topics, { id: 'y', label: '乙' }]);
    const { attachment } = t.open(log);
    const outcomes: string[] = [];
    const run = (addedVersion?: number) =>
      attachment.backfill(
        { turnSeqs: [start.seq], ...(addedVersion !== undefined && { addedVersion }) },
        (_, outcome) => void outcomes.push(outcome),
        forever(),
      );
    await run();
    await run(2);
    expect(t.calls).toHaveLength(0);
    await run(3);
    expect(outcomes).toEqual(['skipped', 'skipped', 'labeled']);
  });

  it('還沒收尾的題目補不了：記失敗、不送', async () => {
    const t = setup(() => stop(GOOD));
    const log = new SessionLog('t');
    const open = log.append('turn/start', { kind: 'message', text: '還在跑' });
    const { attachment, warnings } = t.open(log);
    const outcomes: string[] = [];
    await attachment.backfill(
      { turnSeqs: [open.seq] },
      (_, outcome) => void outcomes.push(outcome),
      forever(),
    );
    expect(outcomes).toEqual(['failed']);
    expect(t.calls).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('有新題在等時，名額空著補貼也不搶；新題拿到之後記號就收掉', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, forever());
    const live = acquireLabelSlot(home, 1, forever());
    await vi.waitFor(async () => expect(await marks(home)).toHaveLength(1));
    const second = acquireLabelSlot(home, 1, forever());
    await vi.waitFor(async () => expect(await marks(home)).toHaveLength(2));
    const order: string[] = [];
    const back = background(home, forever()).then((slot) => {
      order.push('補貼');
      return slot;
    });
    await held.release();
    const winner = await Promise.race([live, second]);
    order.push('新題');
    await winner.release();
    await (
      await Promise.all([live, second]).then((slots) => slots.find((s) => s !== winner)!)
    ).release();
    order.push('新題');
    await (await back).release();
    expect(order).toEqual(['新題', '新題', '補貼']);
    expect(await marks(home)).toEqual([]);
  });

  it('馬上拿得到名額的新題不留記號；等不到放棄的也收掉', async () => {
    const home = temps.tempDir('nx-label-');
    const held = await acquireLabelSlot(home, 1, forever());
    expect(await marks(home)).toEqual([]);
    await expect(acquireLabelSlot(home, 1, AbortSignal.timeout(300))).rejects.toThrow();
    expect(await marks(home)).toEqual([]);
    await held.release();
  });

  it('等的行程死了：記號會過期，補貼不會永遠停著；還活著的記號不收', async () => {
    const home = temps.tempDir('nx-label-');
    await mkdir(labelSlotsDir(home), { recursive: true });
    const mark = join(labelSlotsDir(home), 'live-x');
    await writeFile(mark, `${String(process.pid)} someone`);
    await expect(background(home, AbortSignal.timeout(500))).rejects.toThrow();
    const old = new Date(Date.now() - SLOT_LEASE_MS * 2);
    await utimes(mark, old, old);
    await (await background(home, AbortSignal.timeout(2000))).release();
    expect(await marks(home)).toEqual([]);
    await writeFile(mark, '2147483646 dead');
    await (await background(home, AbortSignal.timeout(2000))).release();
    expect(await marks(home)).toEqual([]);
  });

  it('新題等得比租約久：記號一直續租，補貼始終搶不到；新題放棄了才輪到', async () => {
    const home = temps.tempDir('nx-label-');
    const lease = 1_000;
    await mkdir(labelSlotsDir(home), { recursive: true });
    const taken = join(labelSlotsDir(home), '0');
    await writeFile(taken, `${String(process.pid)} someone`);
    const giveUp = new AbortController();
    const live = acquireLabelSlot(home, 1, giveUp.signal, lease).catch(() => undefined);
    // 名額那一格一直續著，等了好幾個租約，看的只有記號。
    const until = Date.now() + lease * 2.5;
    while (Date.now() < until) {
      const now = new Date();
      await utimes(taken, now, now);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const [mark] = await marks(home);
    expect(mark).toBeDefined();
    const { mtimeMs } = await stat(join(labelSlotsDir(home), mark!));
    expect(Date.now() - mtimeMs).toBeLessThan(lease);
    giveUp.abort();
    await live;
  });

  it('盯著的只叫一次；不盯了就不再叫', async () => {
    const home = temps.tempDir('nx-label-');
    await mkdir(labelSlotsDir(home), { recursive: true });
    let called = 0;
    const count = () => void (called += 1);
    const unwatch = whenLiveWaits(home, count);
    unwatch();
    const watching = whenLiveWaits(home, count);
    await writeFile(join(labelSlotsDir(home), 'live-x'), `${String(process.pid)} someone`);
    await until(() => called > 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(called).toBe(1);
    watching();
  });
});

describe('重貼', () => {
  const OTHER = '{"topics":["nope"],"status":"partial"}';

  /** 回答由 `replies` 依序給，用完重複最後一個。 */
  async function labeledOther(...replies: string[]) {
    let next = 0;
    const t = setup(() => stop(replies[Math.min(next++, replies.length - 1)]!));
    const opened = t.open();
    ask(opened.log, '問', '答');
    await until(() => ofType(opened.log.events, 'turn/label').length === 1);
    const store = createTurnTopicStore(t.home);
    const change = async (next: Parameters<typeof store.write>[1]) => {
      const { version } = await store.read();
      expect(await store.write(version, next)).toMatchObject({ ok: true });
    };
    return { ...t, ...opened, store, change };
  }
  const base = DEFAULT_TURN_TOPICS.topics;
  const added = [...base, { id: 'leave', label: '請假' }];
  const labels = (log: SessionLog) => ofType(log.events, 'turn/label').map((event) => event.data);

  it('新增主題後送一次、答了沒沿用；貼到了之後再按送 0 個', async () => {
    const t = await labeledOther(OTHER, '{"topics":["leave"],"status":"answered"}');
    await t.change(added);
    expect(await backfillAll(t, t)).toEqual({ labeled: 1, skipped: 0, failed: 0 });
    expect(labels(t.log)[1]).toMatchObject({ topic: 'leave', status: 'partial' });
    expect(await backfillAll(t, t)).toEqual({ labeled: 0, skipped: 0, failed: 0 });
    expect(t.calls).toHaveLength(2);
  });

  it('重貼還是 other：清單沒再新增就不再送，再新增才送', async () => {
    const t = await labeledOther(OTHER);
    await t.change(added);
    expect((await backfillAll(t, t)).labeled).toBe(1);
    expect((await backfillAll(t, t)).labeled).toBe(0);
    await t.change([...added, { id: 'more', label: '更多' }]);
    expect((await backfillAll(t, t)).labeled).toBe(1);
  });

  it('送了但失敗的可以再送', async () => {
    const t = await labeledOther(OTHER, '壞掉', '{"topics":["leave"],"status":"answered"}');
    await t.change(added);
    expect((await backfillAll(t, t)).failed).toBe(1);
    expect((await backfillAll(t, t)).labeled).toBe(1);
  });

  it('只改名、停用、併入、新增即停用：不送', async () => {
    const t = await labeledOther(OTHER);
    const [first, second, ...rest] = base;
    await t.change([{ ...first!, label: '改名' }, second!, ...rest]);
    await t.change([{ ...first!, disabled: true }, second!, ...rest]);
    await t.change([{ ...first!, mergedInto: second!.id }, second!, ...rest]);
    await t.change([
      { ...first!, mergedInto: second!.id },
      second!,
      ...rest,
      { id: 'off', label: '停', disabled: true },
    ]);
    expect((await t.store.read()).addedVersion).toBeUndefined();
    expect((await backfillAll(t, t)).labeled).toBe(0);
    expect(t.calls).toHaveLength(1);
  });

  it('解除合併不算新增：貼成 other 的不會因此全部可以重貼', async () => {
    const t = await labeledOther(OTHER);
    const [first, ...rest] = base;
    await t.change([{ ...first!, mergedInto: 'general' }, ...rest]);
    await t.change(base);
    expect((await t.store.read()).addedVersion).toBeUndefined();
    expect((await backfillAll(t, t)).labeled).toBe(0);
  });

  it('停用之後恢復算新增；之後改名不改 addedVersion', async () => {
    const t = await labeledOther(OTHER);
    const [first, ...rest] = base;
    await t.change([{ ...first!, disabled: true }, ...rest]);
    await t.change(base);
    const { addedVersion, version } = await t.store.read();
    expect(addedVersion).toBe(version);
    await t.change([{ ...first!, label: '改名' }, ...rest]);
    expect((await t.store.read()).addedVersion).toBe(addedVersion);
    expect((await backfillAll(t, t)).labeled).toBe(1);
  });

  it('人工更正過的一個都不送', async () => {
    const t = await labeledOther(OTHER);
    const [turn] = labelableTurns(t.log.events);
    applyCorrection(t.log, {
      turnSeq: turn!.turnSeq,
      topics: ['other'],
      topicsVersion: 1,
      by: 'dev',
    });
    await t.change(added);
    expect(await backfillAll(t, t)).toEqual({ labeled: 0, skipped: 0, failed: 0 });
    expect(t.calls).toHaveLength(1);
  });

  it('重貼在飛的時候有人更正：回答丟掉、不寫', async () => {
    let release: (() => void) | undefined;
    let next = 0;
    const t = setup(() =>
      next++ === 0
        ? stop(OTHER)
        : new Promise((resolve) => {
            release = () => void resolve(stop('{"topics":["leave"],"status":"answered"}'));
          }),
    );
    const { log, attachment } = t.open();
    const start = ask(log, '問', '答');
    await until(() => ofType(log.events, 'turn/label').length === 1);
    await createTurnTopicStore(t.home).write(1, added);
    const running = backfillAll(t, { log, attachment });
    await until(() => release !== undefined);
    applyCorrection(log, { turnSeq: start.seq, topics: ['data'], topicsVersion: 2, by: 'dev' });
    release!();
    expect(await running).toEqual({ labeled: 0, skipped: 1, failed: 0 });
    expect(ofType(log.events, 'turn/label')).toHaveLength(1);
  });

  it('直接叫 labelTurn：貼到主題或人工更正過的不排名額；清單沒新增的 other 讀完清單才跳過', async () => {
    const t = await labeledOther(OTHER);
    const [turn] = labelableTurns(t.log.events);
    const options = {
      model: { invoke: () => Promise.reject(new Error('不該送')) },
      route: { provider: 'p', model: 'm' },
      config: turnLabelLlmConfigSchema.parse({ timeoutMs: 100 }),
      maxTokens: 64,
      home: t.home,
    };
    const run = (log: SessionLog) =>
      labelTurn(options, log, turn!, new AbortController().signal, () => undefined);
    expect(await run(t.log)).toBe('skipped');
    const held = await acquireLabelSlot(t.home, 1, AbortSignal.timeout(1000));
    const warnings: string[] = [];
    applyCorrection(t.log, {
      turnSeq: turn!.turnSeq,
      status: 'answered',
      topicsVersion: 1,
      by: 'd',
    });
    expect(
      await labelTurn(options, t.log, turn!, new AbortController().signal, (m) => warnings.push(m)),
    ).toBe('skipped');
    expect(warnings).toEqual([]);
    await held.release();
  });

  it('補標時清單讀不了：沒標的照樣挑出來、記失敗', async () => {
    const t = setup(() => stop(OTHER));
    const log = new SessionLog('t');
    ask(log, '問', '答');
    await writeFile(join(t.home, TURN_TOPICS_FILE), '{壞');
    const { attachment } = t.open(log);
    expect(await backfillAll(t, { log, attachment })).toEqual({
      labeled: 0,
      skipped: 0,
      failed: 1,
    });
  });

  it('needsLabel：版本相等或沒有 addedVersion 不送', () => {
    const log = new SessionLog('t');
    const start = ask(log, '問', '答');
    expect(needsLabel(log.events, start.seq, undefined)).toBe(true);
    log.append('turn/label', {
      turnSeq: start.seq,
      topic: 'other',
      status: 'answered',
      topicsVersion: 3,
    });
    expect(needsLabel(log.events, start.seq, 4)).toBe(true);
    expect(needsLabel(log.events, start.seq, 3)).toBe(false);
    expect(needsLabel(log.events, start.seq, undefined)).toBe(false);
    log.append('turn/label', {
      turnSeq: start.seq,
      topic: 'data',
      status: 'answered',
      topicsVersion: 3,
    });
    expect(needsLabel(log.events, start.seq, 4)).toBe(false);
  });
});
