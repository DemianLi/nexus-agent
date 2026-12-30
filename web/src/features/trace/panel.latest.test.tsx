/** 觀測分頁的版面（#4637）：最新一輪在最上面、更早的每輪一列，以及新的一輪進來時哪些收、哪些留。 */

import type { ConversationState, Event, TrajectoryTurn } from '@nexus/wire';
import { appendDecision, emptyConversation, reduceAll } from '@nexus/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RightSidebarToggle } from '@/app/right-sidebar/right-sidebar';
import { OverviewView } from '@/features/trace/overview-view';
import { TRACE_MORE_TURNS_LABEL, TURN_PAGE } from '@/features/trace/panel';
import { TRACE_LOCATE_LABEL } from '@/features/trace/row';
import { TRACE_PULL_LABEL } from '@/features/trace/pull-control';
import { ROW_PAGE, TurnGroup } from '@/features/trace/groups';
import { traceModel } from '@/features/trace/view';
import { createTrajectoryPuller } from '@/features/trace/trajectory-pull';
import { serverClock } from '@/shared/connection/server-clock';
import { createConversationStore } from '@/shared/connection/conversation-store';
import { LAYOUT_KEY_PREFIX } from '@/shared/right-sidebar/layout';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import { Script } from '@/test/conversation-frames';
import {
  registerTraceHooks,
  mountTrace as mount,
  TRACE_LAYOUT as open,
  WithRightSidebar,
} from '@/test/right-sidebar';
import { call, digest, decision, turn, view, withTrajectory } from '@/test/trajectory-fixtures';
import { warmTracePanel } from '@/test/warm-deferred';

warmTracePanel();
registerTraceHooks();
afterEach(() => vi.restoreAllMocks());

const T = 1_700_000_000_000;

/** `specs[i]` 是第 i+1 輪（`seq` 100 起）；每輪一句話（鍵是 `history-<seq>`）與一則回覆。 */
function scenario(
  specs: readonly Partial<TrajectoryTurn>[],
  extra: {
    frames?: (s: Script) => Event[];
    digests?: Parameters<typeof view>[1];
    script?: Script;
  } = {},
): { script: Script; state: ConversationState } {
  const script = extra.script ?? new Script();
  const frames: Event[] = [];
  const turns = specs.map((spec, i) => {
    const n = i + 1;
    frames.push(script.running());
    frames.push(...script.human(`history-${n * 100}`, `第 ${n} 句`));
    frames.push(...script.ai(`a${n}`, { text: `第 ${n} 則回覆` }));
    frames.push(script.completed());
    return turn(n, {
      calls: [
        call(n * 10, {
          time: T + n * 1000,
          endTime: T + n * 1000 + 400,
          reply: {
            seq: n * 10 + 1,
            time: T,
            messageId: `run-a${n}`,
            textChars: 5,
            reasoningChars: 0,
            toolCalls: 0,
          },
        }),
      ],
      ...spec,
    });
  });
  const state = reduceAll(emptyConversation(), [...frames, ...(extra.frames?.(script) ?? [])]);
  return { script, state: withTrajectory(state, script, view(turns, extra.digests)) };
}

const groups = () => screen.getAllByTestId('trace-turn');
const seqs = () => groups().map((group) => group.getAttribute('data-seq'));
const rowButton = (group: HTMLElement) =>
  within(group).getByRole('button', { name: /第 \d+ 輪|目標排的輪/ });
const isOpen = (group: HTMLElement) => within(group).queryByRole('list') !== null;

describe('版面', () => {
  it('最新一輪在最上面展開，更早的由新到舊收成一列；「更早」只一個，長按鈕在那一區最下面', async () => {
    const { state } = scenario(Array.from({ length: TURN_PAGE + 2 }, () => ({})));
    mount(state);
    await act(async () => {});
    expect(seqs()[0]).toBe(`${(TURN_PAGE + 2) * 100}`);
    expect(seqs()).toEqual([...seqs()].sort((a, b) => Number(b) - Number(a)));
    expect(groups().map(isOpen)).toEqual([true, ...Array(TURN_PAGE - 1).fill(false)]);
    expect(screen.getAllByRole('heading', { name: '更早' })).toHaveLength(1);
    const more = screen.getByRole('button', { name: new RegExp(TRACE_MORE_TURNS_LABEL) });
    expect(
      groups().at(-1)!.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(more);
    expect(seqs().at(-1)).toBe('100');
    // 標題階層：最新一輪 h2、「更早」h2、底下每一列 h3。
    expect(within(groups()[0]!).getByRole('heading', { level: 2 })).toBeTruthy();
    expect(within(groups()[2]!).getByRole('heading', { level: 3 })).toBeTruthy();
  });

  it('開這一輪的那句話只出現一次：在標題，不再是一步；拿不到標題時步驟裡照列', async () => {
    const { state } = scenario([{}, {}]);
    mount(state);
    await act(async () => {});
    fireEvent.click(rowButton(groups()[1]!));
    for (const [index, n] of [
      [0, 2],
      [1, 1],
    ] as const) {
      const group = groups()[index]!;
      expect(group.textContent!.split(`第 ${n} 句`)).toHaveLength(2);
      expect(
        within(group)
          .getAllByTestId('trace-row')
          .map((row) => row.getAttribute('data-kind')),
      ).not.toContain('input');
    }
  });

  it('內文沒載入、目標排的輪：標題寫種類加時刻', async () => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), [script.running(), script.completed()]),
      script,
      view([turn(1, { kind: 'goal' }), turn(2, { kind: 'goal' })]),
    );
    mount(state);
    await act(async () => {});
    for (const group of groups()) {
      expect(within(group).getByTestId('trace-turn-title').textContent).toMatch(
        /^目標排的輪\u3000\d\d:\d\d:\d\d$/,
      );
    }
  });

  it('收著的一列：失敗、已停止、意外中斷看得到膠囊的字；失敗幾個不是 0 才寫；完成的不寫狀態', async () => {
    const { state } = scenario([
      { end: 'failed' },
      { end: 'aborted' },
      { end: 'interrupted', toolErrors: 2 },
      {},
      {},
    ]);
    mount(state);
    await act(async () => {});
    const text = Object.fromEntries(
      groups()
        .slice(1)
        .map((group) => [group.getAttribute('data-seq'), rowButton(group).textContent!]),
    );
    expect(text['100']).toContain('失敗');
    expect(text['200']).toContain('已停止');
    expect(text['300']).toContain('意外中斷');
    expect(text['300']).toContain('失敗 2');
    expect(text['400']).not.toMatch(/失敗|完成/);
  });

  it('最新一輪三個主數字；工具失敗不是 0 才用危險色', async () => {
    const { state } = scenario([{ toolErrors: 2, retryCount: 1, durationMs: 3_000 }]);
    mount(state);
    await act(async () => {});
    const stats = screen.getAllByTestId('trace-stat');
    expect(stats.map((stat) => stat.textContent)).toEqual(['耗時3 秒', '工具失敗2 次', '重試1 次']);
    expect(stats[1]!.querySelector('dd')!.className).toContain('text-destructive');
    expect(stats[2]!.querySelector('dd')!.className).not.toContain('text-destructive');
  });

  it('最新一組沒有輪的資料（投影還沒跟上）：放最上面並展開，不畫主數字', async () => {
    const { script, state } = scenario([{}]);
    const later = reduceAll(state, [script.running(), ...script.human('inbox:new', '新的一句')]);
    mount(later);
    await act(async () => {});
    expect(groups()[0]!.hasAttribute('data-legacy')).toBe(true);
    expect(isOpen(groups()[0]!)).toBe(true);
    expect(groups()[0]!.textContent).toContain('新的一句');
    expect(screen.queryAllByTestId('trace-stat')).toHaveLength(0);
  });

  it('沒有軌跡投影：由新到舊', async () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:1', '舊的'),
      script.completed(),
      script.running(),
      ...script.human('inbox:2', '新的'),
      script.completed(),
    ]);
    mount(state);
    await act(async () => {});
    expect(groups()[0]!.textContent).toContain('新的');
    expect(within(groups()[1]!).getByTestId('trace-turn-title').textContent).toBe('舊的');
    expect(isOpen(groups()[1]!)).toBe(false);
    // 打開之後，當了標題的那一句不再是一步。
    fireEvent.click(within(groups()[1]!).getByRole('button', { name: '舊的' }));
    expect(groups()[1]!.textContent!.split('舊的')).toHaveLength(2);
  });

  it('進行中、沒有 server 時鐘、沒有任何呼叫：耗時寫「—」不寫 0', async () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(undefined);
    const script = new Script();
    mount(
      withTrajectory(
        reduceAll(emptyConversation(), [script.running()]),
        script,
        view([turn(1, { end: undefined, durationMs: undefined })]),
      ),
    );
    await act(async () => {});
    expect(screen.getAllByTestId('trace-stat')[0]!.textContent).toBe('耗時—');
  });

  it('主數字的單位小一級', async () => {
    mount(scenario([{ durationMs: 3_000 }]).state);
    await act(async () => {});
    const value = screen.getAllByTestId('trace-stat')[0]!.querySelector('dd')!;
    expect([...value.querySelectorAll('span.text-ui')].map((el) => el.textContent)).toContain(
      ' 秒',
    );
  });

  it('工具失敗 0 不用危險色', async () => {
    mount(scenario([{}]).state);
    await act(async () => {});
    expect(screen.getAllByTestId('trace-stat')[1]!.querySelector('dd')!.className).not.toContain(
      'text-destructive',
    );
  });

  it('「整條對話」只有工具與等核准時不寫輪數', () => {
    render(<OverviewView overview={{ toolCalls: 2, waitMs: 0 }} />);
    expect(screen.getByTestId('trace-overview').textContent).toBe(
      '整條對話工具 2 次 · 等核准 0 ms',
    );
  });

  it('沒摺掉的輪不畫「另摺掉」；只摺掉呼叫時不寫工具', async () => {
    const elided = { calls: 3, tools: 0, inputs: 0, decisions: 0 };
    mount(scenario([{}, { elided }]).state);
    await act(async () => {});
    fireEvent.click(rowButton(groups()[1]!));
    expect(screen.getAllByTestId('trace-elided').map((el) => el.textContent)).toEqual([
      '另摺掉 3 次呼叫',
    ]);
  });

  it('「整條對話」拿不到的不寫', () => {
    render(<OverviewView overview={{ turns: 1 }} />);
    expect(screen.getByTestId('trace-overview').textContent).toBe('整條對話1 輪');
  });

  it('只有摘要的區由新到舊，「連摘要都沒留下」放最後', async () => {
    const { state } = scenario([{}], {
      digests: { digests: [digest(1, { seq: 1 }), digest(2, { seq: 2 })], omitted: 3 },
    });
    mount(state);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /更早的 5 輪/ }));
    expect(
      screen.getAllByTestId('trace-digest').map((item) => item.getAttribute('data-seq')),
    ).toEqual(['2', '1']);
    const omitted = screen.getByTestId('trace-omitted');
    expect(
      screen.getByRole('list', { name: '更早的輪的摘要' }).compareDocumentPosition(omitted) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('摺掉呼叫的那一輪：最新與打開的列都留「另摺掉 N 次呼叫」', async () => {
    const elided = { calls: 3, tools: 0, inputs: 0, decisions: 0 };
    const { state } = scenario([{ elided }, { elided }]);
    mount(state);
    await act(async () => {});
    expect(screen.getAllByTestId('trace-elided')).toHaveLength(1);
    fireEvent.click(rowButton(groups()[1]!));
    expect(screen.getAllByTestId('trace-elided')).toHaveLength(2);
  });
});

describe('收著的一組只有那一列', () => {
  it('時間線、步驟都不畫；打開後那句話最多兩行', async () => {
    mount(scenario([{}, {}]).state);
    await act(async () => {});
    const [latest, older] = groups();
    expect([latest!.hasAttribute('data-latest'), older!.hasAttribute('data-latest')]).toEqual([
      true,
      false,
    ]);
    expect(within(older!).queryByTestId('trace-timeline')).toBeNull();
    const title = () => within(older!).getByTestId('trace-turn-title').className;
    expect(title()).toContain('truncate');
    fireEvent.click(rowButton(older!));
    expect(within(older!).getByTestId('trace-timeline')).toBeTruthy();
    expect(title()).toContain('line-clamp-2');
  });

  it('只有摘要的組收著時，說明與載入鈕都不畫', () => {
    const summary = {
      key: 'turn-100',
      seq: 100,
      rows: [],
      legacy: false,
      summaryOnly: true as const,
      head: {
        number: 1,
        kind: 'message' as const,
        time: T,
        end: 'completed' as const,
        callCount: 1,
        toolCount: 0,
        toolErrors: 0,
        subagentCount: 0,
        retryCount: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    };
    const draw = (opened: boolean) =>
      render(
        <TurnGroup
          turn={summary}
          latest={false}
          open={opened}
          onToggle={() => {}}
          names={new Map()}
          missing={undefined}
          revealed={false}
          onLocate={() => {}}
          pullStatus={{ kind: 'idle' }}
          onPull={() => {}}
        />,
      );
    const closed = draw(false);
    expect(screen.queryByTestId('trace-summary-only')).toBeNull();
    expect(screen.queryByTestId('trace-pull')).toBeNull();
    closed.unmount();
    draw(true);
    expect(screen.getByTestId('trace-summary-only')).toBeTruthy();
    expect(screen.getByTestId('trace-pull')).toBeTruthy();
  });

  it('「顯示更早的列」收著時不畫', () => {
    const rows = Array.from({ length: ROW_PAGE + 1 }, (_, i) => ({
      kind: 'signal' as const,
      key: `signal-${i}`,
      target: undefined,
      signal: 'reminder' as const,
      time: T,
      summary: '提醒',
    }));
    render(
      <TurnGroup
        turn={{ key: 'k', rows, legacy: true }}
        latest={false}
        open={false}
        onToggle={() => {}}
        names={new Map()}
        missing={undefined}
        revealed={false}
        onLocate={() => {}}
      />,
    );
    expect(screen.queryByTestId('trace-more-rows')).toBeNull();
  });
});

describe('收著的組拿什麼當標題', () => {
  it.each([
    ['第一列不是開頭那句話（回覆）', (s: Script) => s.ai('a0', { text: '沒頭沒尾' }), '沒頭沒尾'],
    ['那句話是空的', (s: Script) => s.human('inbox:e', ''), '輸入'],
  ])('%s：寫「更早的內容」，那一列照列', async (_name, first, kept) => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...first(script),
      script.completed(),
      script.running(),
      ...script.human('inbox:2', '新的'),
      script.completed(),
    ]);
    mount(state);
    await act(async () => {});
    const older = groups()[1]!;
    expect(within(older).getByTestId('trace-turn-title').textContent).toBe('更早的內容');
    fireEvent.click(within(older).getByRole('button', { name: '更早的內容' }));
    expect(within(older).getByRole('list').textContent).toContain(kept);
  });
});

describe('還在跑的一輪：主數字的耗時跟時間線畫到同一個時刻', () => {
  const elapsed = () => screen.getAllByTestId('trace-stat')[0]!.textContent;
  const running = () =>
    scenario([{ end: undefined, durationMs: undefined, time: T + 1000 }], {}).state;

  it('server 時鐘的現在', async () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(T + 11_000);
    mount(running());
    await act(async () => {});
    expect(elapsed()).toBe('耗時10 秒');
    // 呼叫收在 +400ms，軸長 10 秒。
    expect(screen.getByTestId('trace-timeline-span').style.width).toBe('4%');
  });

  it('沒有 server 時鐘的樣本：兩邊停在已知的最後一刻', async () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(undefined);
    mount(running());
    await act(async () => {});
    expect(elapsed()).toBe('耗時400 ms');
    expect(screen.getByTestId('trace-timeline-span').style.width).toBe('100%');
  });
});

describe('按下核准後、續接還沒進投影', () => {
  it('標頭不變「完成」，「等核准」的秒數不掉下來', async () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(T + 61_000);
    const script = new Script();
    const { state } = scenario(
      [
        {
          time: T + 1000,
          durationMs: 500,
          decisions: [
            decision('interrupt', 15, {
              id: 'i1',
              approval: { tool: 'write_file' },
            }),
          ],
        },
      ],
      { script, frames: (s) => [s.approval('i1', 'write_file')] },
    );
    const store = createConversationStore(state);
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar sources={{ conversation: store }}>
        <RightSidebarToggle />
      </WithRightSidebar>,
    );
    await act(async () => {});
    const seconds = () =>
      screen
        .getAllByTestId('trace-timeline-lane')
        .find((lane) => lane.getAttribute('data-group') === 'approval')!.textContent;
    const pill = () => screen.getByTestId('trace-head-status').textContent;
    expect(pill()).toBe('停在核准點');
    const before = seconds();
    expect(before).toBe('等核准1 分 00 秒');
    await act(async () => {
      store.set(appendDecision(store.getSnapshot(), 'i1', 'approve'));
    });
    expect(pill()).toBe('進行中');
    expect(seconds()).toBe(before);
  });
});

describe('跑起來的那一刻，只有停在中斷點的那一輪算還在跑', () => {
  const interrupted = [decision('interrupt', 15, { approval: { tool: 'write_file' } })];
  it.each([
    ['收尾是完成、沒有中斷', {}, 'completed'],
    ['有中斷、但已停止', { end: 'aborted' as const, decisions: interrupted }, 'aborted'],
  ])('%s：收尾照寫', (_name, spec, end) => {
    const { script, state } = scenario([spec]);
    const running = reduceAll(state, [script.running()]);
    expect(running.status).toBe('running');
    expect(traceModel(running).turns.at(-1)!.head?.end).toBe(end);
  });
});

describe('新的一輪進來', () => {
  function live(specs: number) {
    const script = new Script();
    const first = scenario(
      Array.from({ length: specs }, () => ({})),
      { script },
    );
    const store = createConversationStore(first.state);
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar sources={{ conversation: store }}>
        <RightSidebarToggle />
      </WithRightSidebar>,
    );
    const next = async (total: number) => {
      // 整段重做一次：seq 是腳本遞增的，讓新的投影 frame 排在後面。
      const grown = scenario(Array.from({ length: total }, () => ({})));
      await act(async () => {
        store.set(grown.state);
      });
    };
    return { next };
  }

  const pane = () => screen.getByTestId('right-sidebar-panel-trace');
  const bySeq = (seq: number) => groups().find((g) => g.getAttribute('data-seq') === `${seq}`)!;

  it('停在最上面、焦點不在上一輪：上一輪收成一列', async () => {
    const { next } = live(2);
    await act(async () => {});
    await next(3);
    expect(seqs()).toEqual(['300', '200', '100']);
    expect(isOpen(bySeq(200))).toBe(false);
    expect(isOpen(bySeq(300))).toBe(true);
  });

  it('捲下去了：上一輪維持展開', async () => {
    const { next } = live(2);
    await act(async () => {});
    pane().scrollTop = 80;
    await next(3);
    expect(isOpen(bySeq(200))).toBe(true);
  });

  it('焦點在上一輪裡：上一輪維持展開', async () => {
    const { next } = live(2);
    await act(async () => {});
    bySeq(200).querySelector<HTMLElement>('[data-reveal-target]')!.focus();
    await next(3);
    expect(isOpen(bySeq(200))).toBe(true);
  });

  it('最新一組換了鍵（投影跟上了）：畫面上限不跟著長', async () => {
    const script = new Script();
    const many = Array.from({ length: TURN_PAGE + 3 }, () => ({}));
    const first = scenario(many, { script });
    const pending = reduceAll(first.state, [
      script.running(),
      ...script.human('inbox:new', '新的一句'),
    ]);
    const store = createConversationStore(pending);
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar sources={{ conversation: store }}>
        <RightSidebarToggle />
      </WithRightSidebar>,
    );
    await act(async () => {});
    expect(groups()).toHaveLength(TURN_PAGE);
    screen.getByTestId('right-sidebar-panel-trace').scrollTop = 80;
    await act(async () => {
      store.set(scenario([...many, {}]).state);
    });
    expect(groups()).toHaveLength(TURN_PAGE);
  });

  it('自己打開的列不收起來，也不會被擠出畫面上限', async () => {
    const { next } = live(TURN_PAGE);
    await act(async () => {});
    fireEvent.click(rowButton(bySeq(100)));
    await next(TURN_PAGE + 1);
    expect(isOpen(bySeq(100))).toBe(true);
    expect(isOpen(bySeq(TURN_PAGE * 100))).toBe(false);
  });
});

describe('「看這一輪」：收著的列、在「顯示更早的輪」後面', () => {
  function Probe({ seq }: { seq: number }) {
    const api = useRightSidebar();
    return (
      <button type="button" onClick={() => api?.revealTurn(seq)}>
        看這一輪
      </button>
    );
  }

  it.each([
    ['收著的列', (TURN_PAGE + 1) * 100],
    ['顯示更早的輪後面', 100],
  ])('%s：展開、捲到、焦點落在標題', async (_name, seq) => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    const { state } = scenario(Array.from({ length: TURN_PAGE + 2 }, () => ({})));
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar sources={{ conversation: createConversationStore(state) }}>
        <RightSidebarToggle />
        <Probe seq={seq} />
      </WithRightSidebar>,
    );
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await act(async () => {});
    const group = groups().find((g) => g.getAttribute('data-seq') === `${seq}`)!;
    expect(isOpen(group)).toBe(true);
    expect(scrolled).toContain(group);
    expect(document.activeElement).toBe(group.querySelector('[data-reveal-target]'));
  });
});

/** 四句話；推送只有第 4 輪的細節，前三輪是摘要。 */
function reloaded() {
  const script = new Script();
  const frames: Event[] = [];
  for (const n of [1, 2, 3, 4]) {
    frames.push(
      script.running(),
      ...script.human(`history-${n * 100}`, `第 ${n} 句`),
      ...script.ai(`a${n}`, { text: `第 ${n} 則回覆` }),
      script.completed(),
    );
  }
  const trajectory = view(
    [
      turn(4, {
        calls: [
          call(40, {
            reply: {
              seq: 41,
              time: T,
              messageId: 'run-a4',
              textChars: 1,
              reasoningChars: 0,
              toolCalls: 0,
            },
          }),
        ],
      }),
    ],
    { digests: [digest(1, { toolErrors: 1 }), digest(2), digest(3)] },
  );
  return withTrajectory(reduceAll(emptyConversation(), frames), script, trajectory);
}

describe('推送只帶最新一輪的細節（重新整理後的真實形狀）', () => {
  it('收著的一列看得出失敗，每一輪只列一次', async () => {
    mount(reloaded());
    await act(async () => {});
    expect(seqs()).toEqual(['400', '300', '200', '100']);
    expect(rowButton(groups()[3]!).textContent).toContain('第 1 輪');
    expect(rowButton(groups()[3]!).textContent).toContain('失敗 1');
    expect(screen.queryByTestId('trace-digests')).toBeNull();
    fireEvent.click(rowButton(groups()[3]!));
    expect(groups()[3]!.textContent).toContain('第 1 則回覆');
    expect(within(groups()[3]!).getByTestId('trace-summary-only')).toBeTruthy();
  });

  it('拉回中間較舊的一輪之後，最上面仍是最新一輪，沒有重複', () => {
    const pulled = new Map([[200, { turn: turn(2), final: true, through: 1 }]]);
    const model = traceModel(reloaded(), pulled);
    expect(model.turns.map((t) => [t.seq, t.head?.number])).toEqual([
      [100, 1],
      [200, 2],
      [300, 3],
      [400, 4],
    ]);
    expect(model.digests).toHaveLength(0);
  });

  it('核准後續接的輪進來、前一段變成摘要：「等核准」那一類還在，標題不換', async () => {
    const script = new Script();
    const interrupted = turn(1, {
      decisions: [decision('interrupt', 15, { id: 'i1', approval: { tool: 'write_file' } })],
    });
    const base = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('history-100', '請登記'),
      script.completed(),
    ]);
    const store = createConversationStore(withTrajectory(base, script, view([interrupted])));
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    const puller = createTrajectoryPuller({ trajectoryTurn: () => new Promise(() => {}) }, 't');
    render(
      <WithRightSidebar sources={{ conversation: store, trajectoryPull: puller }}>
        <RightSidebarToggle />
      </WithRightSidebar>,
    );
    await act(async () => {});
    const resumed = turn(2, { kind: 'resume', logical: false, end: undefined });
    await act(async () => {
      store.set(
        withTrajectory(store.getSnapshot(), script, view([resumed], { digests: [digest(1)] })),
      );
    });
    expect(screen.getByTestId('trace-turn-title').textContent).toBe('請登記');
    expect(
      screen.getAllByTestId('trace-timeline-lane').map((lane) => lane.getAttribute('data-group')),
    ).toContain('approval');
  });

  it('投影還沒跟上的新一句（位置不在投影裡）：不併進前面只有摘要的那一輪', () => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), [
        script.running(),
        ...script.human('history-100', '舊的一句'),
        script.completed(),
      ]),
      script,
      view([turn(2)], { digests: [digest(1)] }),
    );
    const later = {
      ...state,
      entries: [
        ...state.entries,
        { kind: 'human' as const, id: 'inbox:n', inboxId: 'n', text: '新的', turnSeq: 900 },
      ],
    };
    const model = traceModel(later);
    expect(model.turns.at(-1)!.head).toBeUndefined();
    expect(model.turns.find((t) => t.seq === 100)!.rows).toHaveLength(1);
  });

  it('認不出是哪一輪的句子（插話）：留在原來那一輪', () => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), [
        script.running(),
        ...script.human('history-100', '開頭'),
        ...script.human('history-104', '插話'),
        script.completed(),
      ]),
      script,
      view([turn(2)], { digests: [digest(1)] }),
    );
    expect(traceModel(state).turns.find((t) => t.seq === 100)!.rows).toHaveLength(2);
  });

  it.each([
    [
      '子代理來信',
      { kind: 'agent-message' as const, senderSessionId: 's', runId: 'r', text: '回報' },
    ],
    ['結算通知', { kind: 'notice' as const, source: 'subagent-settled' as const }],
  ])('%s開的那一輪也認得', (_name, opener) => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), []),
      script,
      view([turn(2)], { digests: [digest(1)] }),
    );
    const mail = { ...opener, id: 'history-100' };
    const model = traceModel({ ...state, entries: [mail] });
    expect(model.turns[0]!.seq).toBe(100);
    expect(model.digests).toHaveLength(0);
  });

  it('沒有已載入內文的摘要仍留在摘要區', () => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), [
        script.running(),
        ...script.human('history-200', '第二句'),
        script.completed(),
      ]),
      script,
      view([turn(3)], { digests: [digest(1), digest(2)] }),
    );
    const model = traceModel(state);
    expect(model.digests.map((d) => d.seq)).toEqual([100]);
    expect(model.turns.map((t) => t.seq)).toEqual([200, 300]);
  });

  it('「看這一輪」落在已經成組的摘要輪：照樣先拉；拉失敗在上面講原因', async () => {
    const trajectoryTurn = vi.fn(async () => ({
      kind: 'rejected' as const,
      code: 'invalid_argument',
      message: '拉不到',
    }));
    function Probe() {
      const api = useRightSidebar();
      return (
        <button type="button" onClick={() => api?.revealTurn(100)}>
          看這一輪
        </button>
      );
    }
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar
        sources={{
          conversation: createConversationStore(reloaded()),
          trajectoryPull: createTrajectoryPuller({ trajectoryTurn }, 't'),
        }}
      >
        <RightSidebarToggle />
        <Probe />
      </WithRightSidebar>,
    );
    await act(async () => {});
    trajectoryTurn.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await act(async () => {});
    expect(trajectoryTurn).toHaveBeenCalledWith('t', { seq: 100 }, expect.anything());
    expect(screen.getByTestId('trace-reveal-notice').textContent).toContain('拉不到');
    expect(isOpen(groups()[3]!)).toBe(true);
  });
});

describe('判斷的兩個方向', () => {
  function live(state: ConversationState, puller?: ReturnType<typeof createTrajectoryPuller>) {
    const store = createConversationStore(state);
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    function Probe() {
      const api = useRightSidebar();
      return (
        <button type="button" onClick={() => api?.revealTurn(100)}>
          看這一輪
        </button>
      );
    }
    render(
      <WithRightSidebar sources={{ conversation: store, trajectoryPull: puller }}>
        <RightSidebarToggle />
        <Probe />
      </WithRightSidebar>,
    );
    return store;
  }
  const rounds = (n: number) => scenario(Array.from({ length: n }, () => ({}))).state;

  it('停在最上面、什麼都沒打開：新的一輪進來，畫的組數不變', async () => {
    const store = live(rounds(TURN_PAGE));
    await act(async () => {});
    await act(async () => store.set(rounds(TURN_PAGE + 1)));
    expect(groups()).toHaveLength(TURN_PAGE);
  });

  it('已經往下捲、什麼都沒打開：新的一輪進來，最舊那一組不被擠掉', async () => {
    const store = live(rounds(TURN_PAGE));
    await act(async () => {});
    screen.getByTestId('right-sidebar-panel-trace').scrollTop = 80;
    await act(async () => store.set(rounds(TURN_PAGE + 1)));
    expect(groups()).toHaveLength(TURN_PAGE + 1);
  });

  it('「看這一輪」落在細節已經有的輪：不另外拉', async () => {
    const trajectoryTurn = vi.fn(() => new Promise<never>(() => {}));
    live(rounds(2), createTrajectoryPuller({ trajectoryTurn }, 't'));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await act(async () => {});
    expect(trajectoryTurn).not.toHaveBeenCalled();
  });

  it('打開的組不是只有摘要的：給了拉取進度也不畫載入鈕', () => {
    render(
      <TurnGroup
        turn={{ key: 'k', rows: [], legacy: true }}
        latest={false}
        open
        onToggle={() => {}}
        names={new Map()}
        missing={undefined}
        revealed={false}
        onLocate={() => {}}
        pullStatus={{ kind: 'idle' }}
        onPull={() => {}}
      />,
    );
    expect(screen.queryByTestId('trace-pull')).toBeNull();
  });

  it('摘要不滿一頁、沒有略掉的：不畫「顯示更早的摘要」也不寫略掉幾輪', async () => {
    mount(scenario([{}], { digests: { digests: [digest(1, { seq: 1 })] } }).state);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /更早的 1 輪/ }));
    expect(screen.queryByTestId('trace-more-digests')).toBeNull();
    expect(screen.queryByTestId('trace-omitted')).toBeNull();
  });

  it('只有連摘要都沒留下的輪：摘要區照樣畫', async () => {
    mount(scenario([{}], { digests: { omitted: 3 } }).state);
    await act(async () => {});
    expect(screen.getByTestId('trace-digests')).toBeTruthy();
  });

  it('進行中、沒有任何呼叫、有 server 時鐘：耗時照算', async () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(T + 4_000);
    const script = new Script();
    mount(
      withTrajectory(
        reduceAll(emptyConversation(), [script.running()]),
        script,
        view([turn(1, { end: undefined, durationMs: undefined })]),
      ),
    );
    await act(async () => {});
    expect(screen.getAllByTestId('trace-stat')[0]!.textContent).toBe('耗時3 秒');
  });

  it.each([
    [{ calls: 2 }, '整條對話模型 2 次'],
    [{ modelMs: 3_000 }, '整條對話模型 3 秒'],
    [{ toolMs: 3_000 }, '整條對話工具 3 秒（加總）'],
  ])('「整條對話」只有 %o：寫 %s', (overview, text) => {
    render(<OverviewView overview={overview} />);
    expect(screen.getByTestId('trace-overview').textContent).toBe(text);
  });

  it('主數字的數字不降級，只有單位降級', async () => {
    mount(scenario([{ durationMs: 3_000 }]).state);
    await act(async () => {});
    const value = screen.getAllByTestId('trace-stat')[0]!.querySelector('dd')!;
    expect([...value.querySelectorAll('span.text-ui')].map((el) => el.textContent).join('')).toBe(
      ' 秒',
    );
  });

  it.each([
    ['結算通知', { kind: 'notice' as const, source: 'subagent-settled' as const }],
    [
      '子代理來信',
      { kind: 'agent-message' as const, senderSessionId: 's', runId: 'r', text: '回報' },
    ],
  ])('沒有投影、更早的組由%s開頭：拿它當標題', async (_name, opener) => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:2', '新的'),
      script.completed(),
    ]);
    mount({ ...state, entries: [{ ...opener, id: 'x' }, ...state.entries] });
    await act(async () => {});
    expect(within(groups()[1]!).getByTestId('trace-turn-title').textContent).not.toBe('更早的內容');
  });

  it('即時的開輪句只帶位置、沒有 history 鍵：照位置歸到只有摘要的那一輪', () => {
    const script = new Script();
    const state = withTrajectory(
      reduceAll(emptyConversation(), []),
      script,
      view([turn(2)], { digests: [digest(1)] }),
    );
    const live = { kind: 'human' as const, id: 'inbox:a', inboxId: 'a', text: '舊', turnSeq: 100 };
    expect(traceModel({ ...state, entries: [live] }).turns[0]!.seq).toBe(100);
  });

  it('沒有掛著中斷：標頭沒有 `waiting` 這一格', () => {
    const { state } = scenario([{}]);
    expect('waiting' in traceModel(state).turns.at(-1)!.head!).toBe(false);
  });

  it('別的輪只有摘要、「看這一輪」指到細節已經有的那一輪：不拉', async () => {
    const trajectoryTurn = vi.fn(() => new Promise<never>(() => {}));
    function Probe() {
      const api = useRightSidebar();
      return (
        <button type="button" onClick={() => api?.revealTurn(400)}>
          看這一輪
        </button>
      );
    }
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar
        sources={{
          conversation: createConversationStore(reloaded()),
          trajectoryPull: createTrajectoryPuller({ trajectoryTurn }, 't'),
        }}
      >
        <RightSidebarToggle />
        <Probe />
      </WithRightSidebar>,
    );
    await act(async () => {});
    trajectoryTurn.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await act(async () => {});
    expect(trajectoryTurn).not.toHaveBeenCalled();
  });

  it('沒有 `turn/start` 位置的組：內文沒載入的呼叫不畫定位鈕', () => {
    render(
      <TurnGroup
        turn={{
          key: 'k',
          legacy: true,
          rows: [
            {
              kind: 'call',
              key: 'call-1',
              target: undefined,
              n: 1,
              time: T,
              toolCount: 0,
              retryCount: 0,
              system: 'none',
              header: 'none',
              hasContent: true,
              loaded: false,
            },
          ],
        }}
        latest
        open={false}
        onToggle={() => {}}
        names={new Map()}
        missing={undefined}
        revealed={false}
        onLocate={() => {}}
        canLoadThrough
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^模型呼叫 #1/ }));
    expect(screen.queryByRole('button', { name: new RegExp(TRACE_LOCATE_LABEL) })).toBeNull();
  });
});

describe('載入細節之後的焦點', () => {
  /** `n` 句話；推送只有第 `n` 輪的細節，前面都是摘要（內文在對話裡，各自成一組）。`pending` 是投影還沒跟上的一句。 */
  function history(n: number, pending = false): ConversationState {
    const script = new Script();
    const frames: Event[] = [];
    for (let i = 1; i <= n; i += 1) {
      frames.push(
        script.running(),
        ...script.human(`history-${i * 100}`, `第 ${i} 句`),
        ...script.ai(`a${i}`, { text: `第 ${i} 則回覆` }),
        script.completed(),
      );
    }
    if (pending) frames.push(script.running(), ...script.human('inbox:new', '新的一句'));
    const last = turn(n, {
      calls: [
        call(n * 10, {
          reply: {
            seq: n * 10 + 1,
            time: T,
            messageId: `run-a${n}`,
            textChars: 1,
            reasoningChars: 0,
            toolCalls: 0,
          },
        }),
      ],
    });
    return withTrajectory(
      reduceAll(emptyConversation(), frames),
      script,
      view([last], { digests: Array.from({ length: n - 1 }, (_, i) => digest(i + 1)) }),
    );
  }

  /** 打開最舊那一輪、按「載入這一輪的細節」；拉取停著，等呼叫端放行。 */
  async function loading() {
    const waiting = new Map<number, () => void>();
    const puller = createTrajectoryPuller(
      {
        trajectoryTurn: (_thread, query) =>
          new Promise((resolve) => {
            const n = query.seq! / 100;
            waiting.set(query.seq!, () =>
              resolve({ kind: 'ok', result: { turns: [turn(n)], seq: 9_000 } }),
            );
          }),
      },
      't',
    );
    const store = createConversationStore(history(TURN_PAGE));
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(open));
    render(
      <WithRightSidebar sources={{ conversation: store, trajectoryPull: puller }}>
        <RightSidebarToggle />
      </WithRightSidebar>,
    );
    await act(async () => {});
    const oldest = () => groups().find((g) => g.getAttribute('data-seq') === '100');
    fireEvent.click(rowButton(oldest()!));
    const button = within(oldest()!).getByRole('button', { name: TRACE_PULL_LABEL });
    button.focus();
    fireEvent.click(button);
    await act(async () => {});
    const arrive = () => act(async () => waiting.get(100)!());
    return { store, oldest, arrive };
  }

  it('讀取中那一輪被擠到「顯示更早的輪」後面：拉回來照樣展開，焦點落在它的標題', async () => {
    const { store, oldest, arrive } = await loading();
    // 先是投影還沒跟上的一句，下一次更新直接多出兩輪。
    await act(async () => store.set(history(TURN_PAGE, true)));
    await act(async () => store.set(history(TURN_PAGE + 2)));
    expect(oldest()).toBeUndefined();
    await arrive();
    expect(document.activeElement).toBe(oldest()!.querySelector('[data-reveal-target]'));
  });

  it('讀取中讀者已經把焦點放到別處：拉回來不搶，也不把那一輪打開', async () => {
    const { oldest, arrive } = await loading();
    fireEvent.click(rowButton(oldest()!));
    const outside = document.body.appendChild(document.createElement('input'));
    outside.focus();
    await arrive();
    expect(document.activeElement).toBe(outside);
    expect(isOpen(oldest()!)).toBe(false);
    outside.remove();
  });
});
