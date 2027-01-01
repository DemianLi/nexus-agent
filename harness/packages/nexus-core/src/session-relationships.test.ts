/**
 * 會話日誌事件之間的關係檢查。
 *
 * turn、模型呼叫、工具、送出佇列的規則與訊息由 `session-log-relationships.test.ts` 釘；這裡釘的是這支檢查自己的契約：
 * 違規以回傳值交出、不拋，形狀不對的 `data` 不漏出 `TypeError`，與重試的兩條規則。
 */

import { describe, expect, it } from 'vitest';

import type { SessionEvent } from './session-log.js';
import { createSessionRelationshipChecker } from './session-relationships.js';
import type { SessionRelationshipViolation } from './session-relationships.js';

/** 依序餵進一份新的檢查狀態，攤平交出所有違規。`seq` 取它的位置。 */
function violationsOf(
  events: readonly { readonly type: string; readonly data: unknown }[],
): SessionRelationshipViolation[] {
  const checker = createSessionRelationshipChecker();
  return events.flatMap((event, seq) =>
    checker.accept({ ...event, seq, time: 1 } as unknown as SessionEvent),
  );
}

const turnStart = { type: 'turn/start', data: { kind: 'message', text: '嗨' } };
const modelStart = { type: 'model/start', data: {} };
const retry = (retryId: string, n: number) => ({
  type: 'llm/retry',
  data: { retryId, retry: n, maxRetries: 3, failure: { message: 'x', code: 'RATE_LIMIT' } },
});
const started = (retryId: string, n: number) => ({
  type: 'llm/retry-started',
  data: { retryId, retry: n, waitedMs: 1 },
});

describe('重試的配對（#1597）', () => {
  it('同一個 retryId 從 1 連號，每一次排定的各開跑一次：沒有違規', () => {
    expect(
      violationsOf([
        turnStart,
        modelStart,
        retry('r', 1),
        started('r', 1),
        retry('r', 2),
        started('r', 2),
        retry('s', 1),
      ]),
    ).toEqual([]);
  });

  it('跳號、不從 1 起、開跑沒排定過的、同一對開跑兩次：各報一筆，帶 seq 與規則', () => {
    expect(
      violationsOf([turnStart, modelStart, retry('r', 1), retry('r', 3)]).map((v) => [
        v.seq,
        v.rule,
      ]),
    ).toEqual([[3, 'retry-chain']]);
    expect(violationsOf([retry('r', 2)]).map((v) => v.rule)).toEqual(['retry-chain']);
    expect(violationsOf([started('r', 1)]).map((v) => v.rule)).toEqual([
      'retry-started-unscheduled',
    ]);
    expect(
      violationsOf([retry('r', 1), started('r', 1), started('r', 1)]).map((v) => [v.seq, v.rule]),
    ).toEqual([[2, 'retry-started-unscheduled']]);
  });

  it('等待中被取消、沒有 retry-started 的那一次不是違規', () => {
    expect(
      violationsOf([turnStart, modelStart, retry('r', 1), { type: 'turn/end', data: {} }]),
    ).toEqual([]);
  });
});

describe('形狀不對的 data 不拋（讀盤只驗過信封）', () => {
  it.each([null, 3, [], {}])('data 是 %j：每一種事件都回違規或空陣列，不拋 TypeError', (data) => {
    for (const type of [
      'tool/call',
      'tool/result',
      'model/end',
      'model/usage',
      'llm/retry',
      'llm/retry-started',
      'inbox/spliced',
      'turn/start',
      'request/system',
      'request/header',
      'assistant/attempt',
      'turn/end',
    ]) {
      expect(() => violationsOf([{ type, data }])).not.toThrow();
    }
  });

  const rules = (call: unknown, result: unknown) =>
    violationsOf([
      { type: 'tool/call', data: { callId: call } },
      { type: 'tool/result', data: { callId: result, isError: false } },
    ]).map((v) => v.rule);

  it.each(['c', '', 3, false, null])('callId 是 %j：呼叫與結果配得起來', (id) => {
    expect(rules(id, id)).toEqual([]);
  });

  it.each([
    [1, '1'],
    ['1', 1],
    [true, 'true'],
    [null, 'null'],
    [0, null],
    [0, false],
  ])('%j 的呼叫配不到 %j 的結果', (call, result) => {
    expect(rules(call, result)).toEqual(['tool-result-without-call']);
  });

  it('同一份日誌裡的 1 與 "1" 各配各的', () => {
    expect(
      violationsOf([
        { type: 'tool/call', data: { callId: 1 } },
        { type: 'tool/call', data: { callId: '1' } },
        { type: 'tool/result', data: { callId: 1, isError: false } },
        { type: 'tool/result', data: { callId: '1', isError: false } },
      ]),
    ).toEqual([]);
  });

  const nullCall = { type: 'tool/call', data: { callId: null } };
  const nullResult = (error?: { code: string }) => ({
    type: 'tool/result',
    data: { callId: null, isError: error !== undefined, ...(error && { error }) },
  });
  const rulesOf = (...events: { type: string; data: unknown }[]) =>
    violationsOf(events).map((v) => v.rule);

  it('兩顆 null 呼叫掛著：本體回的結果分不出是哪一顆，配不到', () => {
    expect(rulesOf(turnStart, nullCall, nullCall, nullResult())).toEqual([
      'tool-result-without-call',
    ]);
  });

  it.each(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])(
    '兩顆 null 呼叫掛著：續接補寫的 %s 配得上',
    (code) => {
      expect(rulesOf(turnStart, nullCall, nullCall, nullResult({ code }))).toEqual([]);
    },
  );

  it('null 呼叫一顆一顆來：各配各的', () => {
    expect(rulesOf(turnStart, nullCall, nullResult(), nullCall, nullResult())).toEqual([]);
  });

  it('resume 那一輪重記的同一顆 null 呼叫只算一次', () => {
    const end = { type: 'turn/end', data: {} };
    expect(rulesOf(turnStart, nullCall, end, turnStart, nullCall, nullResult())).toEqual([]);
  });

  /** 一則回覆，照 `ids` 要呼叫。 */
  const reply = (...ids: unknown[]) => ({
    type: 'assistant/message',
    data: { message: { type: 'ai', data: { tool_calls: ids.map((id) => ({ id, name: 'ls' })) } } },
  });
  const call = (callId: unknown = 'c') => ({ type: 'tool/call', data: { callId } });
  const result = (callId: unknown = 'c') => ({
    type: 'tool/result',
    data: { callId, isError: false },
  });
  const turnEnd = { type: 'turn/end', data: {} };
  const resume = { type: 'turn/start', data: { kind: 'resume' } };
  const seed = { type: 'session/end-seed', data: {} };

  describe('一則回覆裡重複的 callId：收得下「要了幾次」與「記了幾行 tool/call」取小的那麼多個結果', () => {
    const twice = reply('c', 'c');
    const thrice = reply('c', 'c', 'c');

    it.each([
      ['要兩次、兩行、兩個結果', [twice, call(), call(), result(), result()]],
      ['三個一組', [thrice, call(), call(), call(), result(), result(), result()]],
      [
        '兩支都停在核准、續跑後各再記一行',
        [turnStart, twice, call(), call(), turnEnd, resume, call(), call(), result(), result()],
      ],
      ['數字 id', [reply(1, 1), call(1), call(1), result(1), result(1)]],
      ['兩次呼叫各自先後完成', [twice, call(), result(), call(), result()]],
    ])('過：%s', (_title, events) => {
      expect(rulesOf(...events)).toEqual([]);
    });

    it.each([
      ['沒有 call 就有結果', [twice, result()]],
      ['要一次、續跑再記一行、兩個結果', [reply('c'), call(), call(), result(), result()]],
      ['要兩次、只有一行、兩個結果', [twice, call(), result(), result()]],
      ['要兩次、三個結果', [twice, call(), call(), result(), result(), result()]],
      [
        '要兩次、續跑多記幾行、三個結果',
        [turnStart, twice, call(), call(), result(), turnEnd, resume, call(), result(), result()],
      ],
      ['沒有那則回覆', [call(), call(), result(), result()]],
      ['回覆裡找不到這個 id', [reply('d', 'd'), call(), call(), result(), result()]],
      [
        '前一步要兩次，下一步要一次卻有兩個結果',
        [twice, call(), call(), result(), result(), reply('c'), call(), result(), result()],
      ],
      [
        '輪收掉後的 end-seed 清掉次數',
        [turnStart, twice, call(), turnEnd, seed, call(), result(), result()],
      ],
      [
        '接手帶過來那一輪清掉次數',
        [turnStart, twice, call(), seed, turnStart, call(), result(), result()],
      ],
      ['多收過一個之後，再一來一回', [twice, call(), call(), result(), result(), call(), result()]],
      [
        '下一則回覆換掉次數：前一步沒拿到結果',
        [
          turnStart,
          twice,
          call(),
          call(),
          turnEnd,
          turnStart,
          reply('c'),
          call(),
          result(),
          result(),
        ],
      ],
    ])('擋最後一個結果：%s', (_title, events) => {
      expect(rulesOf(...events)).toEqual(['tool-result-without-call']);
    });

    it('不是回覆的事件不換掉次數', () => {
      const usage = { type: 'model/usage', data: {} };
      expect(rulesOf(twice, call(), usage, call(), result(), result())).toEqual([]);
    });

    const notStarted = {
      type: 'tool/result',
      data: { callId: 'c', isError: true, error: { code: 'TOOL_NOT_STARTED' } },
    };

    it('「還沒開始」的合成結果不算多收：之後一來一回照收', () => {
      expect(rulesOf(twice, call(), call(), result(), notStarted, call(), result())).toEqual([]);
    });

    it('本體結果多收過一個之後，一來一回照擋，中間夾合成結果也一樣', () => {
      expect(
        rulesOf(twice, call(), call(), result(), result(), notStarted, call(), result()),
      ).toEqual(['tool-result-without-call']);
    });

    it('兩個 null id 的回覆照舊只收續接補寫的', () => {
      expect(rulesOf(reply(null, null), nullCall, nullCall, nullResult())).toEqual([
        'tool-result-without-call',
      ]);
    });

    it.each([
      [{ type: 'assistant/message', data: {} }],
      [{ type: 'assistant/message', data: { message: { data: { tool_calls: 3 } } } }],
      [{ type: 'assistant/message', data: { message: { data: { tool_calls: [null, 3] } } } }],
    ])('回覆形狀不對（%j）：不拋，照沒有那則回覆判', (broken) => {
      expect(rulesOf(broken, call(), result())).toEqual([]);
    });
  });

  it.each([[{ a: 1 }], [[1]], [undefined]])('callId 是 %j：不配對', (id) => {
    expect(rules(id, id)).toEqual(['tool-result-without-call']);
  });

  it('首字指到不存在的 model/start 報 model-call-unknown，指到開著的那次沒有違規', () => {
    const first = (modelCall: number) => ({ type: 'model/first-token', data: { modelCall } });
    expect(violationsOf([turnStart, modelStart, first(9)]).map((v) => v.rule)).toEqual([
      'model-call-unknown',
    ]);
    expect(violationsOf([turnStart, modelStart, first(1)])).toEqual([]);
  });

  it('modelCall 不是數字報 model-call-unknown', () => {
    expect(
      violationsOf([modelStart, { type: 'model/usage', data: { modelCall: '0' } }]).map(
        (v) => v.rule,
      ),
    ).toEqual(['model-call-unknown']);
  });
});

describe('請求快照與作廢嘗試的位置（格式 55，#2416）', () => {
  const system = { type: 'request/system', data: { system: '', reason: 'initial' } };
  const header = { type: 'request/header', data: { header: { config: {} }, reason: 'initial' } };
  const end = (outcome?: string, modelCall = 2) => ({
    type: 'model/end',
    data: { modelCall, ...(outcome === undefined ? {} : { outcome }) },
  });
  const turnEnd = (reason?: unknown) => ({
    type: 'turn/end',
    data: reason === undefined ? {} : { reason },
  });
  const attempt = (modelCall?: number) => ({
    type: 'assistant/attempt',
    data: { message: {}, ...(modelCall === undefined ? {} : { modelCall }) },
  });
  const rules = (events: Parameters<typeof violationsOf>[0]) =>
    violationsOf(events).map((v) => [v.seq, v.rule]);

  it('55 的形狀：快照 → model/start → … → 收工，沒有違規；同一次呼叫裡重送的快照落在 model/start 之後也收', () => {
    expect(
      rules([turnStart, system, header, modelStart, header, end(undefined, 3), turnEnd()]),
    ).toEqual([]);
  });

  it('快照之後等不到 model/start 就收工：報在快照上那一顆的 seq', () => {
    expect(rules([turnStart, system, header, turnEnd()])).toEqual([
      [3, 'request-without-model-start'],
    ]);
    expect(rules([turnStart, system, { type: 'turn/failed', data: { message: 'x' } }])).toEqual([
      [2, 'request-without-model-start'],
    ]);
  });

  it('被 interrupted 收掉的輪不檢「等不到 model/start」：行程在快照之後死掉', () => {
    expect(rules([turnStart, system, header, turnEnd({ kind: 'interrupted' })])).toEqual([]);
    // 別的收尾理由照檢。
    expect(
      rules([turnStart, system, turnEnd({ kind: 'aborted', cause: { kind: 'user' } })]),
    ).toEqual([[2, 'request-without-model-start']]);
  });

  it('輪外的快照：有輪的日誌報 request-outside-turn；從沒有輪的日誌（子代理）不報', () => {
    expect(rules([turnStart, turnEnd(), system, modelStart])).toEqual([
      [2, 'request-outside-turn'],
    ]);
    expect(rules([system, header, modelStart, end(undefined, 2)])).toEqual([]);
  });

  it('54 的形狀（帶 modelCall）：只檢它指得到 model/start，位置不管', () => {
    const legacy = (modelCall: number) => ({
      type: 'request/system',
      data: { system: '', reason: 'initial', modelCall },
    });
    expect(rules([turnStart, modelStart, legacy(1), end(undefined, 1), turnEnd()])).toEqual([]);
    expect(rules([turnStart, modelStart, legacy(7), end(undefined, 1), turnEnd()])).toEqual([
      [2, 'model-call-unknown'],
    ]);
  });

  it('帶過去的輪由下一顆 turn/start 接手：上一個行程留下的快照不算這一輪的', () => {
    expect(
      rules([
        turnStart,
        system,
        { type: 'session/end-seed', data: {} },
        turnStart,
        modelStart,
        end(undefined, 4),
        turnEnd(),
      ]),
    ).toEqual([]);
  });

  it('作廢的嘗試落在失敗收尾之後：error 與 aborted 都收；不帶 modelCall 的只檢在輪內', () => {
    expect(rules([turnStart, system, modelStart, end('error'), attempt(2), turnEnd()])).toEqual([]);
    expect(rules([turnStart, system, modelStart, end('aborted'), attempt(2), turnEnd()])).toEqual(
      [],
    );
    expect(rules([turnStart, attempt(), turnEnd()])).toEqual([]);
  });

  it('作廢的嘗試落在那次呼叫的起訖之內（新位置，K11 PR-C）：失敗收尾 error 與 aborted 都收', () => {
    expect(rules([turnStart, system, modelStart, attempt(2), end('error'), turnEnd()])).toEqual([]);
    expect(rules([turnStart, system, modelStart, attempt(2), end('aborted'), turnEnd()])).toEqual(
      [],
    );
  });

  it('新位置的反例：attempt 落在後來正常收尾的呼叫裡，在 model/end 報違規；已經正常收尾了才來的也報', () => {
    expect(rules([turnStart, system, modelStart, attempt(2), end(), turnEnd()])).toEqual([
      [4, 'attempt-before-failed-end'],
    ]);
    expect(rules([turnStart, system, modelStart, end(), attempt(2), turnEnd()])).toEqual([
      [4, 'attempt-before-failed-end'],
    ]);
  });

  it('指錯呼叫：attempt 指的呼叫後來正常收尾，真正失敗的是另一次，仍報違規', () => {
    // 呼叫 A（seq 2）、attempt 指 A，接著 A 正常收尾；B（seq 5）失敗。
    expect(
      rules([
        turnStart,
        system,
        modelStart,
        attempt(2),
        end(),
        modelStart,
        end('error', 5),
        turnEnd(),
      ]),
    ).toEqual([[4, 'attempt-before-failed-end']]);
  });

  it('作廢的嘗試落在輪外：attempt-outside-turn；指不到 model/start：model-call-unknown', () => {
    expect(rules([attempt()])).toEqual([[0, 'attempt-outside-turn']]);
    expect(rules([turnStart, attempt(9), turnEnd()])).toEqual([[1, 'model-call-unknown']]);
  });
});
