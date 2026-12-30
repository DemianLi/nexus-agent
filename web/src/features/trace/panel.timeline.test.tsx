import type { TrajectoryReply } from '@nexus/wire';
import {
  STATS_LEDGER_PROJECTION,
  STATS_LEDGER_VERSION,
  emptyConversation,
  reduceAll,
} from '@nexus/wire';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { toolTitle } from '@/features/tool';
import { TRACE_MORE_ROWS_LABEL } from '@/features/trace/groups';
import { REVEAL_HIGHLIGHT_MS } from '@/features/trace/row-flash';
import { OVERVIEW_COST_LABEL } from '@/features/trace/overview-view';
import { axeViolations } from '@/test/axe';
import { Script } from '@/test/conversation-frames';
import { registerTraceHooks, mountTrace as mount } from '@/test/right-sidebar';
import { meterTurn, meterView, withMeter } from '@/test/token-meter-fixtures';
import {
  call,
  decision,
  digest,
  projectionFrame,
  tool,
  turn,
  view,
  withTrajectory,
} from '@/test/trajectory-fixtures';
import { warmTracePanel } from '@/test/warm-deferred';
import { serverClock } from '@/shared/connection/server-clock';

warmTracePanel();
registerTraceHooks();

const T = 1_700_000_000_000;

const reply = (seq: number, messageId: string): TrajectoryReply => ({
  seq,
  time: T + seq,
  messageId,
  textChars: 5,
  reasoningChars: 0,
  toolCalls: 0,
});

const scrollIntoView = vi.fn();
beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

function conversation() {
  const script = new Script();
  const state = reduceAll(emptyConversation(), [
    script.running(),
    ...script.human('inbox:r1', '幫我看一下'),
    ...script.ai('a1', { text: '先看' }),
    script.started('c1', 'ls', { path: '/' }),
    script.started('c2', 'ls', { path: '/tmp' }),
    script.started('c3', 'grep', { pattern: 'x' }),
    script.finished('c1', 'ok'),
    script.finished('c2', 'ok'),
    script.failed('c3', '找不到'),
    script.completed(),
  ]);
  const trajectory = view([
    turn(0, {
      time: T,
      durationMs: 3_000,
      calls: [
        call(5, {
          time: T,
          endTime: T + 400,
          reply: reply(11, 'run-a1'),
          tools: [
            tool('c1', { time: T + 1_000, endTime: T + 2_000, durationMs: 1_000 }),
            tool('c2', { time: T + 1_100, endTime: T + 1_500, durationMs: 400 }),
            tool('c3', {
              name: 'grep',
              status: 'error',
              time: T + 1_200,
              endTime: T + 1_300,
              durationMs: 100,
            }),
          ],
        }),
      ],
      decisions: [
        decision('interrupt', 500, {
          approval: { tool: 'ls', callId: 'c1', outcome: 'allowed-once', decidedAt: T + 1_000 },
        }),
      ],
    }),
  ]);
  return { script, state: withTrajectory(state, script, trajectory) };
}

const spans = () => screen.getAllByTestId('trace-timeline-span');
const span = (key: string) => spans().find((element) => element.getAttribute('data-key') === key)!;
const row = (key: string) =>
  screen
    .getAllByTestId('trace-row')
    .find((element) => element.getAttribute('data-row-key') === key)!;

describe('觀測分頁：每輪的執行時間線', () => {
  it('直接畫在組標頭下：模型、等核准、工具三類；重疊的工具在同一類裡疊層', async () => {
    mount(conversation().state);
    await act(async () => {});
    expect(screen.queryByTestId('trace-timeline-toggle')).toBeNull();
    const lanes = screen.getAllByTestId('trace-timeline-lane');
    expect(
      lanes.map((lane) => [
        lane.getAttribute('data-group'),
        within(lane).getByTestId('trace-timeline-lane-name').textContent,
        within(lane).getByTestId('trace-timeline-lane-seconds').textContent,
        within(lane).getAllByTestId('trace-timeline-layer').length,
      ]),
    ).toEqual([
      ['model', '模型', '400 ms', 1],
      ['approval', '等核准', '500 ms', 1],
      ['tool', '工具', '1 秒', 3],
    ]);
    expect(span('tool-c3').getAttribute('data-kind')).toBe('tool-error');
    expect(
      screen.getAllByTestId('trace-timeline-legend').map((legend) => legend.textContent),
    ).toEqual(['失敗']);
  });

  it('五種工具還是只有「模型」「工具」兩類；畫面與報讀名稱沒有工具原名', async () => {
    const names = ['ls', 'grep', 'read_file', 'edit_file', 'write_file'];
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '幫我看一下'),
      ...script.ai('a1', { text: '先看' }),
      script.completed(),
    ]);
    const trajectory = view([
      turn(0, {
        time: T,
        durationMs: 3_000,
        calls: [
          call(5, {
            time: T,
            endTime: T + 400,
            reply: reply(11, 'run-a1'),
            tools: names.map((name, i) =>
              tool(name, { name, time: T + 500 + i * 10, endTime: T + 600 + i * 10 }),
            ),
          }),
        ],
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    expect(
      screen.getAllByTestId('trace-timeline-lane').map((lane) => lane.getAttribute('data-group')),
    ).toEqual(['model', 'tool']);
    const timeline = screen.getByTestId('trace-timeline');
    fireEvent.mouseEnter(span('tool-read_file'));
    const spoken = [
      timeline.textContent,
      ...within(timeline)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
      within(timeline).getByRole('group').getAttribute('aria-label'),
    ].join('\n');
    for (const name of names) expect(spoken).not.toMatch(new RegExp(`\\b${name}\\b`));
    expect(spoken).toContain(toolTitle('read_file'));
  });

  it('圖的名稱是一句總結：輪號、幾次呼叫、幾個工具、幾次等核准、最久的工具', async () => {
    mount(conversation().state);
    await act(async () => {});
    const timeline = screen.getByTestId('trace-timeline');
    expect(within(timeline).getByRole('group').getAttribute('aria-label')).toBe(
      `第 1 輪的執行時間線：1 次模型呼叫、3 個工具、1 次等核准，最久的工具是 ${toolTitle('ls')}（1 秒）`,
    );
  });

  it('摺掉呼叫的輪：秒數寫下限', async () => {
    const { script, state } = conversation();
    const trajectory = view([
      turn(0, {
        time: T,
        elided: { calls: 2 } as never,
        calls: [call(5, { time: T, endTime: T + 400, reply: reply(11, 'run-a1') })],
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    expect(
      screen.getAllByTestId('trace-timeline-lane-seconds').map((el) => el.textContent),
    ).toEqual(['下限 400 ms']);
  });

  it('重試那一段捲到它的模型呼叫列並高亮；點開看得到原因與等了幾秒', async () => {
    const { script, state } = conversation();
    const trajectory = view([
      turn(0, {
        time: T,
        durationMs: 3_000,
        calls: [
          call(5, {
            time: T,
            endTime: T + 2_500,
            reply: reply(11, 'run-a1'),
            retries: [
              {
                seq: 6,
                time: T + 100,
                retryId: 'r',
                retry: 1,
                maxRetries: 3,
                code: 'RATE_LIMIT',
                status: 429,
                waitedMs: 2_000,
              },
            ],
          }),
        ],
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    fireEvent.click(span('retry-5-1'));
    await act(async () => {});
    const target = row('call-5');
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(target);
    expect(target.hasAttribute('data-revealed')).toBe(true);
    expect(
      screen.queryAllByTestId('trace-row').filter((el) => el.dataset['kind'] === 'retry'),
    ).toHaveLength(0);
    expect(within(target).getByTestId('trace-call-retry-count').textContent).toBe('重試 1 次');
    expect(within(target).queryByTestId('trace-call-retry')).toBeNull();
    fireEvent.click(within(target).getAllByRole('button')[0]!);
    const detail = within(target).getByTestId('trace-call-retry').textContent!;
    expect(detail).toContain('重試 1/3');
    expect(detail).toContain('429');
    expect(detail).toContain('等了 2 秒');
  });

  it('點一段：捲到對應的列並高亮，過一陣子收掉', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount(conversation().state);
      await act(async () => {});
      scrollIntoView.mockClear();
      fireEvent.click(span('tool-c3'));
      await act(async () => {});
      const target = row('tool-c3');
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(target);
      expect(target.hasAttribute('data-revealed')).toBe(true);
      fireEvent.click(span('call-5'));
      await act(async () => {});
      expect(target.hasAttribute('data-revealed')).toBe(false);
      expect(row('call-5').hasAttribute('data-revealed')).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS);
      });
      expect(row('call-5').hasAttribute('data-revealed')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一段再點一次：亮過收掉之後再捲、再亮', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount(conversation().state);
      await act(async () => {});
      scrollIntoView.mockClear();
      fireEvent.click(span('tool-c3'));
      await act(async () => {});
      await act(async () => {
        vi.advanceTimersByTime(REVEAL_HIGHLIGHT_MS);
      });
      expect(row('tool-c3').hasAttribute('data-revealed')).toBe(false);
      fireEvent.click(span('tool-c3'));
      await act(async () => {});
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      expect(row('tool-c3').hasAttribute('data-revealed')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('點一段對不到任何列：不捲動，收著的更早的列照樣收著', async () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '幫我看一下'),
      ...script.ai('a1', { text: '先看' }),
      script.completed(),
    ]);
    const reminders = Array.from({ length: 230 }, (_, i) =>
      decision('reminder', 1000 + i, { tool: 'x', count: 1 }),
    );
    const trajectory = view([
      turn(0, {
        time: T,
        durationMs: 3_000,
        calls: [call(5, { time: T, endTime: T + 400, reply: reply(11, 'run-a1'), tools: [] })],
        looseTools: [
          tool('zz', { name: 'loose', time: T + 500, endTime: T + 900, durationMs: 400 }),
        ],
        decisions: reminders,
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    const more = () => screen.queryAllByRole('button', { name: new RegExp(TRACE_MORE_ROWS_LABEL) });
    expect(screen.getAllByTestId('trace-row')).toHaveLength(200);
    expect(more()).toHaveLength(1);
    scrollIntoView.mockClear();
    fireEvent.click(span('tool-zz'));
    await act(async () => {});
    expect(screen.getAllByTestId('trace-row')).toHaveLength(200);
    expect(more()).toHaveLength(1);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('等核准那一段捲到停下來的那一列', async () => {
    mount(conversation().state);
    await act(async () => {});
    fireEvent.click(span('approval-500'));
    await act(async () => {});
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(row('signal-500'));
  });

  it('鍵盤：只有一個 Tab 停點；方向鍵在段之間移動；Enter 同點擊', async () => {
    mount(conversation().state);
    await act(async () => {});
    const focusable = spans().filter((element) => element.tabIndex === 0);
    expect(focusable.map((element) => element.getAttribute('data-key'))).toEqual(['call-5']);
    focusable[0]!.focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(document.activeElement?.getAttribute('data-key')).toBe('approval-500');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.getAttribute('data-key')).toBe('tool-c3');
    expect(span('tool-c3').tabIndex).toBe(0);
    // 原生按鈕的 Enter 會送出 click；jsdom 不會，這裡照瀏覽器的行為送。
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    fireEvent.click(document.activeElement!);
    await act(async () => {});
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(row('tool-c3'));
    expect(row('tool-c3').hasAttribute('data-revealed')).toBe(true);
  });

  it('滑過或聚焦一段：其他段淡掉，圖下方寫這一段的名稱、起訖與耗時', async () => {
    mount(conversation().state);
    await act(async () => {});
    fireEvent.mouseEnter(span('tool-c2'));
    const dimmed = spans().filter((element) => element.hasAttribute('data-dimmed'));
    expect(dimmed).toHaveLength(spans().length - 1);
    expect(span('tool-c2').hasAttribute('data-dimmed')).toBe(false);
    const detail = screen.getByTestId('trace-timeline-detail').textContent!;
    expect(detail).toContain(toolTitle('ls'));
    expect(detail).toContain('耗時 400 ms');
    expect(detail).toBe(span('tool-c2').getAttribute('aria-label'));
    fireEvent.mouseLeave(span('tool-c2'));
    expect(spans().some((element) => element.hasAttribute('data-dimmed'))).toBe(false);
  });

  it('工具那一列沒載入（對話區沒有那一條）：改捲到它所屬的模型呼叫列', async () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '幫我看一下'),
      ...script.ai('a1', { text: '先看' }),
      script.completed(),
    ]);
    const trajectory = view([
      turn(0, {
        time: T,
        calls: [
          call(5, {
            time: T,
            endTime: T + 400,
            reply: reply(11, 'run-a1'),
            tools: [tool('gone', { time: T + 500, endTime: T + 600 })],
          }),
        ],
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    expect(row('tool-gone')).toBeUndefined();
    scrollIntoView.mockClear();
    fireEvent.click(span('tool-gone'));
    await act(async () => {});
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(row('call-5'));
    expect(row('call-5').hasAttribute('data-revealed')).toBe(true);
  });

  it('沒有段的組（沒叫過模型）：不畫時間線；只有摘要的組在 panel.pull.test.tsx', async () => {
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
    const trajectory = view([turn(4), turn(5, { calls: [call(50)] })], {
      digests: [digest(1), digest(2), digest(3)],
    });
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    const sections = screen
      .getAllByTestId('trace-turn')
      .filter((section) => !section.hasAttribute('data-legacy'));
    expect(
      sections.map((section) => [
        section.getAttribute('data-seq'),
        within(section).queryByTestId('trace-timeline') !== null,
      ]),
    ).toEqual([
      ['400', false],
      ['500', true],
    ]);
  });

  it.each([
    ['還在跑的輪', 'running'],
    ['停在核准點的輪', 'waiting'],
  ] as const)('%s：軸畫到 server 時鐘的現在', async (_name, mode) => {
    const clock = vi.spyOn(serverClock, 'now').mockReturnValue(T + 10_000);
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('inbox:r1', '幫我看一下'),
      ...script.ai('a1', { text: '先看' }),
      ...(mode === 'waiting' ? [script.approval('i1', 'ls'), script.completed()] : []),
    ]);
    const trajectory = view([
      turn(0, {
        time: T,
        ...(mode === 'running' ? { end: undefined, durationMs: undefined } : { durationMs: 1_000 }),
        calls: [call(5, { time: T + 5_000, endTime: T + 5_100, reply: reply(11, 'run-a1') })],
      }),
    ]);
    mount(withTrajectory(state, script, trajectory));
    await act(async () => {});
    expect(span('call-5').style.left).toBe('50%');
    clock.mockRestore();
  });

  it('收尾的輪：軸畫到輪尾，不跟著 server 時鐘', async () => {
    const clock = vi.spyOn(serverClock, 'now').mockReturnValue(T + 10_000);
    mount(conversation().state);
    await act(async () => {});
    expect(span('tool-c1').style.left).toBe('50%');
    clock.mockRestore();
  });

  it('沒有收合鈕：窄視窗也直接畫出來', async () => {
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    mount(conversation().state);
    await act(async () => {});
    expect(screen.getByTestId('trace-timeline')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /執行時間線/ })).toBeNull();
  });

  it('axe：總覽與時間線沒有違規', async () => {
    const { script, state } = conversation();
    mount(
      withMeter(
        reduceAll(state, [
          projectionFrame(script, STATS_LEDGER_PROJECTION, STATS_LEDGER_VERSION, {
            turns: 1,
            steps: 1,
            llmMs: 400,
            toolMs: 1_500,
          }),
        ]),
        script,
        meterView({ turns: [meterTurn(0, { toolCalls: 3, waitMs: 500 })] }),
      ),
    );
    await act(async () => {});
    expect(screen.getByTestId('trace-overview')).toBeTruthy();
    expect(screen.getByTestId('trace-timeline')).toBeTruthy();
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

describe('觀測分頁：會話總覽', () => {
  function withTotals(meter: boolean) {
    const { script, state } = conversation();
    const stats = reduceAll(state, [
      projectionFrame(script, STATS_LEDGER_PROJECTION, STATS_LEDGER_VERSION, {
        turns: 3,
        steps: 11,
        llmMs: 48_200,
        toolMs: 7_300,
      }),
    ]);
    return meter
      ? withMeter(stats, script, meterView({ turns: [meterTurn(0, { toolCalls: 6, waitMs: 0 })] }))
      : stats;
  }

  const fields = () =>
    screen
      .getAllByTestId('trace-overview-item')
      .map((item) => [item.getAttribute('data-field'), item.querySelector('dd')!.textContent]);

  it('在最上方畫六項；沒有核准時核准等待是 0', async () => {
    mount(withTotals(true));
    await act(async () => {});
    const overview = screen.getByTestId('trace-overview');
    expect(
      overview.compareDocumentPosition(screen.getAllByTestId('trace-turn-head')[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(fields()).toEqual([
      ['turns', '3'],
      ['calls', '11 次'],
      ['modelMs', '48 秒'],
      ['toolMs', '7 秒'],
      ['toolCalls', '6 次'],
      ['waitMs', '0 ms'],
    ]);
    expect(overview.textContent).not.toMatch(/token/i);
  });

  it('拿不到 token-meter：工具呼叫與核准等待不畫', async () => {
    mount(withTotals(false));
    await act(async () => {});
    expect(fields().map(([field]) => field)).toEqual(['turns', 'calls', 'modelMs', 'toolMs']);
  });

  it('底部有「到成本分頁」：按下去打開成本分頁', async () => {
    mount(withTotals(true));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: OVERVIEW_COST_LABEL }));
    await act(async () => {});
    expect(screen.getByRole('tab', { name: /成本/, selected: true })).toBeTruthy();
  });

  it('兩份都拿不到：不畫總覽', async () => {
    mount(conversation().state);
    await act(async () => {});
    expect(screen.queryByTestId('trace-overview')).toBeNull();
  });
});
