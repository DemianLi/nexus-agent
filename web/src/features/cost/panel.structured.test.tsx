import type {
  ConversationState,
  TokenMeterSpan,
  TokenMeterTurn,
  TokenMeterView,
} from '@nexus/wire';
import { AGENT_MESSAGE, INBOX } from '@nexus/wire';
import {
  TOKEN_METER_PROJECTION,
  TOKEN_METER_VERSION,
  emptyConversation,
  reduceAll,
} from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COST_NO_USAGE, COST_SUBAGENT_PENDING, COST_SUBAGENTS_TITLE } from '@/features/cost/panel';
import { RightSidebarToggle } from '@/app/right-sidebar/right-sidebar';
import { createConversationStore } from '@/shared/connection/conversation-store';
import { LAYOUT_KEY_PREFIX } from '@/shared/right-sidebar/layout';
import type { SidebarLayout } from '@/shared/right-sidebar/layout';
import type { SubagentUsageLoader } from '@/features/cost/subagent-usage';
import { axeViolations } from '@/test/axe';
import { Script } from '@/test/conversation-frames';
import { memoryStorage, WithRightSidebar } from '@/test/right-sidebar';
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
  projectionFrame,
  turn,
  view as trace,
  withTrajectory,
} from '@/test/trajectory-fixtures';

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const costOpen = (): SidebarLayout => ({ open: true, tabs: [{ kind: 'cost' }], active: 'cost' });

function mount(state: ConversationState, loader?: SubagentUsageLoader) {
  localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(costOpen()));
  const store = createConversationStore(state);
  const view = render(
    <WithRightSidebar
      sources={{ conversation: store, ...(loader === undefined ? {} : { subagentUsage: loader }) }}
    >
      <RightSidebarToggle />
    </WithRightSidebar>,
  );
  return { store, ...view };
}

async function show(meter: TokenMeterView, script = new Script()) {
  const result = mount(withMeter(base(script), script, meter));
  await act(async () => {});
  return result;
}

function base(script = new Script()): ConversationState {
  return reduceAll(emptyConversation(), [script.running(), script.completed()]);
}

const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const panel = () => screen.getByTestId('right-sidebar-panel-cost');
const digits = (value: string | null | undefined) => Number((value ?? '').replace(/[^\d]/gu, ''));
const mainNumber = () => digits(screen.getByTestId('cost-total-number').textContent);
const turnRows = () => screen.getAllByTestId('cost-turn');
const head = (row: Element) => row.querySelector('button')!;
/** 一列收著時的 token 數。 */
const rowNumber = (row: Element) =>
  digits(head(row).querySelector('[data-field]:not([data-field="share"])')!.textContent);
const shareOf = (node: Element) => node.querySelector('[data-field="share"]')?.textContent;
/** 把每個收著的區塊打開。 */
async function expandAll() {
  for (const button of panel().querySelectorAll('button[aria-expanded="false"]')) {
    fireEvent.click(button);
  }
  await act(async () => {});
}
const expand = async (row: Element) => {
  fireEvent.click(head(row));
  await act(async () => {});
};
const value = (root: Element, field: string) =>
  root.querySelector(`[data-field="${field}"] dd`)?.textContent;

/** 一段新 server 的帳：四桶與完整合計。 */
function four(
  input: number,
  read: number | undefined,
  output: number,
  over: Partial<TokenMeterSpan> = {},
): Partial<TokenMeterSpan> {
  return {
    steps: 1,
    inputTokens: input,
    uncachedInputTokens: input,
    cacheReadTokens: read,
    cacheWriteTokens: 0,
    outputTokens: output,
    totalTokens: input + (read ?? 0) + output,
    ...over,
  };
}

/** 四輪、更早的輪、輪外，數字都不一樣。 */
function sample(over: Partial<TokenMeterTurn> = {}) {
  const turns = [
    meterTurn(4, { seq: 500, ...four(3_000, 5_000, 300), tokensProven: true }),
    meterTurn(5, { seq: 600, ...four(10, 20, 1), tokensProven: true, ...over }),
  ];
  const earlier = { ...span(four(700, 900, 70)), turns: 4 };
  const outside = span(four(2, 0, 1));
  return meterView({ turns, earlier, outside, totalTurns: 6 });
}

describe('總用量與每一輪', () => {
  it('四區照順序：總用量、每一輪、子代理、更多；預設全部收著，最新一輪在第一列', async () => {
    await show(sample());
    expect([...panel().querySelectorAll('h2')].map((h) => h.textContent)).toEqual([
      '總用量',
      '每一輪',
      COST_SUBAGENTS_TITLE,
      '更多',
    ]);
    expect(panel().querySelectorAll('[aria-expanded="true"]')).toHaveLength(0);
    expect(turnRows().map((row) => row.getAttribute('data-seq'))).toEqual(['600', '500']);
    expect(panel().querySelector('h3')).toBeNull();
  });

  it('主數字是投影的總計，用 text-stat；各列（含更早與輪外）相加等於它', async () => {
    const meter = sample();
    await show(meter);
    expect(mainNumber()).toBe(meter.session.totalTokens);
    expect(screen.getByTestId('cost-total-number').className).toContain('text-stat');
    const rows = [
      ...turnRows(),
      screen.getByTestId('cost-earlier'),
      screen.getByTestId('cost-outside'),
    ];
    expect(rows.reduce((sum, row) => sum + rowNumber(row), 0)).toBe(mainNumber());
    expect(screen.getByTestId('cost-earlier').textContent).toContain('更早的 4 輪合計');
    expect(screen.getByTestId('cost-outside').textContent).toContain('不在任何一輪裡的用量');
  });

  it('百分比加起來剛好 100（「<1%」當 0）', async () => {
    await show(sample());
    const shares = [
      ...turnRows(),
      screen.getByTestId('cost-earlier'),
      screen.getByTestId('cost-outside'),
    ].map((row) => shareOf(row)!);
    expect(shares).toContain('<1%');
    expect(shares.reduce((sum, s) => sum + (s === '<1%' ? 0 : digits(s)), 0)).toBe(100);
    const lines = screen.getAllByTestId('cost-line').map((line) => shareOf(line)!);
    expect(lines.reduce((sum, s) => sum + (s === '<1%' ? 0 : digits(s)), 0)).toBe(100);
  });

  it('有一輪還在跑：那一列標「進行中」，百分比還在', async () => {
    await show(sample({ end: undefined, tokensProven: undefined }));
    expect(turnRows()[0]!.textContent).toContain('進行中');
    expect(turnRows()[1]!.textContent).not.toContain('完成');
    expect(shareOf(turnRows()[1]!)).toBeDefined();
  });

  it('沒有正常完成的輪寫怎麼收的', async () => {
    await show(
      meterView({
        turns: [meterTurn(0, { end: 'failed' }), meterTurn(1, { end: 'paused' })],
      }),
    );
    expect(turnRows()[0]!.textContent).toContain('停在核准點');
    expect(turnRows()[1]!.textContent).toContain('失敗');
  });

  it('有一次呼叫沒報用量：整頁一個百分比都沒有，看得到「下限」與缺的那一輪', async () => {
    await show(sample({ unknownSteps: 1, tokensProven: false }));
    await expandAll();
    expect(panel().querySelector('[data-field="share"]')).toBeNull();
    const withoutCalibers = panel().cloneNode(true) as Element;
    withoutCalibers.querySelector('[data-testid="cost-calibers"]')!.remove();
    withoutCalibers
      .querySelectorAll('[data-field="cacheHitRate"]')
      .forEach((node) => node.remove());
    expect(withoutCalibers.textContent).not.toContain('%');
    expect(text('cost-totals')).toContain('token（下限）');
    expect(text('cost-gap')).toContain('第 6 輪有 1 次模型呼叫沒有回報用量');
  });

  it('快取沒記：那一格寫沒記、沒有分色比例條、三行沒有百分比、每輪一種顏色，每輪百分比照寫', async () => {
    await show(
      meterView({
        turns: [meterTurn(0, four(100, undefined, 10)), meterTurn(1, four(170, 30, 20))],
        outside: span(four(0, undefined, 0, { steps: 0 })),
      }),
    );
    const totals = screen.getByTestId('cost-totals');
    expect(within(totals).queryByTestId('context-bar')).toBeNull();
    const lines = within(totals).getAllByTestId('cost-line');
    expect(lines.map((line) => line.textContent)).toEqual(['輸入270', '快取讀沒記', '輸出30']);
    for (const row of turnRows()) {
      expect(row.querySelectorAll('[data-part]')).toHaveLength(1);
      expect(shareOf(row)).toMatch(/%$/u);
    }
  });

  it('快取寫大於 0：多一行「快取寫」，比例條多一段 foreground', async () => {
    await show(
      meterView({
        turns: [meterTurn(0, four(100, 200, 10, { cacheWriteTokens: 50, totalTokens: 360 }))],
        outside: span(four(0, 0, 0, { steps: 0 })),
      }),
    );
    const totals = screen.getByTestId('cost-totals');
    expect(
      within(totals)
        .getAllByTestId('cost-line')
        .map((l) => l.textContent),
    ).toEqual(['輸入10028%', '快取讀20055%', '快取寫5014%', '輸出103%']);
    const parts = [...totals.querySelectorAll('[data-part]')];
    expect(parts.map((p) => p.getAttribute('data-part'))).toEqual([
      'input',
      'cacheRead',
      'cacheWrite',
      'output',
    ]);
    expect(parts[2]!.className).toContain('bg-foreground');
    expect(panel().innerHTML).not.toContain('brand');
  });

  it('有生摘要的 token 才多一行，不算進總用量', async () => {
    await show(sample());
    expect(screen.queryByTestId('cost-summary-line')).toBeNull();
    cleanup();
    const meter = meterView({
      turns: [meterTurn(0, four(100, 0, 10, { summaryInputTokens: 70, summaryOutputTokens: 7 }))],
    });
    await show(meter);
    expect(text('cost-summary-line')).toBe('生摘要（不含在總用量裡）77');
    expect(mainNumber()).toBe(110);
  });

  it('還沒有用量：講一句，不畫 0', async () => {
    await show(meterView());
    expect(text('cost-totals')).toContain(COST_NO_USAGE);
    expect(screen.queryByTestId('cost-total-number')).toBeNull();
    expect(screen.queryByTestId('cost-outside')).toBeNull();
    expect(text('cost-turns')).toContain('還沒有開過輪');
  });

  it('不在任何一輪裡的用量是 0 就沒有那一列', async () => {
    await show(meterView({ turns: [meterTurn(0)] }));
    expect(screen.queryByTestId('cost-outside')).toBeNull();
    expect(screen.queryByTestId('cost-earlier')).toBeNull();
  });

  it('看不到已使用百分比、自動摘要門檻、任何耗時與次數', async () => {
    await show(
      meterView({
        turns: [meterTurn(0, { modelMs: 9_000, toolMs: 9_000, waitMs: 9_000, retries: 3 })],
      }),
    );
    await expandAll();
    for (const word of ['自動摘要', '已使用', '目前的 context', '耗時', '秒', '殘差', '重試']) {
      expect(panel().textContent, word).not.toContain(word);
    }
    expect(panel().textContent).not.toContain('工具呼叫');
  });
});

describe('那句話當標題', () => {
  /** 兩輪人的訊息。`seqs` 是兩顆 `turn/start` 的位置。 */
  const meter = (kind = 'message') =>
    meterView({ turns: [meterTurn(0, { seq: 10 }), meterTurn(1, { seq: 20, kind })] });
  const titles = () =>
    turnRows().map((row) => head(row).querySelector('.truncate')!.textContent ?? '');
  const kindAndTime = (kind: string) => new RegExp(`^${kind}\\u3000\\d\\d:\\d\\d:\\d\\d$`, 'u');

  it('歷史的人話用 history-<seq> 認輪；載入更早的對話後，標題從種類換成那句話', async () => {
    const script = new Script();
    const loaded = reduceAll(base(script), [...script.human('history-20', '第二句')]);
    const { store } = mount(withMeter(loaded, script, meter()));
    await act(async () => {});
    expect(titles()[0]).toBe('第二句');
    expect(titles()[1]).toMatch(kindAndTime('人的訊息'));
    const earlier = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('history-10', '第一句\n第二行'),
      ...script.human('history-20', '第二句'),
      script.completed(),
    ]);
    act(() => store.set(withMeter(earlier, script, meter())));
    expect(titles()).toEqual(['第二句', '第一句']);
  });

  it('開輪那句沒有字（只帶附件）：寫種類加時刻，不留空白', async () => {
    const script = new Script();
    const state = reduceAll(base(script), [...script.human('history-20', '  ')]);
    mount(withMeter(state, script, meter()));
    await act(async () => {});
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
  });

  it('輪中插的話（seq 不是開輪的位置）不當任何一輪的標題', async () => {
    const script = new Script();
    const state = reduceAll(base(script), [...script.human('history-15', '插話')]);
    mount(withMeter(state, script, meter()));
    await act(async () => {});
    expect(panel().textContent).not.toContain('插話');
  });

  /** 最新那一輪（`seq` 20）有投影的細節。 */
  async function live(
    build: (script: Script) => ReturnType<Script['human']>,
    kind: 'message' | 'goal' | 'agent-message' = 'message',
  ) {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [script.running(), ...build(script)]);
    const traced = withTrajectory(
      state,
      script,
      trace([
        turn(2, {
          seq: 20,
          kind,
          calls: [
            call(1, {
              reply: {
                seq: 25,
                messageId: 'run-a',
                time: 0,
                textChars: 1,
                reasoningChars: 0,
                toolCalls: 0,
              },
            }),
          ],
        }),
      ]),
    );
    mount(withMeter(traced, script, meter(kind)));
    await act(async () => {});
  }
  const reply = (script: Script) => script.ai('a', { text: '好' });

  /** 聊天當下領走開跑的那一句：`inbox` 的 `claimed`；`seq` 省略就是舊伺服器。 */
  const claimed = (script: Script, id: string, text: string, seq?: number) =>
    script.frame('custom', {
      name: INBOX,
      payload: { items: [], claimed: { id, text, ...(seq === undefined ? {} : { seq }) } },
    });

  it('聊天當下的每一輪都是自己那一句，不靠先後順序', async () => {
    const script = new Script();
    const state = reduceAll(base(script), [
      claimed(script, 'b', '第二句', 20),
      claimed(script, 'a', '第一句', 10),
    ]);
    mount(withMeter(state, script, meter()));
    await act(async () => {});
    expect(titles()).toEqual(['第二句', '第一句']);
  });

  it('子代理來信的 id 即使是 history-<seq> 也不當標題', async () => {
    const script = new Script();
    const state = reduceAll(base(script), [
      script.frame('custom', {
        name: AGENT_MESSAGE,
        payload: { id: 'history-20', senderSessionId: 's', runId: 'r', text: '來信的字' },
      }),
    ]);
    expect(state.entries.map((entry) => entry.id)).toContain('history-20');
    mount(withMeter(state, script, meter()));
    await act(async () => {});
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
    expect(panel().textContent).not.toContain('來信的字');
  });

  it('重接被拒而保留的舊條目不配標題；同一個 seq 的新一輪寫自己的話', async () => {
    const script = new Script();
    const old = reduceAll(base(script), [
      ...script.human('history-10', '舊的歷史話'),
      claimed(script, 'old', '舊的即時話', 20),
    ]);
    const kept: ConversationState = {
      ...old,
      entries: old.entries.map((entry) =>
        entry.kind === 'human' ? { ...entry, turnKeyStale: true } : entry,
      ),
    };
    const { store } = mount(withMeter(kept, script, meter()));
    await act(async () => {});
    for (const title of titles()) expect(title).toMatch(kindAndTime('人的訊息'));
    const next = reduceAll(kept, [claimed(script, 'new', '新的話', 20)]);
    act(() => store.set(withMeter(next, script, meter())));
    expect(titles()[0]).toBe('新的話');
    expect(titles()[1]).toMatch(kindAndTime('人的訊息'));
  });

  it('沒有 seq 的舊伺服器：聊天當下寫種類加時刻，最新一輪有回覆也一樣', async () => {
    await live((script) => [claimed(script, 'r2', '現在這句'), ...reply(script)]);
    for (const title of titles()) expect(title).toMatch(kindAndTime('人的訊息'));
    expect(panel().textContent).not.toContain('現在這句');
  });

  /** 最新那一輪（`seq` 20）還在跑、還沒有任何回覆。 */
  async function running(...said: [id: string, text: string][]) {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...said.flatMap(([id, text]) => script.human(id, text)),
    ]);
    const traced = withTrajectory(
      state,
      script,
      trace([{ ...turn(2, { seq: 20, calls: [call(1)] }), end: undefined }]),
    );
    mount(withMeter(traced, script, meter()));
    await act(async () => {});
  }

  it('還沒有回覆時，上一輪留下的插話不當這一輪的標題', async () => {
    await running(['inbox:r3', '第三句 丙'], ['inbox:s1', '插話 S']);
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
  });

  it('剛開新一輪、還沒領走那句話：不寫上一輪的話', async () => {
    await running(['inbox:r1', '第一句 甲']);
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
  });

  it('歷史條目歸到別輪的開頭也不借用：id 的 seq 對不上就是別輪的', async () => {
    await live((script) => [...script.human('history-10', '上一輪的話'), ...reply(script)]);
    expect(titles()).toEqual([expect.stringMatching(kindAndTime('人的訊息')), '上一輪的話']);
  });

  it.each([
    ['內文沒載入', 'message', '人的訊息'],
    ['目標排的輪', 'goal', '目標排的輪'],
    ['子代理來信', 'agent-message', '子代理來信'],
  ] as const)('%s：寫種類加時刻', async (name, kind, label) => {
    await live(
      (script) =>
        name === '內文沒載入' ? [] : [...script.human('inbox:x', '不是開輪的話'), ...reply(script)],
      kind,
    );
    expect(titles()[0]).toMatch(kindAndTime(label));
  });

  it('第一次模型呼叫之後的插話不當標題', async () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.ai('a', { text: '好' }),
      ...script.human('inbox:s', '中途插話'),
      ...script.ai('b', { text: '收到' }),
    ]);
    const answered = (id: number, messageId: string) =>
      call(id, {
        reply: { seq: id, messageId, time: 0, textChars: 1, reasoningChars: 0, toolCalls: 0 },
      });
    const traced = withTrajectory(
      state,
      script,
      trace([turn(2, { seq: 20, calls: [answered(1, 'run-a'), answered(2, 'run-b')] })]),
    );
    mount(withMeter(traced, script, meter()));
    await act(async () => {});
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
  });

  it('沒有軌跡投影的即時對話：寫種類加時刻', async () => {
    const script = new Script();
    const state = reduceAll(base(script), [...script.human('inbox:r', '哪一輪不知道')]);
    mount(withMeter(state, script, meter()));
    await act(async () => {});
    expect(titles()[0]).toMatch(kindAndTime('人的訊息'));
    expect(panel().textContent).not.toContain('哪一輪不知道');
  });
});

describe('點開', () => {
  it('一輪點開看到五格；子代理、更早的輪、輪外用同一套', async () => {
    const script = new Script();
    const meter = { ...sample(), links: [meterLink('bg-1', { turn: 0 })] };
    let state = withMeter(base(script), script, meter);
    state = withSubagentMeter(state, script, 'bg-1', sample());
    mount(state);
    await act(async () => {});
    const rows = [
      turnRows()[0]!,
      screen.getByTestId('cost-earlier'),
      screen.getByTestId('cost-outside'),
      screen.getByTestId('cost-subagent'),
    ];
    for (const row of rows) {
      await expand(row);
      expect(
        [...row.querySelectorAll('dl [data-field]')].map((n) => n.getAttribute('data-field')),
      ).toEqual([
        'uncachedInputTokens',
        'cacheReadTokens',
        'cacheWriteTokens',
        'outputTokens',
        'cacheHitRate',
      ]);
    }
    expect(value(turnRows()[0]!, 'uncachedInputTokens')).toBe('10 token');
  });
});

describe('更多', () => {
  it('依模型、依工具用中文工具名', async () => {
    const view = meterView({ turns: [meterTurn(0)] });
    await show({
      ...view,
      session: { ...view.session, tools: [{ name: 'ls', calls: 2, errors: 0 }] },
    });
    fireEvent.click(within(screen.getByTestId('cost-distributions')).getByRole('button'));
    await act(async () => {});
    expect(text('cost-distributions')).toContain('讀取2 次');
  });

  const everything = () => {
    const script = new Script();
    const full = four(100, 200, 10, {
      cacheWriteTokens: 5,
      failedInputTokens: 1,
      failedOutputTokens: 1,
      failedCacheReadTokens: 1,
      failedCacheWriteTokens: 1,
      summaryInputTokens: 1,
      summaryOutputTokens: 1,
      summaryCacheReadTokens: 1,
      summaryCacheWriteTokens: 1,
    });
    const meter = meterView({
      turns: [meterTurn(0, full)],
      earlier: { ...span(full), turns: 1 },
      outside: span(full),
      links: [meterLink('bg-1')],
    });
    let state = withMeter(base(script), script, meter);
    state = withSubagentMeter(state, script, 'bg-1', meterView({ turns: [meterTurn(0, full)] }));
    return state;
  };

  it.each([
    ['什麼都有', everything],
    [
      '資料不全、沒有子代理',
      () => {
        const script = new Script();
        return withMeter(base(script), script, sample({ unknownSteps: 1 }));
      },
    ],
    [
      '舊 server 的投影',
      () => {
        const script = new Script();
        return withMeter(base(script), script, meterView({ turns: [meterTurn(0)] }));
      },
    ],
    [
      '還沒有用量',
      () => {
        const script = new Script();
        return withMeter(base(script), script, meterView());
      },
    ],
  ])('「數字怎麼算」剛好是畫面上有的欄位：%s', async (_name, state) => {
    mount(state());
    await act(async () => {});
    await expandAll();
    const names = (attribute: string) =>
      [
        ...new Set(
          [...panel().querySelectorAll(`[${attribute}]`)].map((n) => n.getAttribute(attribute)!),
        ),
      ].sort();
    expect(text('cost-calibers')).toContain('數字怎麼算');
    expect(names('data-caliber')).toEqual(names('data-field'));
    for (const item of panel().querySelectorAll('[data-caliber]')) {
      expect(item.textContent!.length).toBeGreaterThan(12);
    }
  });
});

describe('子代理', () => {
  it('每個一列：名稱、第幾輪派出、token；投影還沒到寫「還沒有資料」；最後一行含子代理的 token，不算進主數字', async () => {
    const script = new Script();
    const root = meterView({
      outside: span({ steps: 1, inputTokens: 100, outputTokens: 10 }),
      links: [
        meterLink('bg-1', { turn: 0 }),
        meterLink('fg-1', { mode: 'one-shot', turn: 1 }),
        meterLink('late'),
      ],
      linksOmitted: 3,
    });
    let state = withMeter(base(script), script, root);
    state = withSubagentMeter(state, script, 'bg-1', meterView({ turns: [meterTurn(0)] }));
    state = withSubagentMeter(
      state,
      script,
      'fg-1',
      meterView({ outside: span({ steps: 2, inputTokens: 40, outputTokens: 4 }) }),
    );
    mount(state);
    await act(async () => {});
    const rows = screen.getAllByTestId('cost-subagent');
    expect(rows.map((row) => row.textContent)).toEqual([
      '背景子代理第 1 輪派出120',
      '子代理第 2 輪派出44',
      `背景子代理${COST_SUBAGENT_PENDING}`,
    ]);
    expect(mainNumber()).toBe(110);
    const total = panel().querySelector('[data-field="subagentTokens"]')!.textContent;
    expect(total).toBe('含子代理的 token274 token（下限）');
    expect(screen.getByTestId('cost-subagents').lastElementChild!.textContent).toBe(total);
  });

  it('沒有 link：講還沒有派出子代理，也沒有含子代理那一格', async () => {
    await show(meterView({ turns: [meterTurn(0)] }));
    expect(text('cost-subagents')).toContain('還沒有派出子代理');
    expect(panel().querySelector('[data-field="subagentTokens"]')).toBeNull();
  });

  it('投影整份換成同內容的新物件，畫面不變', async () => {
    const script = new Script();
    const root = meterView({ links: [meterLink('bg-1')] });
    const child = meterView({ turns: [meterTurn(0)] });
    const state = withSubagentMeter(withMeter(base(script), script, root), script, 'bg-1', child);
    const { store } = mount(state);
    await act(async () => {});
    const before = screen.getByTestId('cost-subagent').innerHTML;
    act(() => {
      store.set(
        withSubagentMeter(
          withMeter(base(script), script, structuredClone(root)),
          script,
          'bg-1',
          structuredClone(child),
        ),
      );
    });
    expect(screen.getByTestId('cost-subagent').innerHTML).toBe(before);
  });
});

describe('沒有用量投影可用', () => {
  it.each([
    ['版本不認得', TOKEN_METER_VERSION + 1],
    ['拋過', -1],
  ])('%s：只有總用量（下限）、三行與背景子代理，沒有每一輪與百分比', async (_label, version) => {
    const script = new Script();
    const load = vi.fn<SubagentUsageLoader>(async () => ({
      ok: true,
      usage: { tokenUsage: { inputTokens: 1, outputTokens: 1 }, sessionStats: null },
    }));
    const before = reduceAll(base(script), [
      script.tokenUsage({ inputTokens: 100, cacheReadTokens: 300, outputTokens: 100 }),
    ]);
    const state =
      version === -1
        ? reduceAll(before, [
            projectionFrame(script, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, null, {
              failed: true,
            }),
          ])
        : withMeter(before, script, sample(), version);
    const withBackground = reduceAll(state, [
      script.started('d1', 'subagent', { description: '查 A' }),
      script.finishedWith('d1', '已派出', {
        kind: 'background-subagent',
        runId: 'bg-1',
        subagentType: 'researcher',
      }),
    ]);
    mount(withBackground, load);
    await act(async () => {});
    expect(screen.queryByTestId('cost-turns')).toBeNull();
    expect(text('cost-totals')).toContain('token（下限）');
    expect(screen.getAllByTestId('cost-line')).toHaveLength(3);
    expect(panel().querySelector('[data-field="share"]')).toBeNull();
    expect(screen.queryByTestId('cost-subagent-reload')).not.toBeNull();
    expect(load).toHaveBeenCalled();
  });

  it('有投影時不呼叫子代理 loader', async () => {
    const script = new Script();
    const load = vi.fn<SubagentUsageLoader>(async () => {
      throw new Error('不該被呼叫');
    });
    mount(withMeter(base(script), script, sample()), load);
    await act(async () => {});
    expect(screen.queryByTestId('cost-subagent-reload')).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
});

describe('成本分頁：可及性', () => {
  it('axe：全部展開（亮與暗）', async () => {
    const script = new Script();
    let state = withMeter(base(script), script, { ...sample(), links: [meterLink('a')] });
    state = withSubagentMeter(state, script, 'a', meterView({ turns: [meterTurn(0)] }));
    mount(state);
    await act(async () => {});
    await expandAll();
    expect(await axeViolations(document.body)).toEqual([]);
    document.documentElement.classList.add('dark');
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
