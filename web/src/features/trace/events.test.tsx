import { emptyConversation, reduceAll } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  ThreadEventsOutcome,
  ThreadRawEvent,
  TrajectoryDigest,
  TrajectoryView,
} from '@nexus/wire';

import { toast } from 'sonner';

import {
  EVENTS_EARLIER_LABEL,
  EVENTS_EMPTY_TEXT,
  EVENTS_FAILED_TEXT,
  EVENTS_LOADING_TEXT,
  EVENTS_MORE_LABEL,
  EventsSection,
  LOG_DOWNLOAD_FAILED_TEXT,
  LOG_DOWNLOAD_LABEL,
} from '@/features/trace/events';
import type { ThreadEventsSource } from '@/features/trace/events-source';
import { eventParts, eventSegments, eventTone } from '@/features/trace/events-view';
import { TURN_KIND_LABEL, clockText } from '@/features/trace/trajectory-view';
import { createConversationStore } from '@/shared/connection/conversation-store';
import { LAYOUT_KEY_PREFIX } from '@/shared/right-sidebar/layout';
import { Script } from '@/test/conversation-frames';
import { memoryStorage, WithRightSidebar } from '@/test/right-sidebar';
import { warmTracePanel } from '@/test/warm-deferred';

warmTracePanel();

/** 觀測分頁的事件區（#3946）：按輪切段、展開才請求、依類型排、下載鈕只在有權限時出現。 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const digest = (seq: number, patch: Partial<TrajectoryDigest> = {}): TrajectoryDigest => ({
  index: 0,
  seq,
  time: 1_700_000_000_000 + seq,
  kind: 'message',
  logical: true,
  callCount: 1,
  toolCount: 0,
  toolErrors: 0,
  subagentCount: 0,
  retryCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  ...patch,
});

const viewOf = (seqs: readonly number[], omitted = 0): TrajectoryView => ({
  digests: seqs.map((seq) => digest(seq)),
  omitted,
  turns: [],
});

const event = (seq: number, type = 'tool/call', data: unknown = { name: `t${seq}` }) =>
  ({ type, seq, time: 1_700_000_000_000 + seq, data }) satisfies ThreadRawEvent;

/** 固定回這幾頁的來源；頁用完之後的請求一直等。 */
function scripted(...pages: (ThreadEventsOutcome | Error)[]) {
  const page = vi.fn<ThreadEventsSource['page']>(async () => {
    const next = pages.shift();
    if (next === undefined) return new Promise<never>(() => {});
    if (next instanceof Error) throw next;
    return next;
  });
  const source: ThreadEventsSource = {
    page,
    logAccess: async () => false,
    downloadLog: async () => {
      throw new Error('no');
    },
  };
  return { source, page };
}

const ok = (events: ThreadRawEvent[], next: number | null): ThreadEventsOutcome => ({
  kind: 'ok',
  result: { events, next },
});

const openTurn = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

/** 假的日誌：`total` 筆、每筆一個 seq，照伺服器的分頁規則回。 */
function sourceOf(total: number, { access = false, pageSize = 100 } = {}) {
  const page = vi.fn(async (from: number): Promise<ThreadEventsOutcome> => {
    const events: ThreadRawEvent[] = [];
    for (let seq = from; seq < total && events.length < pageSize; seq += 1) events.push(event(seq));
    const last = events.at(-1);
    return {
      kind: 'ok',
      result: { events, next: last !== undefined && last.seq + 1 < total ? last.seq + 1 : null },
    };
  });
  const logAccess = vi.fn(async () => access);
  const downloadLog = vi.fn(async () => ({
    fileName: 't1.session.v1.jsonl',
    bytes: new TextEncoder().encode('{}\n'),
  }));
  const source: ThreadEventsSource = { page, logAccess, downloadLog };
  return { source, page, logAccess, downloadLog };
}

describe('按輪切段', () => {
  it('從每輪的 seq 讀到下一輪之前，最後一段讀到日誌尾；第一輪之前還有事件就多一段「更早」', () => {
    const segments = eventSegments({
      digests: [digest(10), digest(40)],
      omitted: 2,
      turns: [
        {
          ...digest(90, { kind: 'resume', logical: false }),
          inputs: [],
          calls: [],
          looseTools: [],
          decisions: [],
          unattributed: 0,
        },
      ],
    });
    expect(segments.map(({ from, to, number }) => ({ from, to, number }))).toEqual([
      { from: 0, to: 10, number: undefined },
      { from: 10, to: 40, number: 3 },
      { from: 40, to: 90, number: 4 },
      { from: 90, to: undefined, number: 4 },
    ]);
  });

  it('沒有軌跡投影時整份日誌一段，下載鈕照權限畫', async () => {
    expect(eventSegments(undefined)).toEqual([{ key: 'whole', whole: true, from: 0 }]);
    const { source, page } = sourceOf(3, { access: true });
    render(<EventsSection view={undefined} source={source} />);
    expect(await screen.findByRole('button', { name: LOG_DOWNLOAD_LABEL })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /全部/u }));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(3));
    expect(page.mock.calls.map((call) => call[0])).toEqual([0]);
  });

  it('第一輪就在日誌開頭時沒有「更早」', () => {
    expect(eventSegments(viewOf([0, 5])).map((segment) => segment.key)).toEqual([
      'turn-0',
      'turn-5',
    ]);
  });
});

describe('展開才請求', () => {
  it('上千筆事件的 thread：還沒展開不發請求，展開哪一段只請求那一段的範圍', async () => {
    const seqs = Array.from({ length: 50 }, (_, at) => at * 24);
    const { source, page } = sourceOf(1200);
    render(<EventsSection view={viewOf(seqs)} source={source} />);
    expect(screen.getAllByTestId('trace-event-segment')).toHaveLength(50);
    expect(page).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /第 8 輪/u }));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(24));
    expect(page).toHaveBeenCalledTimes(1);
    expect(page.mock.calls[0]?.[0]).toBe(7 * 24);
    const rows = screen.getAllByTestId('trace-event').map((row) => Number(row.dataset['seq']));
    expect(rows[0]).toBe(168);
    expect(rows.at(-1)).toBe(191);
    expect(screen.queryByTestId('trace-events-more')).toBeNull();

    // 收起再打開不重拉。
    fireEvent.click(screen.getByRole('button', { name: /第 8 輪/u }));
    fireEvent.click(screen.getByRole('button', { name: /第 8 輪/u }));
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('一段比一頁長時按「載入更多」接著拉，最後一段讀到日誌尾', async () => {
    const { source, page } = sourceOf(260, { pageSize: 100 });
    render(<EventsSection view={viewOf([0])} source={source} />);
    fireEvent.click(screen.getByRole('button', { name: /第 1 輪/u }));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(100));
    fireEvent.click(screen.getByTestId('trace-events-more'));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(200));
    fireEvent.click(screen.getByTestId('trace-events-more'));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(260));
    expect(page.mock.calls.map((call) => call[0])).toEqual([0, 100, 200]);
    expect(screen.queryByTestId('trace-events-more')).toBeNull();
  });

  it('被拒時說載入失敗、可以重試', async () => {
    const page = vi
      .fn<ThreadEventsSource['page']>()
      .mockResolvedValueOnce({ kind: 'rejected', code: 'thread_not_owned', message: 'no' })
      .mockResolvedValueOnce({ kind: 'ok', result: { events: [event(0)], next: null } });
    const source: ThreadEventsSource = {
      page,
      logAccess: async () => false,
      downloadLog: async () => {
        throw new Error('no');
      },
    };
    render(<EventsSection view={viewOf([0])} source={source} />);
    fireEvent.click(screen.getByRole('button', { name: /第 1 輪/u }));
    fireEvent.click(await screen.findByRole('button', { name: '重試' }));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(1));
    expect(page).toHaveBeenCalledTimes(2);
  });
});

describe('一段的載入狀態', () => {
  it('段標頭寫輪次、輪的種類與時間；「更早」那段沒有種類', () => {
    const { source } = scripted();
    render(<EventsSection view={viewOf([5, 9], 0)} source={source} />);
    const [earlier, first] = screen.getAllByTestId('trace-event-segment');
    expect(earlier?.textContent).toContain(EVENTS_EARLIER_LABEL);
    expect(earlier?.textContent).not.toContain(TURN_KIND_LABEL.message);
    expect(earlier?.querySelectorAll('.text-tip')).toHaveLength(0);
    expect(first?.textContent).toContain('第 1 輪');
    expect(first?.textContent).toContain(TURN_KIND_LABEL.message);
    expect(first?.textContent).toContain(clockText(1_700_000_000_005));
  });

  it('讀著的時候說載入中，讀到空的說沒有事件、不畫清單', async () => {
    let resolve: (outcome: ThreadEventsOutcome) => void = () => {};
    const page = vi.fn<ThreadEventsSource['page']>(() => new Promise((done) => (resolve = done)));
    const source: ThreadEventsSource = { ...scripted().source, page };
    render(<EventsSection view={viewOf([0])} source={source} />);
    openTurn(/第 1 輪/u);
    expect(await screen.findByText(EVENTS_LOADING_TEXT)).toBeTruthy();
    act(() => resolve(ok([], null)));
    expect(await screen.findByText(EVENTS_EMPTY_TEXT)).toBeTruthy();
    expect(screen.queryByText(EVENTS_LOADING_TEXT)).toBeNull();
    expect(within(screen.getByTestId('trace-event-segment')).queryByRole('list')).toBeNull();
    expect(screen.queryByText(EVENTS_FAILED_TEXT)).toBeNull();
  });

  it('請求拋錯是載入失敗；載入更多失敗後重試從斷的那筆接，已讀的留著', async () => {
    const { source, page } = scripted(
      ok([event(0), event(1)], 2),
      new Error('斷線'),
      ok([event(2)], null),
    );
    render(<EventsSection view={viewOf([0])} source={source} />);
    openTurn(/第 1 輪/u);
    fireEvent.click(await screen.findByRole('button', { name: EVENTS_MORE_LABEL }));
    expect(await screen.findByText(EVENTS_FAILED_TEXT)).toBeTruthy();
    expect(screen.getAllByTestId('trace-event')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: EVENTS_MORE_LABEL })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重試' }));
    await waitFor(() => expect(screen.getAllByTestId('trace-event')).toHaveLength(3));
    expect(page.mock.calls.map((call) => call[0])).toEqual([0, 2, 2]);
    expect(screen.queryByText(EVENTS_EMPTY_TEXT)).toBeNull();
    expect(screen.queryByText(EVENTS_FAILED_TEXT)).toBeNull();
  });

  it('沒有「載入更多」的三種情形：頁裡越過下一輪、伺服器說讀完了、下一筆已經是下一輪', async () => {
    const cases: [string, ThreadEventsOutcome][] = [
      ['越過', ok([event(3), event(4), event(5)], 6)],
      ['讀完', ok([event(3)], null)],
      ['到下一輪', ok([event(3), event(4)], 5)],
    ];
    for (const [name, outcome] of cases) {
      const { source } = scripted(outcome);
      render(<EventsSection view={viewOf([3, 5])} source={source} />);
      openTurn(/第 1 輪/u);
      await waitFor(() =>
        expect(screen.getAllByTestId('trace-event').length, name).toBeGreaterThan(0),
      );
      expect(screen.queryByRole('button', { name: EVENTS_MORE_LABEL }), name).toBeNull();
      expect(
        screen.getAllByTestId('trace-event').map((row) => row.dataset['seq']),
        name,
      ).not.toContain('5');
      cleanup();
    }
    const { source } = scripted(ok([event(3), event(4)], 5));
    render(<EventsSection view={viewOf([3, 9])} source={source} />);
    openTurn(/第 1 輪/u);
    expect(await screen.findByRole('button', { name: EVENTS_MORE_LABEL })).toBeTruthy();
  });

  it('收起再打開不重新請求', async () => {
    const { source, page } = scripted(ok([event(0)], null));
    render(<EventsSection view={viewOf([0])} source={source} />);
    openTurn(/第 1 輪/u);
    await screen.findByTestId('trace-event');
    openTurn(/第 1 輪/u);
    openTurn(/第 1 輪/u);
    await screen.findByTestId('trace-event');
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe('一筆一列、展開依類型排', () => {
  it('模型的訊息與 harness 的事件是兩種色調', () => {
    expect(eventTone('assistant/message')).toBe('conversation');
    expect(eventTone('tool/result')).toBe('conversation');
    expect(eventTone('model/usage')).toBe('harness');
    expect(eventTone('turn/start')).toBe('harness');
  });

  it('request/system 用 markdown，工具參數用程式碼區塊，用量用表格，其他用欄位表', () => {
    expect(
      eventParts(event(0, 'request/system', { system: '# 你是助理', reason: 'first' })),
    ).toEqual([
      { kind: 'markdown', text: '# 你是助理' },
      { kind: 'fields', rows: [['reason', 'first']] },
    ]);
    expect(
      eventParts(event(1, 'tool/call', { callId: 'c1', name: 'read', arguments: '{"path":"a"}' })),
    ).toEqual([
      { kind: 'code', label: '參數', text: '{\n  "path": "a"\n}' },
      {
        kind: 'fields',
        rows: [
          ['callId', 'c1'],
          ['name', 'read'],
        ],
      },
    ]);
    expect(
      eventParts(
        event(2, 'model/usage', { inputTokens: 1200, outputTokens: 30, totalTokens: 1230 }),
      ),
    ).toEqual([
      {
        kind: 'table',
        rows: [
          ['輸入 token', '1,200'],
          ['輸出 token', '30'],
          ['合計 token', '1,230'],
        ],
      },
    ]);
    expect(
      eventParts(
        event(3, 'tool/result', {
          callId: 'c1',
          isError: true,
          error: { message: '找不到檔案' },
          message: { type: 'tool', data: { content: 'ENOENT' } },
        }),
      ),
    ).toEqual([
      { kind: 'code', label: '結果', text: 'ENOENT' },
      { kind: 'code', label: '錯誤', text: '找不到檔案', tone: 'error' },
      {
        kind: 'fields',
        rows: [
          ['callId', 'c1'],
          ['isError', 'true'],
        ],
      },
    ]);
    expect(eventParts(event(4, 'turn/end', { reason: { kind: 'completed' } }))).toEqual([
      { kind: 'fields', rows: [['reason', '{"kind":"completed"}']] },
    ]);
  });

  it('展開一筆畫出它的內容，類型 tag 帶色調', async () => {
    const source: ThreadEventsSource = {
      page: async () => ({
        kind: 'ok',
        result: {
          events: [
            event(0, 'user/message', {
              message: { type: 'human', data: { content: '幫我看 **這個**' } },
              source: 'user',
            }),
            event(1, 'model/usage', { inputTokens: 1 }),
          ],
          next: null,
        },
      }),
      logAccess: async () => false,
      downloadLog: async () => {
        throw new Error('no');
      },
    };
    render(<EventsSection view={viewOf([0])} source={source} />);
    fireEvent.click(screen.getByRole('button', { name: /第 1 輪/u }));
    const [row, usage] = await screen.findAllByTestId('trace-event');
    if (row === undefined || usage === undefined) throw new Error('少了列');
    const harnessTag = within(usage).getByText('model/usage');
    expect(harnessTag.dataset['tone']).toBe('harness');
    expect(harnessTag.className).not.toContain('text-brand');
    expect(harnessTag.className).toContain('bg-secondary');
    const tag = within(row).getByText('user/message');
    expect(tag.dataset['tone']).toBe('conversation');
    expect(tag.className).toContain('text-brand');
    expect(tag.className).not.toContain('bg-secondary');
    fireEvent.click(within(row).getByRole('button'));
    const detail = within(row).getByTestId('trace-event-detail');
    expect(detail.querySelector('strong')?.textContent).toBe('這個');
    expect(detail.textContent).not.toContain('"content"');
  });

  it('工具的錯誤用錯誤的色調畫，結果不用', async () => {
    const { source } = scripted(
      ok(
        [
          event(0, 'tool/result', { error: { message: '壞了' } }),
          event(1, 'tool/result', { message: { data: { content: '好了' } } }),
        ],
        null,
      ),
    );
    render(<EventsSection view={viewOf([0])} source={source} />);
    openTurn(/第 1 輪/u);
    const rows = await screen.findAllByTestId('trace-event');
    for (const row of rows) fireEvent.click(within(row).getAllByRole('button')[0] as HTMLElement);
    expect(screen.getByText('壞了').closest('.text-destructive')).not.toBeNull();
    expect(screen.getByText('好了').closest('.text-destructive')).toBeNull();
  });
});

describe('下載日誌', () => {
  it('沒有權限時不畫鈕', async () => {
    const { source, logAccess } = sourceOf(3);
    render(<EventsSection view={viewOf([0])} source={source} />);
    await waitFor(() => expect(logAccess).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: LOG_DOWNLOAD_LABEL })).toBeNull();
  });

  it('換了來源之後，舊來源晚到的答覆不算數', async () => {
    let late: (ok: boolean) => void = () => {};
    const before: ThreadEventsSource = {
      ...scripted().source,
      logAccess: () => new Promise((done) => (late = done)),
    };
    const after: ThreadEventsSource = { ...scripted().source, logAccess: async () => false };
    const { rerender } = render(<EventsSection view={viewOf([0])} source={before} />);
    rerender(<EventsSection view={viewOf([0])} source={after} />);
    await act(async () => late(true));
    expect(screen.queryByRole('button', { name: LOG_DOWNLOAD_LABEL })).toBeNull();
  });

  it('有權限時畫鈕，按下去下載並交給瀏覽器存檔', async () => {
    const { source, downloadLog } = sourceOf(3, { access: true });
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<EventsSection view={viewOf([0])} source={source} />);
    fireEvent.click(await screen.findByRole('button', { name: LOG_DOWNLOAD_LABEL }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
    expect(downloadLog).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledTimes(1);
    expect((clicked.mock.contexts[0] as HTMLAnchorElement).download).toBe('t1.session.v1.jsonl');
  });

  it('下載失敗用 toast 說，鈕可以再按', async () => {
    const failed = vi.spyOn(toast, 'error').mockImplementation(() => 0);
    const source: ThreadEventsSource = {
      page: async () => ({ kind: 'ok', result: { events: [], next: null } }),
      logAccess: async () => true,
      downloadLog: async () => {
        throw new Error('會話日誌下載不了：403');
      },
    };
    render(<EventsSection view={viewOf([0])} source={source} />);
    const button = await screen.findByRole('button', { name: LOG_DOWNLOAD_LABEL });
    fireEvent.click(button);
    await waitFor(() => expect(failed).toHaveBeenCalledWith(LOG_DOWNLOAD_FAILED_TEXT));
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('觀測分頁', () => {
  async function renderPanel(events: ThreadEventsSource | undefined) {
    vi.stubGlobal('localStorage', memoryStorage());
    localStorage.setItem(
      LAYOUT_KEY_PREFIX + 't',
      JSON.stringify({ open: true, tabs: [{ kind: 'trace' }], active: 'trace' }),
    );
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('h-0', '你好'),
      ...script.ai('a-0', { text: '好' }),
    ]);
    render(
      <WithRightSidebar
        sources={{
          conversation: createConversationStore(state),
          ...(events === undefined ? {} : { threadEvents: events }),
        }}
      >
        {null}
      </WithRightSidebar>,
    );
    await act(async () => {});
  }

  it('有事件來源時畫事件區，沒有就不畫', async () => {
    await renderPanel(sourceOf(3).source);
    expect(await screen.findByRole('heading', { name: '事件' })).toBeTruthy();
    cleanup();
    await renderPanel(undefined);
    await screen.findByRole('region', { name: '對話的過程' });
    expect(screen.queryByRole('heading', { name: '事件' })).toBeNull();
  });
});
