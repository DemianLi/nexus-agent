/**
 * 會話統計那道折疊的規則。每一條對著一份手寫的事件串驗；真的跑一場對話之後讀不讀得出來，
 * 在 `harness/apps/harness/src/session-stats.test.ts`。
 */

import { describe, expect, it } from 'vitest';
import type { SessionEvent, SessionEventType } from './session-log.js';
import { deriveSessionStats, sessionStatsUnit } from './session-stats.js';

/** 一顆事件。`time` 由呼叫端給，折疊只讀它。 */
function ev(type: SessionEventType, time: number, data: unknown = {}): SessionEvent {
  return { type, time, data, seq: 0 } as unknown as SessionEvent;
}

const message = (time: number) => ev('turn/start', time, { kind: 'message', text: '嗨' });
const resume = (time: number) => ev('turn/start', time, { kind: 'resume' });
const call = (time: number, callId: string) =>
  ev('tool/call', time, { callId, name: 'echo', arguments: '{}' });
const result = (time: number, callId: string) =>
  ev('tool/result', time, { callId, isError: false });

describe('輪與步', () => {
  it('兩輪、三次模型呼叫：turns 2、steps 3，llmMs 是每一對的差加總', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('model/start', 10),
        ev('model/end', 30),
        ev('model/start', 40),
        ev('model/end', 45),
        ev('turn/end', 50),
        message(100),
        ev('model/start', 110),
        ev('model/end', 200),
        ev('turn/end', 210),
      ]),
    ).toEqual({ turns: 2, steps: 3, llmMs: 20 + 5 + 90, toolMs: 0 });
  });

  /** 核准之後那顆 `turn/start` 是同一輪的延續。直接數 `turn/start` 的實作在這裡是 2。 */
  it('resume 併回前一輪', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('model/start', 1),
        ev('model/end', 2),
        ev('interrupt/raised', 3, { interruptId: 'i' }),
        ev('turn/end', 4),
        resume(5),
        ev('model/start', 6),
        ev('model/end', 7),
        ev('turn/end', 8),
      ]),
    ).toMatchObject({ turns: 1, steps: 2 });
  });

  it('沒叫到模型的輪不算', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('turn/failed', 1, { message: '連不上' }),
        message(2),
        ev('model/start', 3),
        ev('model/end', 4),
        ev('turn/end', 5),
      ]),
    ).toMatchObject({ turns: 1, steps: 1 });
  });

  /** **卡上的驗收句 2。** 呼叫拋了，`model/end` 照樣在 `finally` 裡落下，這一步算數。 */
  it('失敗的那次呼叫也算一步，也計時', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('model/start', 10),
        ev('model/end', 25),
        ev('turn/failed', 26, { message: '模型不見了' }),
      ]),
    ).toEqual({ turns: 1, steps: 1, llmMs: 15, toolMs: 0 });
  });

  it('subagent 那份沒有 turn/start，整份算一輪', () => {
    expect(
      deriveSessionStats([
        ev('model/start', 0),
        ev('model/end', 1),
        ev('model/start', 2),
        ev('model/end', 3),
      ]),
    ).toMatchObject({ turns: 1, steps: 2 });
  });

  it('goal 排的每一輪各算一輪', () => {
    const goal = (time: number, round: number) =>
      ev('turn/start', time, { kind: 'goal', text: '續', goalId: 'g', revision: 1, round });
    expect(
      deriveSessionStats([
        goal(0, 1),
        ev('model/start', 1),
        ev('model/end', 2),
        ev('turn/end', 3),
        goal(4, 2),
        ev('model/start', 5),
        ev('model/end', 6),
        ev('turn/end', 7),
      ]),
    ).toMatchObject({ turns: 2, steps: 2 });
  });
});

describe('工具耗時', () => {
  it('以 callId 配對，併發的兩顆各算各的', () => {
    expect(
      deriveSessionStats([
        message(0),
        call(10, 'a'),
        call(11, 'b'),
        result(15, 'b'),
        result(30, 'a'),
        ev('turn/end', 40),
      ]).toolMs,
    ).toBe(20 + 4);
  });

  it('叫 constructor 的結果配不到繼承來的東西，toolMs 不變成 NaN', () => {
    expect(deriveSessionStats([message(0), result(5, 'constructor')]).toolMs).toBe(0);
  });

  /**
   * **核准的等待不進帳，承重的那條**：被閘門中斷的那一輪以 `turn/end` 收尾，暫停那顆
   * `tool/call` 在那裡丟掉。拿掉 `turn/end` 那一格清空，下一條「覆寫」仍然擋得住這個形狀，
   * 所以這一條用的是 resume 之後**換了 callId** 的形狀——只剩清空擋得住。
   */
  it('turn/end 丟掉沒配到的呼叫：人等的那段不進帳', () => {
    expect(
      deriveSessionStats([
        message(0),
        call(10, 'a'),
        ev('interrupt/raised', 11, { interruptId: 'i' }),
        ev('turn/end', 12),
        resume(10_000),
        result(10_005, 'a'),
      ]).toolMs,
    ).toBe(0);
  });

  it('turn/failed 也丟', () => {
    expect(
      deriveSessionStats([
        message(0),
        call(10, 'a'),
        ev('turn/failed', 12, { message: '壞了' }),
        message(10_000),
        result(10_005, 'a'),
      ]).toolMs,
    ).toBe(0);
  });

  /** 保險的那條：同一個 callId 再記一顆 `tool/call`，派發時間換成後來那顆。 */
  it('同一個 callId 第二顆 tool/call 覆寫派發時間', () => {
    expect(
      deriveSessionStats([message(0), call(10, 'a'), call(10_000, 'a'), result(10_005, 'a')])
        .toolMs,
    ).toBe(5);
  });

  /** dsh 沒有這條路：崩潰前沒配到的呼叫，不能跟重啟之後的結果配上。 */
  it('session/end-seed 丟掉上一個行程沒配到的呼叫與沒結束的模型呼叫', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('model/start', 5),
        call(10, 'a'),
        ev('session/end-seed', 60_000),
        resume(60_001),
        result(60_005, 'a'),
        ev('model/end', 60_010),
      ]),
    ).toEqual({ turns: 1, steps: 1, llmMs: 0, toolMs: 0 });
  });

  /**
   * `turnCounted` 是唯一跨過 end-seed 的狀態。重啟之後的另一條路是一個全新的 `message` 輪：
   * 它照樣開新的一輪，不會被併進崩潰前那一輪。
   */
  it('end-seed 之後的 message 開新的一輪', () => {
    expect(
      deriveSessionStats([
        message(0),
        ev('model/start', 1),
        ev('model/end', 2),
        ev('session/end-seed', 3),
        message(4),
        ev('model/start', 5),
        ev('model/end', 6),
        ev('turn/end', 7),
      ]),
    ).toMatchObject({ turns: 2, steps: 2 });
  });
});

describe('單元的形狀', () => {
  it('不相干的事件回同一個參照', () => {
    const state = sessionStatsUnit.init();
    for (const type of [
      'model/usage',
      'context/measure',
      'interrupt/raised',
      'turn/end',
    ] as const) {
      expect(sessionStatsUnit.apply(state, ev(type, 1))).toBe(state);
    }
  });

  it('狀態是純 JSON', () => {
    let state = sessionStatsUnit.init();
    for (const event of [message(0), call(1, 'a'), ev('model/start', 2)]) {
      state = sessionStatsUnit.apply(state, event);
    }
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  /** 沒有載體的格子不是 0，是整個沒有（見檔頭）。 */
  it('view 只有四格', () => {
    expect(Object.keys(deriveSessionStats([])).sort()).toEqual([
      'llmMs',
      'steps',
      'toolMs',
      'turns',
    ]);
  });
});

describe('首字延遲與解碼', () => {
  const start = (time: number, seq: number) =>
    ({ ...ev('model/start', time), seq }) as SessionEvent;
  const first = (time: number, modelCall: number) => ev('model/first-token', time, { modelCall });
  const usage = (time: number, modelCall: number, outputTokens: number) =>
    ev('model/usage', time, {
      modelCall,
      inputTokens: 1,
      outputTokens,
      totalTokens: 1 + outputTokens,
    });
  const end = (time: number, outcome?: 'error' | 'aborted') =>
    ev('model/end', time, outcome === undefined ? {} : { outcome });
  const base = { turns: 0, steps: 0, llmMs: 0, toolMs: 0 };

  it('兩次呼叫的首字延遲、解碼時間與輸出 token 各自加總', () => {
    expect(
      deriveSessionStats([
        start(100, 1),
        first(140, 1),
        usage(300, 1, 20),
        end(340),
        start(500, 2),
        first(560, 2),
        usage(600, 2, 5),
        end(610),
      ]),
    ).toEqual({
      ...base,
      turns: 1,
      steps: 2,
      llmMs: 240 + 110,
      ttftMs: 40 + 60,
      ttftSteps: 2,
      decodeMs: 200 + 50,
      decodeTokens: 25,
    });
  });

  it.each([
    ['沒有首字（只叫工具、非串流、舊日誌）', [start(0, 1), usage(5, 1, 9), end(10)], {}],
    ['有首字沒有用量', [start(0, 1), first(4, 1), end(10)], { ttftMs: 4, ttftSteps: 1 }],
    [
      '吐了字才失敗',
      [start(0, 1), first(4, 1), usage(9, 1, 3), end(10, 'error')],
      { ttftMs: 4, ttftSteps: 1 },
    ],
    [
      '吐了字才被停止',
      [start(0, 1), first(4, 1), usage(9, 1, 3), end(10, 'aborted')],
      { ttftMs: 4, ttftSteps: 1 },
    ],
    ['沒有開著的呼叫時來的首字不收', [first(0, 1), start(0, 1), end(10)], {}],
    ['指向別次呼叫的首字不收', [start(0, 1), first(4, 7), usage(9, 1, 3), end(10)], {}],
    [
      '指向別次呼叫的用量不收',
      [start(0, 1), first(4, 1), usage(9, 7, 3), end(10)],
      { ttftMs: 4, ttftSteps: 1 },
    ],
  ])('%s', (_name, events, timings) => {
    expect(deriveSessionStats(events)).toStrictEqual({
      turns: 1,
      steps: 1,
      llmMs: 10,
      toolMs: 0,
      ...timings,
    });
  });

  it('時鐘往回調，首字比 model/start 早：TTFT 記 0，整顆統計還在', () => {
    expect(deriveSessionStats([start(100, 1), first(90, 1), end(120)])).toStrictEqual({
      turns: 1,
      steps: 1,
      llmMs: 20,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 1,
    });
  });

  it('時鐘往回調，model/end 比首字早：解碼記 0，整顆統計還在', () => {
    expect(
      deriveSessionStats([start(100, 1), first(150, 1), usage(150, 1, 3), end(140)]),
    ).toStrictEqual({
      turns: 1,
      steps: 1,
      llmMs: 40,
      toolMs: 0,
      ttftMs: 50,
      ttftSteps: 1,
      decodeMs: 0,
      decodeTokens: 3,
    });
  });

  it('時鐘往回調，model/end 比 model/start 早：模型耗時記 0', () => {
    expect(deriveSessionStats([start(100, 1), end(90)])).toStrictEqual({
      turns: 1,
      steps: 1,
      llmMs: 0,
      toolMs: 0,
    });
  });

  it('崩潰前開著的呼叫，首字不帶進重啟之後', () => {
    expect(
      deriveSessionStats([start(0, 1), first(4, 1), ev('session/end-seed', 5), end(10)]),
    ).toStrictEqual({ turns: 1, steps: 1, llmMs: 0, toolMs: 0 });
  });
});
