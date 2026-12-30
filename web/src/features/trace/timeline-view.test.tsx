import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OVERVIEW_COST_LABEL, OverviewView } from '@/features/trace/overview-view';
import { serverClock } from '@/shared/connection/server-clock';

import { type TimelineSpan, placeSpan } from './timeline';

const packed = vi.hoisted(() => ({ calls: 0 }));
vi.mock('./timeline', async (importOriginal) => {
  const original = await importOriginal<typeof import('./timeline')>();
  return {
    ...original,
    packLanes: (spans: readonly TimelineSpan[]) => {
      packed.calls += 1;
      return original.packLanes(spans);
    },
  };
});
import { TurnTimeline, type TurnTimelineProps, spanText, timelineSummary } from './timeline-view';
import { clockText, durationText } from './trajectory-view';

const T = 1_700_000_000_000;
const AXIS = { start: T, end: T + 1_000 };

function span(key: string, patch: Partial<TimelineSpan> = {}): TimelineSpan {
  return { key, kind: 'tool', name: key, start: T, end: T + 100, rowKey: key, ...patch };
}

const placed = (s: TimelineSpan) => placeSpan(s, AXIS);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('spanText：段的名稱', () => {
  it('收了、正常：起訖、名稱、耗時，沒有狀態', () => {
    expect(spanText(placed(span('call-1', { kind: 'call', name: '模型呼叫 #1' })))).toBe(
      `${clockText(T)}–${clockText(T + 100)} 模型呼叫 #1，耗時 ${durationText(100)}`,
    );
  });

  it.each([
    ['進行中的呼叫', { kind: 'call', end: undefined }, '進行中', true],
    ['進行中的工具', { kind: 'tool', end: undefined }, '進行中', true],
    ['未決的核准', { kind: 'approval', end: undefined }, '還沒決定', true],
    ['決定了的核准', { kind: 'approval' }, undefined, false],
    ['失敗的呼叫', { kind: 'call-error' }, '失敗', false],
    ['失敗的工具', { kind: 'tool-error' }, '失敗', false],
    ['中止的呼叫', { kind: 'call-aborted' }, '中止', false],
    ['重試前的等待', { kind: 'retry-wait' }, undefined, false],
  ] as const)('%s', (_name, patch, status, open) => {
    const text = spanText(placed(span('x', patch)));
    const end = open ? '現在' : clockText(T + 100);
    const duration = durationText(open ? 1_000 : 100);
    expect(text).toBe(
      `${clockText(T)}–${end} x，耗時 ${duration}` + (status === undefined ? '' : `，${status}`),
    );
  });
});

describe('timelineSummary：圖的名稱', () => {
  it('沒有輪號、沒有工具、沒有核准：不寫輪號、不寫核准、不寫最久的工具；重試前的等待不算呼叫', () => {
    expect(
      timelineSummary(undefined, [
        placed(span('call-1', { kind: 'call' })),
        placed(span('retry-1-1', { kind: 'retry-wait' })),
      ]),
    ).toBe('這一輪的執行時間線：1 次模型呼叫、0 個工具');
  });

  it('最久的工具：比的是耗時，不是開始或收尾的時刻', () => {
    const long = span('long', { start: T, end: T + 300 });
    const short = span('short', { start: T + 500, end: T + 600 });
    const expected = `第 2 輪的執行時間線：0 次模型呼叫、2 個工具，最久的工具是 long（${durationText(300)}）`;
    expect(timelineSummary(2, [placed(long), placed(short)])).toBe(expected);
    expect(timelineSummary(2, [placed(short), placed(long)])).toBe(expected);
  });
});

function renderTimeline(patch: Partial<TurnTimelineProps> = {}) {
  let props: TurnTimelineProps = {
    spans: [],
    number: 1,
    time: T,
    endTime: T + 1_000,
    running: false,
    onSpan: () => {},
    ...patch,
  };
  const view = render(<TurnTimeline {...props} />);
  return {
    ...view,
    update: (next: Partial<TurnTimelineProps>) => {
      props = { ...props, ...next };
      view.rerender(<TurnTimeline {...props} />);
    },
  };
}

const button = (key: string) =>
  screen
    .getAllByTestId('trace-timeline-span')
    .find((element) => element.getAttribute('data-key') === key)!;

describe('TurnTimeline：畫法', () => {
  it('還沒收的段標 data-open；收了的不標', () => {
    renderTimeline({ spans: [span('a'), span('b', { end: undefined })] });
    expect(button('a').hasAttribute('data-open')).toBe(false);
    expect(button('b').hasAttribute('data-open')).toBe(true);
  });

  it('滑過一段：只有其他段淡掉；離開後都不淡', () => {
    renderTimeline({ spans: [span('a'), span('b')] });
    for (const key of ['a', 'b']) expect(button(key).className).not.toContain('opacity-30');
    fireEvent.mouseEnter(button('a'));
    expect(button('a').className).not.toContain('opacity-30');
    expect(button('b').className).toContain('opacity-30');
    fireEvent.mouseLeave(button('a'));
    for (const key of ['a', 'b']) expect(button(key).className).not.toContain('opacity-30');
  });

  it('失敗與中止的段與圖例有斜紋；其他的沒有', () => {
    renderTimeline({
      spans: [
        span('ok', { kind: 'call' }),
        span('err', { kind: 'call-error' }),
        span('stop', { kind: 'call-aborted' }),
        span('bad', { kind: 'tool-error' }),
        span('fine'),
      ],
    });
    const hatched = (element: HTMLElement) => element.style.backgroundImage.includes('repeating');
    const bar = (key: string) => within(button(key)).getByTestId('trace-timeline-bar');
    expect(['ok', 'err', 'stop', 'bad', 'fine'].map((key) => hatched(bar(key)))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    const legend = screen.getAllByTestId('trace-timeline-legend');
    expect(
      legend.map((item) => [item.textContent, hatched(item.firstElementChild as HTMLElement)]),
    ).toEqual([
      ['失敗', true],
      ['中止', true],
    ]);
  });

  it('圖例只列失敗、中止、重試前的等待，用到才列', () => {
    const labels = () =>
      screen.queryAllByTestId('trace-timeline-legend').map((item) => item.textContent);
    const { update } = renderTimeline({
      spans: [span('a', { kind: 'call' }), span('b'), span('c', { kind: 'approval' })],
    });
    expect(labels()).toEqual([]);
    update({ spans: [span('r', { kind: 'retry-wait' })] });
    expect(labels()).toEqual(['重試前的等待']);
    update({ spans: [span('e', { kind: 'tool-error' })] });
    expect(labels()).toEqual(['失敗']);
  });

  it('每一類左邊寫名稱與秒數；摺掉呼叫時寫下限', () => {
    const lane = () => [
      screen.getByTestId('trace-timeline-lane-name').textContent,
      screen.getByTestId('trace-timeline-lane-seconds').textContent,
    ];
    const { update } = renderTimeline({
      spans: [span('a', { end: T + 400 }), span('b', { end: T + 1_000 })],
    });
    expect(lane()).toEqual(['工具', '1 秒']);
    expect(screen.getAllByTestId('trace-timeline-layer')).toHaveLength(2);
    update({ lowerBound: true });
    expect(lane()).toEqual(['工具', '下限 1 秒']);
    update({ lowerBound: false });
    expect(lane()).toEqual(['工具', '1 秒']);
  });
});

describe('TurnTimeline：鍵盤', () => {
  const spans = [span('call-1', { kind: 'call', start: T - 1 }), span('tool-b'), span('tool-a')];
  const key = (target: HTMLElement, name: string) => fireEvent.keyDown(target, { key: name });

  it('方向鍵一步一段，到頭就停在那裡（仍然攔下按鍵）；Home、End 到頭尾；其他鍵不管', () => {
    renderTimeline({ spans, time: T - 1 });
    button('call-1').focus();
    expect(key(button('call-1'), 'ArrowLeft')).toBe(false);
    expect(key(button('call-1'), 'ArrowUp')).toBe(false);
    expect(document.activeElement).toBe(button('call-1'));
    key(button('call-1'), 'ArrowDown');
    expect(document.activeElement).toBe(button('tool-a'));
    key(button('tool-a'), 'ArrowRight');
    expect(document.activeElement).toBe(button('tool-b'));
    expect(key(button('tool-b'), 'ArrowRight')).toBe(false);
    expect(key(button('tool-b'), 'ArrowDown')).toBe(false);
    expect(document.activeElement).toBe(button('tool-b'));
    key(button('tool-b'), 'ArrowUp');
    expect(document.activeElement).toBe(button('tool-a'));
    key(button('tool-a'), 'ArrowLeft');
    expect(document.activeElement).toBe(button('call-1'));
    key(button('call-1'), 'End');
    expect(document.activeElement).toBe(button('tool-b'));
    key(button('tool-b'), 'Home');
    expect(document.activeElement).toBe(button('call-1'));
    expect(key(button('call-1'), 'a')).toBe(true);
    expect(document.activeElement).toBe(button('call-1'));
  });
});

describe('TurnTimeline：軸跟著現在走', () => {
  it('進行中的輪每秒拿一次 server 時鐘，軸畫到現在', () => {
    vi.useFakeTimers();
    let now = T + 1_000;
    vi.spyOn(serverClock, 'now').mockImplementation(() => now);
    renderTimeline({ spans: [span('a', { start: T + 500, end: T + 600 })], running: true });
    expect(button('a').style.left).toBe('50%');
    now = T + 2_000;
    act(() => vi.advanceTimersByTime(1_000));
    expect(button('a').style.left).toBe('25%');
  });

  it('收尾的輪不跟著現在走，也不開計時器', () => {
    vi.useFakeTimers();
    let now = T + 4_000;
    const clock = vi.spyOn(serverClock, 'now').mockImplementation(() => now);
    renderTimeline({ spans: [span('a', { start: T + 500, end: T + 600 })] });
    expect(button('a').style.left).toBe('50%');
    const calls = clock.mock.calls.length;
    now = T + 8_000;
    act(() => vi.advanceTimersByTime(3_000));
    expect(clock.mock.calls.length).toBe(calls);
    expect(button('a').style.left).toBe('50%');
  });
});

describe('TurnTimeline：值相同就不重排泳道', () => {
  it('串流中每格都給一份值相同的新陣列：泳道只排一次', () => {
    const make = () => [span('a', { start: T + 500, end: T + 600 })];
    const { update } = renderTimeline({ spans: make() });
    const first = packed.calls;
    for (let i = 0; i < 5; i += 1) update({ spans: make() });
    expect(packed.calls).toBe(first);
  });
});

describe('TurnTimeline：props 變了要重畫', () => {
  const base = [span('a', { start: T + 500, end: T + 600 })];

  it('段、輪號、起點、輪尾、進行中', () => {
    vi.spyOn(serverClock, 'now').mockReturnValue(T + 2_000);
    const { update } = renderTimeline({ spans: base });
    expect(button('a').style.left).toBe('50%');
    update({ spans: [{ ...base[0]!, start: T + 250 }] });
    expect(button('a').style.left).toBe('25%');
    update({ number: 9 });
    expect(screen.getByRole('group').getAttribute('aria-label')).toMatch(/^第 9 輪/);
    update({ time: T - 1_000 });
    expect(button('a').style.left).toBe('62.5%');
    update({ endTime: T + 4_000 });
    expect(button('a').style.left).toBe('25%');
    update({ running: true });
    expect(button('a').style.left).toBe(`${(1_250 / 3_000) * 100}%`);
  });

  it('換了 onSpan：點下去叫新的那一個', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { update } = renderTimeline({ spans: base, onSpan: first });
    update({ onSpan: second });
    fireEvent.click(button('a'));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(base[0]);
  });
});

describe('OverviewView：沒有右側欄', () => {
  it('不畫「到成本分頁」', () => {
    render(<OverviewView overview={{ turns: 1 }} />);
    expect(screen.getByTestId('trace-overview')).toBeTruthy();
    expect(screen.queryByText(OVERVIEW_COST_LABEL)).toBeNull();
  });
});
