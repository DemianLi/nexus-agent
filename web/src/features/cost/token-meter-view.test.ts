import type { TokenMeterSpan } from '@nexus/wire';
import {
  TOKEN_METER_CALIBER,
  TOKEN_METER_PROJECTION,
  TOKEN_METER_VERSION,
  emptyConversation,
  reduceAll,
} from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { Script } from '@/test/conversation-frames';
import {
  meterLink,
  meterTurn,
  meterView,
  span,
  withMeter,
  withSubagentMeter,
} from '@/test/token-meter-fixtures';
import {
  call,
  digest,
  projectionFrame,
  turn,
  view,
  withTrajectory,
} from '@/test/trajectory-fixtures';
import {
  DERIVED_CALIBER,
  METER_END_LABEL,
  caliberOf,
  costSubagents,
  costTurnRows,
  distributionRows,
  revealableSeqs,
  sameTurnRow,
  spanRows,
  subagentTitles,
  tokenMeterOf,
  tokensWithSubagents,
} from '@/features/cost/token-meter-view';

const base = () => {
  const script = new Script();
  return { script, state: reduceAll(emptyConversation(), [script.running(), script.completed()]) };
};

describe('閘門：只認 key、版本、沒拋過、形狀對的用量投影', () => {
  it('合格的值讀得到', () => {
    const { script, state } = base();
    const meter = meterView({ turns: [meterTurn(0)] });
    expect(tokenMeterOf(withMeter(state, script, meter).projections)).toEqual(meter);
  });

  it.each([
    [
      '版本不認得',
      (s: Script) =>
        projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION + 1, meterView()),
    ],
    [
      '拋過（failed）',
      (s: Script) =>
        projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, null, { failed: true }),
    ],
    [
      '形狀不對：turns 不是陣列',
      (s: Script) =>
        projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, {
          ...meterView(),
          turns: 'x',
        }),
    ],
    [
      '形狀不對：session 缺格',
      (s: Script) =>
        projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, {
          ...meterView(),
          session: {},
        }),
    ],
    [
      '形狀不對：links 缺',
      (s: Script) =>
        projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, {
          ...meterView(),
          links: undefined,
        }),
    ],
    [
      '值是 null',
      (s: Script) => projectionFrame(s, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, null),
    ],
  ])('%s：當成沒有', (_label, frame) => {
    const { script, state } = base();
    expect(tokenMeterOf(reduceAll(state, [frame(script)]).projections)).toBeUndefined();
  });

  it('沒有任何投影：沒有', () => {
    expect(tokenMeterOf(base().state.projections)).toBeUndefined();
  });
});

const byField = (rows: ReturnType<typeof spanRows>) =>
  Object.fromEntries(rows.map(([field, , value]) => [field, value]));

describe('spanRows：點開看到的列', () => {
  const four = (over: Partial<TokenMeterSpan> = {}) =>
    span({
      steps: 2,
      inputTokens: 1_000,
      uncachedInputTokens: 200,
      cacheReadTokens: 700,
      cacheWriteTokens: 100,
      outputTokens: 50,
      totalTokens: 1_050,
      ...over,
    });

  it('輸入、快取讀、快取寫、輸出、命中率永遠列；耗時、次數、殘差、合計都不列', () => {
    expect(spanRows(four()).map(([f, l, v]) => [f, l, v])).toEqual([
      ['uncachedInputTokens', '輸入', '200 token'],
      ['cacheReadTokens', '快取讀', '700 token'],
      ['cacheWriteTokens', '快取寫', '100 token'],
      ['outputTokens', '輸出', '50 token'],
      ['cacheHitRate', '快取命中率', '70.0%'],
    ]);
    const busy = meterTurn(0, {
      retries: 2,
      retryWaitMs: 1,
      waitMs: 1,
      toolCalls: 3,
      toolErrors: 1,
      failedSteps: 1,
      summaries: 1,
      summariesUnknown: 1,
      unaccountedMs: -5,
      tokensProven: true,
    });
    expect(spanRows(busy).map(([f]) => f)).toEqual([
      'inputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'outputTokens',
      'cacheHitRate',
    ]);
  });

  it('沒用量的呼叫、失敗或中止的 token、生摘要的 token 不是 0 才列', () => {
    const rows = byField(
      spanRows(
        four({
          unknownSteps: 1,
          failedInputTokens: 30,
          failedOutputTokens: 3,
          failedCacheReadTokens: 4,
          failedCacheWriteTokens: 0,
          summaryInputTokens: 900,
          summaryOutputTokens: 90,
          summaryCacheReadTokens: 5,
        }),
      ),
    );
    expect(rows.unknownSteps).toBe('1 次');
    expect(rows.failedInputTokens).toBe('30 token');
    expect(rows.failedOutputTokens).toBe('3 token');
    expect(rows.failedCacheReadTokens).toBe('4 token');
    expect(rows).not.toHaveProperty('failedCacheWriteTokens');
    expect(rows.summaryInputTokens).toBe('900 token');
    expect(rows.summaryOutputTokens).toBe('90 token');
    expect(rows.summaryCacheReadTokens).toBe('5 token');
    expect(rows.summaryCacheWriteTokens).toBe('沒記');
    expect(rows.uncachedInputTokens).toBe('200 token（下限）');
  });

  it('快取沒報寫「沒記」，不是 0；只報一桶命中率也沒記', () => {
    const none = byField(
      spanRows(four({ cacheReadTokens: undefined, cacheWriteTokens: undefined })),
    );
    expect(none.cacheReadTokens).toBe('沒記');
    expect(none.cacheWriteTokens).toBe('沒記');
    expect(none.cacheHitRate).toBe('沒記');
    expect(byField(spanRows(four({ cacheWriteTokens: undefined }))).cacheHitRate).toBe('沒記');
    expect(
      byField(spanRows(four({ cacheReadTokens: 0, cacheWriteTokens: 300 }))).cacheHitRate,
    ).toBe('0.0%');
  });

  it('span 的 inputTokens 改成只算未快取：畫面逐格不變（#724）', () => {
    expect(spanRows(four({ inputTokens: 200 }))).toEqual(spanRows(four({ inputTokens: 1_000 })));
  });

  it('畫得出來的每一格都有口徑句，衍生口徑的鍵不跟投影的撞', () => {
    const everything = four({
      unknownSteps: 1,
      failedInputTokens: 1,
      failedOutputTokens: 1,
      failedCacheReadTokens: 1,
      failedCacheWriteTokens: 1,
      summaryInputTokens: 1,
      summaryOutputTokens: 1,
      summaryCacheReadTokens: 1,
      summaryCacheWriteTokens: 1,
    });
    for (const [field] of spanRows(everything))
      expect(caliberOf(field), field).toBeTypeOf('string');
    for (const key of Object.keys(DERIVED_CALIBER))
      expect(TOKEN_METER_CALIBER[key]).toBeUndefined();
  });

  it('合計的口徑講明舊 server 的輸入已含快取讀取', () => {
    expect(DERIVED_CALIBER.tokensTotal).toContain('舊 server');
    expect(caliberOf('subagentTokens')).toContain('伺服器版本較舊');
  });
});

describe('依模型、依工具與收尾字樣', () => {
  it('收尾方式多一格「停在核准點」，其餘沿用軌跡的字', () => {
    expect(METER_END_LABEL.paused).toBe('停在核准點');
    expect(METER_END_LABEL.completed).toBe('完成');
    expect(METER_END_LABEL.interrupted).toBe('意外中斷');
    expect(METER_END_LABEL.blocked).toBe('已擋下（會話已封存）');
    expect(METER_END_LABEL['max-turns']).toBe('超過步數上限，已停止');
  });

  it('依模型、依工具：缺快照的模型寫明不明，超過名額的併成「其他」', () => {
    const { models, tools } = distributionRows(
      span({
        models: [
          { model: 'm-a', steps: 2, inputTokens: 1000, outputTokens: 10 },
          { model: null, steps: 1, inputTokens: 5, outputTokens: 1 },
        ],
        modelsOther: { steps: 3, inputTokens: 7, outputTokens: 1 },
        tools: [{ name: 'ls', calls: 4, errors: 1 }],
        toolsOther: { calls: 2, errors: 0 },
      }),
    );
    expect(models.map(([label]) => label)).toEqual([
      'm-a',
      '（沒有請求快照，模型不明）',
      '其他模型',
    ]);
    expect(models[0]?.[1]).toBe('2 次・輸入 1,000／輸出 10');
    expect(tools).toEqual([
      ['讀取', '4 次（1 次失敗）'],
      ['其他工具', '2 次'],
    ]);
  });
});

describe('逐輪的列', () => {
  const none = new Map<number, string>();

  it('由新到舊；標題是那句話，拿不到就是種類加時刻；不認得的起因原樣顯示', () => {
    const meter = meterView({
      turns: [
        meterTurn(0, { seq: 5 }),
        meterTurn(1, { seq: 105, kind: 'goal' }),
        meterTurn(2, { seq: 205, kind: 'x-new' }),
      ],
    });
    const rows = costTurnRows(meter, new Set([5, 205]), new Map([[5, '查一下']]));
    expect(rows.map((row) => [row.key, row.number, row.revealable])).toEqual([
      ['turn-205', 3, true],
      ['turn-105', 2, false],
      ['turn-5', 1, true],
    ]);
    expect(rows[2]!.title).toBe('查一下');
    expect(rows[1]!.title).toMatch(/^目標排的輪\u3000\d\d:\d\d:\d\d$/u);
    expect(rows[0]!.title).toMatch(/^x-new\u3000/u);
  });

  it('進行中與沒有正常完成才寫狀態；長度相對最多的那一輪', () => {
    const open = { ...meterTurn(0), end: undefined };
    const rows = costTurnRows(
      meterView({
        turns: [
          open,
          meterTurn(1, { end: 'paused', inputTokens: 240, outputTokens: 0 }),
          meterTurn(2),
        ],
      }),
      new Set(),
      none,
    );
    expect(rows.map((row) => row.status)).toEqual([undefined, '停在核准點', '進行中']);
    expect(rows.map((row) => row.width)).toEqual([0.5, 1, 0.5]);
  });

  it('列只放原始值：同內容的全新 view 每列 sameTurnRow 成立；標題、百分比、內容變了就不成立', () => {
    const meter = meterView({ turns: [meterTurn(0), meterTurn(1)] });
    const first = costTurnRows(meter, new Set([0]), none);
    const second = costTurnRows(structuredClone(meter), new Set([0]), none);
    first.forEach((row, i) => expect(sameTurnRow(row, second[i]!)).toBe(true));
    const titled = costTurnRows(meter, new Set([0]), new Map([[0, '那句話']]));
    expect(sameTurnRow(first[1]!, titled[1]!)).toBe(false);
    expect(sameTurnRow(first[0]!, titled[0]!)).toBe(true);
    const grown = costTurnRows(
      meterView({ turns: [meterTurn(0), meterTurn(1, { inputTokens: 101 })] }),
      new Set([0]),
      none,
    );
    // 別輪變大，這一輪的百分比與長度也跟著變。
    expect(sameTurnRow(first[1]!, grown[1]!)).toBe(false);
    expect(sameTurnRow(first[1]!, costTurnRows(meter, new Set(), none)[1]!)).toBe(false);
    // 只有輪外變大：這兩輪的字與長度都沒變，百分比變了。
    const outsideGrew = costTurnRows(
      meterView({ turns: [meterTurn(0), meterTurn(1)], outside: span({ inputTokens: 900 }) }),
      new Set([0]),
      none,
    );
    expect(sameTurnRow(first[1]!, outsideGrew[1]!)).toBe(false);
  });
});

describe('觀測分頁能定位到哪些輪', () => {
  it('軌跡的 turns 與 digests 都算；沒有軌跡就是空的', () => {
    const { script, state } = base();
    expect([...revealableSeqs(state)]).toEqual([]);
    const withView = withTrajectory(
      state,
      script,
      view([turn(5, { calls: [call(1)] })], { digests: [digest(1), digest(2)] }),
    );
    expect([...revealableSeqs(withView)].sort((a, b) => a - b)).toEqual([100, 200, 500]);
  });
});

describe('子代理：從 root 的 links 接回 subagentProjections', () => {
  it('每個 link 各自過閘門；投影還沒到的是 undefined，不是 0', () => {
    const { script, state } = base();
    const root = meterView({
      links: [
        meterLink('bg-1', { turn: 0 }),
        meterLink('fg-1', { mode: 'one-shot', turn: 0 }),
        meterLink('late'),
      ],
    });
    let next = withMeter(state, script, root);
    next = withSubagentMeter(next, script, 'bg-1', meterView({ turns: [meterTurn(0)] }));
    next = withSubagentMeter(
      next,
      script,
      'fg-1',
      meterView({ outside: span({ steps: 2, inputTokens: 50 }) }),
    );
    const rootView = tokenMeterOf(next.projections)!;
    const subagents = costSubagents(next, rootView);
    expect(subagents.map((s) => [s.runId, s.mode, s.turn, s.view === undefined])).toEqual([
      ['bg-1', 'continuable', 0, false],
      ['fg-1', 'one-shot', 0, false],
      ['late', 'continuable', undefined, true],
    ]);
    // 前景的 turns 是空的，數字全在 outside，session 仍是對的。
    expect(subagents[1]?.view?.session.inputTokens).toBe(50);
  });

  it('子代理那一格壞掉（版本不認得）只影響它自己', () => {
    const { script, state } = base();
    let next = withMeter(state, script, meterView({ links: [meterLink('a'), meterLink('b')] }));
    next = reduceAll(next, [
      projectionFrame(script, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION + 1, meterView(), {
        session: 'a',
      }),
    ]);
    next = withSubagentMeter(next, script, 'b', meterView({ outside: span({ steps: 1 }) }));
    const subagents = costSubagents(next, tokenMeterOf(next.projections)!);
    expect(subagents.map((s) => s.view === undefined)).toEqual([true, false]);
  });

  it('含子代理的 token 只加 token；有一個沒數字、有呼叫沒報、有更早的沒列出，都是下限', () => {
    const root = meterView({ outside: span({ inputTokens: 100, outputTokens: 10 }), links: [] });
    const some = (input: number, unknown = 0) => ({
      runId: `r${input}`,
      callId: `c${input}`,
      mode: 'continuable' as const,
      turn: undefined,
      view: meterView({
        outside: span({ inputTokens: input, outputTokens: 1, unknownSteps: unknown }),
      }),
    });
    expect(tokensWithSubagents(root, [some(50), some(5)])).toEqual({
      total: 167,
      complete: true,
    });
    expect(tokensWithSubagents(root, [some(50, 1)]).complete).toBe(false);
    const pending = {
      runId: 'p',
      callId: 'cp',
      mode: 'continuable' as const,
      turn: undefined,
      view: undefined,
    };
    expect(tokensWithSubagents(root, [some(50), pending])).toMatchObject({
      total: 161,
      complete: false,
    });
    expect(tokensWithSubagents({ ...root, linksOmitted: 2 }, [some(50)]).complete).toBe(false);
    expect(
      tokensWithSubagents(meterView({ outside: span({ unknownSteps: 1 }) }), []).complete,
    ).toBe(false);
  });

  it('四桶：各自四項相加，不讀 inputTokens；有快取桶沒記就是下限', () => {
    const four = (inputTokens: number, over: Partial<TokenMeterSpan> = {}) =>
      span({
        inputTokens,
        uncachedInputTokens: 20,
        cacheReadTokens: 70,
        cacheWriteTokens: 10,
        outputTokens: 5,
        ...over,
      });
    const sub = (id: string, outside: TokenMeterSpan) => ({
      runId: id,
      callId: `c-${id}`,
      mode: 'continuable' as const,
      turn: undefined,
      view: meterView({ outside }),
    });
    const root = (inputTokens: number) => meterView({ outside: four(inputTokens), links: [] });
    // root 105、子代理 105：inputTokens 是完整 prompt 或只算未快取，合計都一樣。
    expect(tokensWithSubagents(root(100), [sub('a', four(100))])).toEqual({
      total: 210,
      complete: true,
    });
    expect(tokensWithSubagents(root(20), [sub('a', four(20))])).toEqual({
      total: 210,
      complete: true,
    });
    expect(
      tokensWithSubagents(root(100), [sub('a', four(100, { cacheWriteTokens: undefined }))])
        .complete,
    ).toBe(false);
  });
});

describe('子代理叫什麼', () => {
  const entries = (...calls: [callId: string, input: string, name?: string][]) => {
    const script = new Script();
    return reduceAll(emptyConversation(), [
      script.running(),
      ...calls.flatMap(([callId, input, name]) => [
        script.started(callId, name ?? 'subagent', JSON.parse(input) as Record<string, unknown>),
        script.finished(callId, '好'),
      ]),
      script.completed(),
    ]).entries;
  };
  const sub = (runId: string, callId: string, mode: 'one-shot' | 'continuable') => ({
    runId,
    callId,
    mode,
    turn: undefined,
    view: undefined,
  });

  it('背景的用 meta 帶的名字；前景的讀派它那顆呼叫的 subagent_type；都沒有就各自的退路，不編名字', () => {
    const all = entries(
      ['fg', '{"subagent_type":"researcher","description":"x"}'],
      ['fg2', '{"description":"沒給型別"}'],
      ['bad', '{}'],
    ).map((entry) =>
      entry.kind === 'tool' && entry.callId === 'bad' ? { ...entry, input: 'not json' } : entry,
    );
    const titles = subagentTitles(
      all,
      [
        sub('bg-1', 'c-bg', 'continuable'),
        sub('fg-1', 'fg', 'one-shot'),
        sub('fg-2', 'fg2', 'one-shot'),
        sub('fg-3', 'bad', 'one-shot'),
        sub('gone', 'unloaded', 'continuable'),
      ],
      new Map([['bg-1', 'writer']]),
    );
    expect([...titles]).toEqual([
      ['bg-1', 'writer'],
      ['fg-1', 'researcher'],
      ['fg-2', '子代理'],
      ['fg-3', '子代理'],
      ['gone', '背景子代理'],
    ]);
  });

  it('不是委派工具的呼叫就算 callId 對得上也不讀', () => {
    const titles = subagentTitles(
      entries(['x', '{"subagent_type":"sneaky"}', 'read_file']),
      [sub('r', 'x', 'one-shot')],
      new Map(),
    );
    expect(titles.get('r')).toBe('子代理');
  });
});

describe('失敗、生摘要、依模型也列三桶（#724）', () => {
  const fieldsOf = (rows: ReturnType<typeof spanRows>) =>
    Object.fromEntries(rows.map(([f, , v]) => [f, v]));
  const base = {
    steps: 3,
    failedSteps: 1,
    uncachedInputTokens: 200,
    inputTokens: 200,
    outputTokens: 20,
  };

  it('失敗的輸入是未快取的，快取讀寫各一格；缺席寫「沒記」，不是 0', () => {
    const rows = spanRows(
      span({
        ...base,
        failedInputTokens: 30,
        failedOutputTokens: 3,
        failedCacheReadTokens: 70,
      }),
    );
    expect(rows.find(([f]) => f === 'failedInputTokens')?.[1]).toBe(
      '其中失敗或中止的輸入（未快取）',
    );
    const byField = fieldsOf(rows);
    expect(byField.failedInputTokens).toBe('30 token');
    expect(byField.failedCacheReadTokens).toBe('70 token');
    expect(byField.failedCacheWriteTokens).toBe('沒記');
    expect(byField.failedOutputTokens).toBe('3 token');
  });

  it('失敗的呼叫全走快取（未快取是 0）也畫出來；沒有失敗就一格都不畫', () => {
    const cachedOnly = fieldsOf(
      spanRows(span({ ...base, failedCacheReadTokens: 500, failedCacheWriteTokens: 0 })),
    );
    expect(cachedOnly).not.toHaveProperty('failedInputTokens');
    expect(cachedOnly.failedCacheReadTokens).toBe('500 token');
    expect(cachedOnly).not.toHaveProperty('failedCacheWriteTokens');
    const none = spanRows(span(base)).map(([f]) => f);
    expect(none.some((f) => f.startsWith('failed') && f !== 'failedSteps')).toBe(false);
  });

  it('生摘要另列：未快取、快取讀、快取寫、輸出；沒報的快取格寫「沒記」', () => {
    const byField = fieldsOf(
      spanRows(
        span({
          ...base,
          summaries: 2,
          summaryInputTokens: 40,
          summaryOutputTokens: 9,
          summaryCacheReadTokens: 800,
        }),
      ),
    );
    expect(byField.summaryInputTokens).toBe('40 token');
    expect(byField.summaryCacheReadTokens).toBe('800 token');
    expect(byField.summaryCacheWriteTokens).toBe('沒記');
    expect(byField.summaryOutputTokens).toBe('9 token');
  });

  it('生摘要的快取讀沒報、寫有報：各自判斷，讀畫「沒記」、寫畫數字', () => {
    const byField = fieldsOf(
      spanRows(span({ ...base, summaries: 1, summaryInputTokens: 4, summaryCacheWriteTokens: 12 })),
    );
    expect(byField.summaryCacheReadTokens).toBe('沒記');
    expect(byField.summaryCacheWriteTokens).toBe('12 token');
  });

  it('舊 server（沒有未快取那一格）：失敗與摘要照舊，不畫快取兩格', () => {
    const rows = spanRows(
      span({
        steps: 2,
        inputTokens: 400,
        failedInputTokens: 30,
        failedOutputTokens: 3,
        summaries: 1,
        summaryInputTokens: 900,
        summaryOutputTokens: 90,
        failedCacheReadTokens: 5,
      }),
    );
    const fields = rows.map(([f]) => f);
    expect(fields).not.toContain('failedCacheReadTokens');
    expect(fields).not.toContain('summaryCacheReadTokens');
    expect(rows.find(([f]) => f === 'failedInputTokens')?.[1]).toBe('其中失敗或中止的輸入');
  });

  it('依模型的列：新 server 列出快取讀寫（缺席寫「沒記」），其他模型同；舊 server 照舊', () => {
    const { models } = distributionRows(
      span({
        uncachedInputTokens: 10,
        models: [
          {
            model: 'm-a',
            steps: 2,
            inputTokens: 1000,
            outputTokens: 10,
            cacheReadTokens: 7000,
            cacheWriteTokens: 0,
          },
          { model: 'm-b', steps: 1, inputTokens: 5, outputTokens: 1, cacheReadTokens: 3 },
        ],
        modelsOther: { steps: 3, inputTokens: 7, outputTokens: 1 },
      }),
    );
    expect(models.map(([, text]) => text)).toEqual([
      '2 次・輸入 1,000／快取讀 7,000／快取寫 0／輸出 10',
      '1 次・輸入 5／快取讀 3／快取寫 沒記／輸出 1',
      '3 次・輸入 7／快取讀 沒記／快取寫 沒記／輸出 1',
    ]);
    const legacy = distributionRows(
      span({ models: [{ model: 'm-a', steps: 2, inputTokens: 1000, outputTokens: 10 }] }),
    );
    expect(legacy.models[0]?.[1]).toBe('2 次・輸入 1,000／輸出 10');
  });

  it('合計的口徑講明舊 server 的輸入已含快取讀取', () => {
    expect(DERIVED_CALIBER.tokensTotal).toContain('舊 server');
  });
});
