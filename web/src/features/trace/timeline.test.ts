import { emptyConversation, reduceAll } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { toolTitle } from '@/features/tool';
import { Script } from '@/test/conversation-frames';
import {
  call,
  decision,
  digest,
  tool,
  turn,
  view,
  withTrajectory,
} from '@/test/trajectory-fixtures';

import {
  APPROVAL_LANE_LABEL,
  MODEL_LANE_LABEL,
  TOOL_LANE_LABEL,
  type TimelineSpan,
  coveredMs,
  laneSecondsText,
  packLanes,
  placeSpan,
  sameSpans,
  timelineAxis,
  timelineSpans,
} from './timeline';
import { traceModel } from './view';

const T = 1_700_000_000_000;

function toolSpan(key: string, name: string, start: number, end?: number): TimelineSpan {
  return {
    key,
    kind: 'tool',
    name,
    start,
    ...(end === undefined ? {} : { end }),
    rowKey: key,
  };
}

const laneOf = (lanes: ReturnType<typeof packLanes>) =>
  lanes.map((lane) => [lane.label, lane.layers.map((layer) => layer.map((span) => span.key))]);

describe('packLanes：一類一組、重疊疊層', () => {
  it('不同工具同一類；不重疊（含頭尾相接）的同一層', () => {
    const lanes = packLanes([
      toolSpan('a', 'ls', T, T + 100),
      toolSpan('b', 'grep', T + 100, T + 200),
      toolSpan('c', 'ls', T + 300, T + 400),
    ]);
    expect(laneOf(lanes)).toEqual([[TOOL_LANE_LABEL, [['a', 'b', 'c']]]]);
  });

  it('重疊的另開一層；空出來之後下一段放回第一層放得下的', () => {
    const lanes = packLanes([
      toolSpan('a', 'ls', T, T + 300),
      toolSpan('b', 'ls', T + 100, T + 200),
      toolSpan('c', 'grep', T + 150, T + 400),
      toolSpan('d', 'ls', T + 250, T + 500),
    ]);
    expect(laneOf(lanes)).toEqual([[TOOL_LANE_LABEL, [['a'], ['b', 'd'], ['c']]]]);
  });

  it('還沒收的段一直佔著那一層', () => {
    const lanes = packLanes([toolSpan('a', 'ls', T), toolSpan('b', 'ls', T + 5_000, T + 6_000)]);
    expect(laneOf(lanes)).toEqual([[TOOL_LANE_LABEL, [['a'], ['b']]]]);
  });

  it('沒有段的類不出現', () => {
    expect(packLanes([])).toEqual([]);
  });

  it('泳道順序是模型、核准等待、工具；重試前的等待跟模型呼叫同一類', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          calls: [
            call(5, {
              time: T,
              endTime: T + 1_000,
              retries: [
                {
                  seq: 6,
                  time: T + 1_000,
                  retryId: 'r',
                  retry: 1,
                  maxRetries: 3,
                  code: 'SERVER',
                  waitedMs: 500,
                },
              ],
              tools: [tool('c1', { name: 'edit_file', time: T + 3_000, endTime: T + 3_100 })],
            }),
            call(9, { time: T + 1_500, endTime: T + 2_000 }),
          ],
          decisions: [
            decision('interrupt', 7, {
              approval: {
                tool: 'edit_file',
                callId: 'c1',
                outcome: 'allowed-once',
                decidedAt: T + 2_900,
              },
            }),
          ],
        }),
      },
    ]);
    const lanes = packLanes(spans);
    expect(laneOf(lanes)).toEqual([
      [MODEL_LANE_LABEL, [['call-5', 'retry-5-1', 'call-9']]],
      [APPROVAL_LANE_LABEL, [['approval-7']]],
      [TOOL_LANE_LABEL, [['tool-c1']]],
    ]);
  });
});

describe('timelineSpans：段', () => {
  it('核准與執行的時刻顛倒（工具比決定早一點開跑）：核准等待只畫到工具開跑，兩段不重疊', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          calls: [
            call(5, {
              tools: [tool('c1', { name: 'edit_file', time: T + 2_000, endTime: T + 2_500 })],
            }),
          ],
          decisions: [
            decision('interrupt', 1_000, {
              approval: {
                tool: 'edit_file',
                callId: 'c1',
                outcome: 'allowed-once',
                decidedAt: T + 2_010,
              },
            }),
          ],
        }),
      },
    ]);
    const approval = spans.find((span) => span.kind === 'approval')!;
    const run = spans.find((span) => span.key === 'tool-c1')!;
    expect(approval).toMatchObject({ start: T + 1_000, end: T + 2_000, name: '等核准 編輯檔案' });
    expect(approval.end).toBeLessThanOrEqual(run.start);
    expect(approval.rowKey).toBe('signal-1000');
  });

  it('核准問出的時刻比工具開跑還晚：起點收到工具開跑，不畫成負長度', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          calls: [call(5, { tools: [tool('c1', { time: T + 500, endTime: T + 900 })] })],
          decisions: [
            decision('interrupt', 1_000, {
              approval: { tool: 'ls', callId: 'c1', outcome: 'allowed-once', decidedAt: T + 1_200 },
            }),
          ],
        }),
      },
    ]);
    const approval = spans.find((span) => span.kind === 'approval')!;
    expect(approval).toMatchObject({ start: T + 500, end: T + 500 });
  });

  it('未決的核准沒有 end；問答的中斷（沒有 approval）不畫', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          decisions: [
            decision('interrupt', 1_000, { approval: { tool: 'edit_file' } }),
            decision('interrupt', 1_100, {}),
          ],
        }),
      },
    ]);
    expect(spans).toEqual([
      {
        key: 'approval-1000',
        kind: 'approval',
        name: '等核准 編輯檔案',
        start: T + 1_000,
        rowKey: 'signal-1000',
      },
    ]);
  });

  it('失敗與中止的模型呼叫是不同的段種；進行中的呼叫與工具沒有 end', () => {
    const spans = timelineSpans([
      {
        firstCall: 3,
        turn: turn(0, {
          calls: [
            call(5, { outcome: 'error' }),
            call(6, { outcome: 'aborted' }),
            call(7, {
              endTime: undefined,
              durationMs: undefined,
              tools: [tool('c1', { status: 'running', endTime: undefined, durationMs: undefined })],
            }),
          ],
          looseTools: [tool('c9', { status: 'error', name: 'bash' })],
        }),
      },
    ]);
    expect(spans.map((span) => [span.key, span.kind, span.name, span.end === undefined])).toEqual([
      ['call-5', 'call-error', '模型呼叫 #3', false],
      ['call-6', 'call-aborted', '模型呼叫 #4', false],
      ['call-7', 'call', '模型呼叫 #5', true],
      ['tool-c1', 'tool', '讀取', true],
      ['tool-c9', 'tool-error', '工具', false],
    ]);
    expect(spans.find((span) => span.key === 'tool-c1')!.fallbackRowKey).toBe('call-7');
    expect(spans.find((span) => span.key === 'tool-c9')!.fallbackRowKey).toBeUndefined();
  });

  it('工具沒有收尾時刻但有耗時：end 用開始加耗時；收了卻兩個都沒有：畫成一個點', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          looseTools: [
            tool('a', { time: T, endTime: undefined, durationMs: 70 }),
            tool('b', { time: T, endTime: undefined, durationMs: undefined }),
          ],
        }),
      },
    ]);
    expect(spans.map((span) => span.end)).toEqual([T + 70, T]);
  });

  it('還沒開始等的重試沒有 end', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          calls: [
            call(5, {
              retries: [
                { seq: 6, time: T + 10, retryId: 'r', retry: 2, maxRetries: 3, code: 'RATE_LIMIT' },
              ],
            }),
          ],
        }),
      },
    ]);
    expect(spans[1]).toEqual({
      key: 'retry-5-2',
      kind: 'retry-wait',
      name: '重試 2/3 前的等待',
      start: T + 10,
      rowKey: 'call-5',
    });
  });
});

describe('timelineAxis／placeSpan：軸與位置', () => {
  const spans = [toolSpan('a', 'ls', T + 100, T + 300), toolSpan('b', 'grep', T + 200)];

  it('進行中的輪畫到現在；還沒收的段畫到軸尾', () => {
    const axis = timelineAxis(spans, { time: T, running: true }, T + 1_000);
    expect(axis).toEqual({ start: T, end: T + 1_000 });
    const open = placeSpan(spans[1]!, axis);
    expect(open).toMatchObject({ open: true, end: T + 1_000, left: 0.2, width: 0.8 });
    const closed = placeSpan(spans[0]!, axis);
    expect(closed).toMatchObject({ open: false, left: 0.1, width: 0.2 });
  });

  it('進行中但還沒有 server 時鐘：畫到已知的最後一個時刻；時鐘比已知的還早也不往回縮', () => {
    expect(timelineAxis(spans, { time: T, running: true }, undefined).end).toBe(T + 300);
    expect(timelineAxis(spans, { time: T, running: true }, T + 50).end).toBe(T + 300);
  });

  it('收尾的輪畫到輪尾，不跟著現在走；未決的段畫到輪尾', () => {
    const axis = timelineAxis(spans, { time: T, endTime: T + 500, running: false }, T + 9_000);
    expect(axis.end).toBe(T + 500);
    expect(placeSpan(spans[1]!, axis)).toMatchObject({ open: true, end: T + 500 });
  });

  it('同一份段、不同的陣列：sameSpans 認得；改一欄就不同', () => {
    expect(
      sameSpans(
        spans,
        spans.map((span) => ({ ...span })),
      ),
    ).toBe(true);
    expect(sameSpans(spans, [spans[0]!, { ...spans[1]!, end: T + 400 }])).toBe(false);
    expect(sameSpans(spans, [spans[0]!])).toBe(false);
  });
});

describe('traceModel：每組帶時間線', () => {
  it('細節已載入的輪帶段；只有摘要的輪不帶', () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '第一輪'),
      ...script.ai('a', { text: '第一輪的回覆' }),
      script.completed(),
      script.running(),
      ...script.human('inbox:r2', '第二輪'),
      ...script.ai('b', { text: '第二輪的回覆' }),
      script.completed(),
    ]);
    const trajectory = view([turn(4, { calls: [call(40)] })], {
      digests: [digest(1), digest(2), digest(3)],
    });
    const pulled = new Map([
      [200, { turn: turn(2, { calls: [call(20)] }), final: true, through: 9 }],
    ]);
    const model = traceModel(withTrajectory(state, script, trajectory), pulled);
    const structured = model.turns.filter((t) => !t.legacy);
    expect(structured.map((t) => [t.seq, t.summaryOnly === true, t.timeline?.length])).toEqual([
      [200, false, 1],
      [300, true, undefined],
      [400, false, 1],
    ]);
  });

  it('續接輪併進同一組：時間線有兩段的呼叫，編號接續', () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '第一輪'),
      ...script.ai('a', { text: '回覆' }),
      script.completed(),
    ]);
    const trajectory = view([
      turn(1, { calls: [call(10), call(11)] }),
      turn(2, { kind: 'resume', logical: false, calls: [call(20)] }),
    ]);
    const model = traceModel(withTrajectory(state, script, trajectory));
    const group = model.turns.find((t) => !t.legacy && t.timeline !== undefined)!;
    expect(group.timeline!.map((span) => span.name)).toEqual([
      '模型呼叫 #1',
      '模型呼叫 #2',
      '模型呼叫 #3',
    ]);
  });
});

describe('timelineSpans：起訖的來源', () => {
  const one = (t: ReturnType<typeof turn>) => timelineSpans([{ firstCall: 1, turn: t }]);

  it('工具有收尾時刻就用它，不用開始加耗時', () => {
    const spans = one(
      turn(0, { looseTools: [tool('a', { time: T, endTime: T + 90, durationMs: 70 })] }),
    );
    expect(spans[0]!.end).toBe(T + 90);
  });

  it('等過的重試：end 是開始加實際等的時間', () => {
    const spans = one(
      turn(0, {
        calls: [
          call(5, {
            retries: [
              {
                seq: 6,
                time: T + 10,
                retryId: 'r',
                retry: 1,
                maxRetries: 3,
                code: 'RATE_LIMIT',
                waitedMs: 40,
              },
            ],
          }),
        ],
      }),
    );
    expect(spans[1]).toMatchObject({ start: T + 10, end: T + 50 });
  });

  it('核准在工具開跑之前就決定了：畫到決定的時刻', () => {
    const spans = one(
      turn(0, {
        calls: [call(5, { tools: [tool('c1', { time: T + 2_000, endTime: T + 2_500 })] })],
        decisions: [
          decision('interrupt', 1_000, {
            approval: { tool: 'ls', callId: 'c1', outcome: 'allowed-once', decidedAt: T + 1_500 },
          }),
        ],
      }),
    );
    expect(spans.find((span) => span.kind === 'approval')).toMatchObject({
      start: T + 1_000,
      end: T + 1_500,
    });
  });

  it('被問的工具不在這一輪（沒有它的段）：畫到決定的時刻', () => {
    const spans = one(
      turn(0, {
        decisions: [
          decision('interrupt', 1_000, {
            approval: { tool: 'ls', callId: 'gone', outcome: 'rejected', decidedAt: T + 1_300 },
          }),
        ],
      }),
    );
    expect(spans[0]).toMatchObject({ kind: 'approval', start: T + 1_000, end: T + 1_300 });
  });

  it('記了決定時刻、沒記結局：算決定過，工具照畫', () => {
    const spans = one(
      turn(0, {
        calls: [call(5, { tools: [tool('c1', { time: T + 2_000, endTime: T + 2_500 })] })],
        decisions: [
          decision('interrupt', 1_000, {
            approval: { tool: 'ls', callId: 'c1', decidedAt: T + 1_500 },
          }),
        ],
      }),
    );
    expect(spans.map((span) => span.key)).toContain('tool-c1');
  });

  it('有結局但沒記決定時刻、被問的工具已經開跑：畫到工具開跑', () => {
    const spans = one(
      turn(0, {
        calls: [call(5, { tools: [tool('c1', { time: T + 2_000, endTime: T + 2_500 })] })],
        decisions: [
          decision('interrupt', 1_000, {
            approval: { tool: 'ls', callId: 'c1', outcome: 'allowed-once' },
          }),
        ],
      }),
    );
    expect(spans.find((span) => span.kind === 'approval')).toMatchObject({
      start: T + 1_000,
      end: T + 2_000,
    });
    expect(spans.map((span) => span.key)).toContain('tool-c1');
  });
});

describe('timelineAxis：已知的最後一個時刻', () => {
  it('還沒收的段開得比別的段收得晚：軸至少畫到它開始', () => {
    const spans = [toolSpan('a', 'ls', T + 100, T + 300), toolSpan('b', 'grep', T + 700)];
    expect(timelineAxis(spans, { time: T, running: true }, undefined).end).toBe(T + 700);
  });

  it('收尾的輪沒有輪尾：畫到已知的最後一個時刻', () => {
    const spans = [toolSpan('a', 'ls', T + 100, T + 300)];
    expect(timelineAxis(spans, { time: T, running: false }, T + 9_000).end).toBe(T + 300);
  });
});

describe('sameSpans：逐欄比', () => {
  const base: TimelineSpan = {
    key: 'tool-a',
    kind: 'tool',
    name: 'ls',
    start: T,
    end: T + 10,
    rowKey: 'tool-a',
    fallbackRowKey: 'call-1',
  };
  it.each([
    ['key', { key: 'tool-b' }],
    ['kind', { kind: 'tool-error' }],
    ['name', { name: 'grep' }],
    ['start', { start: T + 1 }],
    ['end', { end: T + 11 }],
    ['rowKey', { rowKey: 'tool-b' }],
    ['fallbackRowKey', { fallbackRowKey: 'call-2' }],
  ] as const)('%s 不同就不同', (_field, change) => {
    expect(sameSpans([base], [{ ...base, ...change }])).toBe(false);
  });

  it('後一組比較長、前面都一樣：不同', () => {
    expect(sameSpans([base], [base, { ...base, key: 'tool-b' }])).toBe(false);
  });
});

describe('coveredMs：長條實際蓋住的時間', () => {
  const axis = { start: T, end: T + 20_000 };
  const ms = (...list: TimelineSpan[]) =>
    coveredMs(
      list.map((span) => placeSpan(span, axis)),
      axis,
    );
  const at = (from: number, to?: number) => toolSpan(`${from}-${to}`, 'ls', T + from, to && T + to);

  it('兩個同時開始的工具 0.4 秒與 1.1 秒：1.1 秒（完全重疊不重複算）', () => {
    const total = ms(at(1, 401), at(1, 1_101));
    expect(total).toBe(1_100);
    expect(laneSecondsText(total)).toBe('1.1 秒');
  });

  it.each([
    ['部分重疊', [at(0, 600), at(400, 1_000)], 1_000],
    ['頭尾相接', [at(0, 400), at(400, 1_000)], 1_000],
    ['中間有空檔', [at(0, 400), at(600, 1_000)], 800],
    ['還在跑：終點跟時間軸同一個', [at(15_000), at(16_000, 17_000)], 5_000],
    ['起點早於軸頭：收在軸頭', [{ ...at(0, 1_000), start: T - 500 }], 1_000],
  ] as const)('%s', (_name, list, expected) => {
    expect(ms(...list)).toBe(expected);
  });

  const model = (kind: TimelineSpan['kind'], from: number, to?: number): TimelineSpan => ({
    ...at(from, to),
    kind,
  });

  it('模型呼叫 17 秒裡等了 2 秒重試：15 秒', () => {
    const total = ms(model('call', 1, 17_001), model('retry-wait', 3_000, 5_000));
    expect(total).toBe(15_000);
    expect(laneSecondsText(total)).toBe('15 秒');
  });

  it('落在兩次嘗試之間、不在呼叫裡的等待：不從呼叫扣，也不算進來', () => {
    expect(ms(model('call', 0, 1_000), model('retry-wait', 2_000, 4_000))).toBe(1_000);
  });

  it('還在等的重試：扣到時間軸的終點', () => {
    expect(ms(model('call', 0), model('retry-wait', 18_000))).toBe(18_000);
  });
});

describe('laneSecondsText', () => {
  it.each([
    [0, '0 ms'],
    [999, '999 ms'],
    [1_000, '1 秒'],
    [1_199, '1.1 秒'],
    [9_999, '9.9 秒'],
    [10_900, '10 秒'],
    [65_000, '1 分 05 秒'],
  ])('%i → %s', (ms, text) => {
    expect(laneSecondsText(ms)).toBe(text);
  });
});

describe('timelineSpans：名稱與重試跳到哪', () => {
  it('工具用 toolTitle，對不到的（MCP）照它回的字；重試那一段跳到它的呼叫列', () => {
    const spans = timelineSpans([
      {
        firstCall: 1,
        turn: turn(0, {
          calls: [
            call(5, {
              retries: [
                { seq: 6, time: T, retryId: 'r', retry: 1, maxRetries: 3, code: 'RATE_LIMIT' },
              ],
              tools: [tool('a', { name: 'read_file' }), tool('b', { name: 'mcp__x__y' })],
            }),
          ],
        }),
      },
    ]);
    expect(spans.map((span) => span.name).slice(2)).toEqual([
      toolTitle('read_file'),
      toolTitle('mcp__x__y'),
    ]);
    expect(toolTitle('read_file')).not.toBe('read_file');
    expect(spans[1]).toMatchObject({ kind: 'retry-wait', rowKey: 'call-5' });
  });
});

describe('停在核准：被問的工具還沒開始', () => {
  const running = (callId: string, time: number) =>
    tool(callId, {
      name: 'submit_record',
      time,
      status: 'running',
      endTime: undefined,
      durationMs: undefined,
    } as never);
  const measure = (t: ReturnType<typeof turn>, now: number, endTime?: number) => {
    const spans = timelineSpans([{ firstCall: 1, turn: t }]);
    const axis = timelineAxis(spans, { time: T, endTime, running: endTime === undefined }, now);
    const ms = Object.fromEntries(
      packLanes(spans).map((lane) => [
        lane.group,
        coveredMs(
          lane.layers.flat().map((span) => placeSpan(span, axis)),
          axis,
        ),
      ]),
    );
    return { keys: spans.map((span) => span.key), ms };
  };
  const waiting = (tools: ReturnType<typeof tool>[], approval: object = {}) =>
    turn(0, {
      calls: [call(5, { time: T, endTime: T + 900, tools })],
      decisions: [
        decision('interrupt', 1_000, {
          approval: { tool: 'submit_record', callId: 'c1', ...approval },
        }),
      ],
    });

  it('等了 3 秒都算「等核准」，「工具」沒有那一類', () => {
    const { keys, ms } = measure(waiting([running('c1', T + 990)]), T + 4_000);
    expect(keys).toEqual(['call-5', 'approval-1000']);
    expect(ms).toEqual({ model: 900, approval: 3_000 });
  });

  it('同一則回覆裡沒被問的工具照舊畫、照舊算', () => {
    const { keys, ms } = measure(
      waiting([running('c1', T + 990), tool('c2', { time: T + 1_000, endTime: T + 1_500 })]),
      T + 4_000,
    );
    expect(keys).toEqual(['call-5', 'tool-c2', 'approval-1000']);
    expect(ms).toEqual({ model: 900, approval: 3_000, tool: 500 });
  });

  it('決定之後：工具照真正的開始時刻畫，兩段不重疊', () => {
    const t = waiting([tool('c1', { time: T + 4_000, endTime: T + 4_070, durationMs: 70 })], {
      outcome: 'allowed-once',
      decidedAt: T + 3_990,
    });
    const { ms } = measure(t, T + 9_000, T + 5_000);
    expect(ms).toEqual({ model: 900, approval: 2_990, tool: 70 });
  });

  it('等核准時整輪被停掉、一直沒有決定：「等核准」算到輪尾，被問的工具不畫', () => {
    const stopped = tool('c1', { time: T + 990, endTime: T + 6_000, status: 'error' } as never);
    const { keys, ms } = measure(waiting([stopped]), T + 9_000, T + 6_000);
    expect(keys).toEqual(['call-5', 'approval-1000']);
    expect(ms).toEqual({ model: 900, approval: 5_000 });
  });
});
