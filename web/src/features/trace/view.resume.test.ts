/** 核准後續接的輪：沒有自己鍵的條目（正在吐字的回覆、本地的決定列）不能跳到步驟最上面。 */

import type { ConversationState, TrajectoryTurn } from '@nexus/wire';
import { appendDecision, emptyConversation, reduceAll } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { traceModel } from '@/features/trace/view';
import { Script } from '@/test/conversation-frames';
import { call, decision, digest, turn, view, withTrajectory } from '@/test/trajectory-fixtures';

const reply = (seq: number, messageId: string) => ({
  seq,
  time: 1_700_000_000_000,
  messageId,
  textChars: 1,
  reasoningChars: 0,
  toolCalls: 0,
});

const interrupted = (index: number, overrides: Partial<TrajectoryTurn> = {}) =>
  turn(index, {
    decisions: [decision('interrupt', 15, { id: 'i1', approval: { tool: 'x' } })],
    calls: [call(12, { reply: reply(13, 'run-a1') })],
    ...overrides,
  });

const rowsOf = (state: ConversationState) =>
  traceModel(state)
    .turns.at(-1)!
    .rows.filter((row) => row.kind === 'reply' || row.kind === 'decision')
    .map((row) => (row.kind === 'decision' ? '決定' : (row as { summary: string }).summary));

function frames(s: Script) {
  return [
    s.running(),
    ...s.human('history-100', '開頭'),
    ...s.ai('a1', { text: '先送' }),
    s.completed(),
    s.running(),
    ...s.ai('a2', { text: '續接一' }),
    ...s.ai('a3', { text: '續接的回覆' }),
  ];
}

describe('核准後續接的輪：步驟由舊到新', () => {
  const resumed = (index: number) =>
    turn(index, {
      kind: 'resume',
      logical: false,
      end: undefined,
      calls: [call(21, { reply: reply(22, 'run-a2') }), call(24, { reply: undefined })],
    });

  it('續接的一段正在吐字：回覆排在前面幾則之後', () => {
    const s = new Script();
    const state = reduceAll(emptyConversation(), frames(s));
    const out = rowsOf(withTrajectory(state, s, view([interrupted(1), resumed(2)])));
    expect(out).toEqual(['先送', '續接一', '續接的回覆']);
  });

  it('開頭那一段已經只剩摘要（分頁開得晚）：同樣不跳到前面', () => {
    const s = new Script();
    const state = reduceAll(emptyConversation(), frames(s));
    const trajectory = view([resumed(2)], { digests: [digest(1)] });
    const all = traceModel(withTrajectory(state, s, trajectory))
      .turns.flatMap((t) => t.rows)
      .filter((row) => row.kind === 'reply')
      .map((row) => (row as { summary: string }).summary);
    expect(all).toEqual(['先送', '續接一', '續接的回覆']);
  });

  it.each(['approve', 'reject'])('第二次按下 %s：決定列排在最後', (choice) => {
    const s = new Script();
    const asked = reduceAll(emptyConversation(), [...frames(s), s.approval('i2', 'x')]);
    const state = appendDecision(asked, 'i2', choice);
    const second = turn(2, {
      kind: 'resume',
      logical: false,
      calls: [call(21, { reply: reply(22, 'run-a2') }), call(24, { reply: reply(25, 'run-a3') })],
      decisions: [decision('interrupt', 30, { id: 'i2', approval: { tool: 'x' } })],
    });
    const out = rowsOf(withTrajectory(state, s, view([interrupted(1), second])));
    expect(out).toEqual(['先送', '續接一', '續接的回覆', '決定']);
  });
});

describe('開輪那句的位置決定沒有自己鍵的條目歸哪一輪', () => {
  const texts = (model: ReturnType<typeof traceModel>, seq: number) =>
    model.turns
      .find((t) => t.seq === seq)!
      .rows.map((row) => (row.kind === 'decision' ? '決定' : (row as { summary: string }).summary));

  it('更早、續接過的一輪：本地的決定列留在原位，不搬到最前面', () => {
    const s = new Script();
    const asked = reduceAll(emptyConversation(), [...frames(s), s.approval('i2', 'x')]);
    const done = reduceAll(appendDecision(asked, 'i2', 'approve'), [
      s.completed(),
      s.running(),
      ...s.human('history-300', '下一句'),
      ...s.ai('a9', { text: '下一輪' }),
      s.completed(),
    ]);
    const second = turn(2, {
      kind: 'resume',
      logical: false,
      calls: [call(21, { reply: reply(22, 'run-a2') }), call(24, { reply: reply(25, 'run-a3') })],
    });
    const later = turn(3, { calls: [call(31, { reply: reply(32, 'run-a9') })] });
    const model = traceModel(withTrajectory(done, s, view([interrupted(1), second, later])));
    expect(texts(model, 100).at(-1)).toBe('決定');
  });

  it('沒有開輪句的一輪（目標排的）：它的回覆不併進前面只有摘要的那一輪', () => {
    const s = new Script();
    const state = reduceAll(emptyConversation(), [
      s.running(),
      ...s.human('history-100', '開頭'),
      ...s.ai('a1', { text: '舊回覆' }),
      s.completed(),
      s.running(),
      ...s.ai('g', { text: '目標的回覆' }),
      s.completed(),
    ]);
    const goal = turn(2, { kind: 'goal', calls: [call(21, { reply: reply(22, 'run-g') })] });
    const model = traceModel(withTrajectory(state, s, view([goal], { digests: [digest(1)] })));
    expect(texts(model, 100)).toEqual(['開頭', '舊回覆']);
    expect(texts(model, 200)).toContain('目標的回覆');
  });

  it('只有一句、沒有回覆的摘要輪：那一句不被拉進後面那一輪', () => {
    const s = new Script();
    const state = reduceAll(emptyConversation(), [
      s.running(),
      ...s.human('history-200', '沒回覆的一句'),
      s.completed(),
      s.running(),
      ...s.human('history-300', '下一句'),
      ...s.ai('a3', { text: '回覆' }),
      s.completed(),
    ]);
    const third = turn(3, { calls: [call(31, { reply: reply(32, 'run-a3') })] });
    const fourth = turn(4);
    const placeholder = turn(2);
    const model = traceModel(withTrajectory(state, s, view([placeholder, third, fourth])));
    expect(texts(model, 200)).toContain('沒回覆的一句');
    expect(texts(model, 300)).not.toContain('沒回覆的一句');
  });

  it('位置作廢的舊條目（`turnKeyStale`）不拿來認輪', () => {
    const s = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), [
        s.running(),
        ...s.human('history-200', '第二句'),
        s.completed(),
      ]),
      s,
      view([turn(3)], { digests: [digest(1), digest(2)] }),
    );
    const stale = {
      kind: 'human' as const,
      id: 'history-100',
      text: '作廢的',
      turnKeyStale: true as const,
    };
    const model = traceModel({ ...state, entries: [...state.entries, stale] });
    expect(texts(model, 200)).toContain('作廢的');
    expect(model.digests.map((d) => d.seq)).toEqual([100]);
  });
});
