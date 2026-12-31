/** 使用統計那一頁的「統計」：假的 serve 照路徑回，看畫面與點過去時送出去的東西。真的 serve 上的見 `e2e/usage-stats.e2e.ts`。 */

import type { ConversationHit, ConversationSearchSummary, UsageStatsReady } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { UsagePage } from '@/app/usage/page';
import { BUILDING_POLL_MS } from '@/features/conversation-search';
import { Numbers } from '@/features/usage-stats/stats';
import { TrendChart } from '@/features/usage-stats/trend-chart';
import { axeViolations } from '@/test/axe';

/** 台北 2026-12-29 12:00。 */
const AS_OF = Date.parse('2026-12-29T04:00:00Z');

/** 卡上已知答案的那一組：10 題、3 個帳號與 1 個嵌入、2 題沒答、1 題部分回答、失敗與中斷各 1。 */
const KNOWN: UsageStatsReady = {
  state: 'ready',
  asOf: AS_OF,
  labeling: true,
  unreadable: 0,
  unflushed: 0,
  turns: 10,
  users: { accounts: 3, embeds: 1 },
  outcomes: { completed: 8, failed: 1, interrupted: 1, open: 0 },
  statuses: { answered: 5, partial: 1, unanswered: 2 },
  unlabeledTurns: 4,
  unattributedTurns: 7,
  ratings: { positive: 6, negative: 9 },
  medianWaitMs: 2_500,
  topics: [
    { id: 'leave', label: '請假', disabled: false, turns: 5, unanswered: 2 },
    { id: 'old', label: '舊的', disabled: true, turns: 3, unanswered: 0 },
    { id: 'other', disabled: false, turns: 1, unanswered: 1 },
    { id: 'mystery', disabled: false, turns: 1, unanswered: 0 },
  ],
  trend: {
    day: [
      { date: '2026-12-24', turns: 4, users: 2 },
      { date: '2026-12-29', turns: 6, users: 3 },
    ],
    week: [
      { date: '2026-12-21', turns: 4, users: 2 },
      { date: '2026-12-28', turns: 6, users: 3 },
    ],
    month: [{ date: '2026-12-01', turns: 10, users: 4 }],
  },
};
const UNLABELED = {
  ...KNOWN,
  topics: [],
  statuses: { answered: 0, partial: 0, unanswered: 0 },
  unlabeledTurns: 10,
};
const EMPTY: UsageStatsReady = {
  ...UNLABELED,
  turns: 0,
  users: { accounts: 0, embeds: 0 },
  outcomes: { completed: 0, failed: 0, interrupted: 0, open: 0 },
  unlabeledTurns: 0,
  medianWaitMs: null,
  trend: { day: [], week: [], month: [] },
};
const SUMMARY: ConversationSearchSummary = {
  turns: 10,
  conversations: 1,
  restricted: false,
  asOf: AS_OF,
  timeZone: 'Asia/Taipei',
  unreadable: 0,
  unflushed: 0,
};

type Reply = { readonly status?: number; readonly body: unknown };
let stats: Reply[];
let summary: Partial<ConversationSearchSummary>;
let items: ConversationHit[];
let sent: { path: string; body: unknown }[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: AS_OF });
  stats = [{ body: KNOWN }];
  summary = {};
  items = [];
  sent = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fetch: typeof globalThis.fetch = async (input, init) => {
  const path = String(input);
  // 補貼見 `labels.test.tsx`；這裡一直不回，畫面上就沒有那一塊。
  if (path === 'admin/label-backfill') return new Promise(() => {});
  const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown);
  sent.push({ path, body });
  const reply = ((): Reply => {
    if (path.startsWith('admin/usage-stats')) return stats.length > 1 ? stats.shift()! : stats[0]!;
    if (path === 'auth/accounts') return { body: { accounts: [], creatableRoles: [] } };
    if (path === 'admin/turn-topics') return { body: { version: 1, topics: [] } };
    if (body === undefined) return { body: { timeZone: 'Asia/Taipei' } };
    return {
      body: {
        state: 'ready',
        searchId: 's',
        items,
        nextOffset: null,
        summary: { ...SUMMARY, ...summary },
      },
    };
  })();
  return Response.json(reply.body, { status: reply.status ?? 200 });
};

const asked = () =>
  sent.filter(({ path }) => path.startsWith('admin/usage-stats')).map(({ path }) => path);
const searched = () =>
  sent.flatMap(({ path, body }) =>
    path === 'admin/conversation-search' && body !== undefined
      ? [(body as { filter: Record<string, unknown> }).filter]
      : [],
  );
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const tab = (name: string) => screen.getByRole('tab', { name });
const region = (name: string) => screen.getByRole('region', { name });

async function open(onSignedOut = vi.fn()) {
  render(
    <main>
      <UsagePage fetch={fetch} onSignedOut={onSignedOut} />
    </main>,
  );
  // 最後才畫的那一塊。
  await screen.findByRole('region', { name: '其他數字' });
  return onSignedOut;
}

const WEEK = { from: '2026-12-23', to: '2026-12-29' };

describe('數字', () => {
  test('已知答案的一組：四個大數字、排行、小字', async () => {
    await open();
    expect(region('提問次數').textContent).toBe('提問次數10次');
    expect(region('使用人數').textContent).toBe('使用人數帳號 3 人嵌入 1 人');
    expect(region('順利完成比例').textContent).toBe('順利完成比例80%8／10');
    expect(region('無法回答率').textContent).toBe('無法回答率25%2／8部分回答1');
    const rows = within(region('常見問題')).getAllByRole('row');
    expect(rows.map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ['標籤', '次數', '占比', '無法回答'],
      ['請假', '5', '50%', '2'],
      ['舊的已停用', '3', '30%', '0'],
      ['其他', '1', '10%', '1'],
      ['mystery', '1', '10%', '0'],
    ]);
    expect(region('常見問題').textContent).toContain(
      '一題可以有多個標籤，各列加起來會超過總題數。有4題未標記',
    );
    expect(region('其他數字').textContent).toBe(
      '其他數字失敗1中斷1讚6倒讚9未歸屬7一題通常等多久2 秒',
    );
    expect(screen.queryByText(/標籤功能已關閉|讀不了|最近幾秒/u)).toBeNull();
    expect(screen.getByText(/^統計到 .*12:00$/u)).toBeTruthy();
    expect(asked()).toEqual(['admin/usage-stats?from=2026-12-23&to=2026-12-29']);
    expect(searched()).toEqual([]);
    expect(screen.queryByText('正在讀取…')).toBeNull();
    expect(document.querySelector('p:empty')).toBeNull();
    expect(
      [...document.querySelectorAll('button .text-stat')].map((node) => node.textContent),
    ).toEqual(['10']);
    // 沒有點過去，焦點不動。
    expect(document.activeElement).toBe(document.body);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  test('四個大數字先畫，趨勢圖與排行下一輪才畫', async () => {
    const page = (
      <Numbers
        stats={KNOWN}
        range={WEEK}
        today="2026-12-29"
        timeZone="UTC"
        onRefresh={vi.fn()}
        onOpen={vi.fn()}
      />
    );
    // 伺服器端的繪製只有第一輪。
    const first = renderToString(page);
    expect(first).toContain('無法回答率');
    expect(first).not.toMatch(/趨勢|常見問題/u);
    render(page);
    await screen.findByRole('region', { name: '趨勢' });
  });

  test('算不出來的說原因：沒有標籤、分母是 0、沒有等待時間', async () => {
    stats = [{ body: { ...UNLABELED, medianWaitMs: null } }];
    await open();
    expect(region('無法回答率').textContent).toBe('無法回答率還沒有資料可以算');
    expect(region('常見問題').textContent).toBe('常見問題管理標籤還沒有資料可以算有10題未標記');
    expect(region('其他數字').textContent).toContain('一題通常等多久還沒有資料可以算');
    cleanup();
    const outcomes = { completed: 0, failed: 0, interrupted: 0, open: 10 };
    stats = [{ body: { ...UNLABELED, outcomes } }];
    await open();
    expect(region('順利完成比例').textContent).toBe('順利完成比例還沒有資料可以算');
    cleanup();
    for (const status of ['answered', 'partial', 'unanswered']) {
      stats = [{ body: { ...KNOWN, statuses: { ...UNLABELED.statuses, [status]: 1 } } }];
      await open();
      expect(region('無法回答率').textContent).toContain(status === 'unanswered' ? '100%' : '0%');
      cleanup();
    }
  });

  test('標籤功能關著、有讀不了的、有沒寫完的：各寫一句，算得出來的照算', async () => {
    stats = [{ body: { ...KNOWN, labeling: false, unreadable: 2, unflushed: 1 } }];
    await open();
    for (const text of [
      '標籤功能已關閉。已經有標籤的照算。',
      '有 2 段對話讀不了，可能沒有算進來。',
      '可能少了最近幾秒的提問。',
    ]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(region('提問次數').textContent).toContain('10');
  });

  test.each([
    ['讀不了', { unreadable: 1 }],
    ['沒寫完', { unflushed: 1 }],
  ])('一題都沒有、又有%s的：不寫 0', async (_, missing) => {
    stats = [{ body: { ...EMPTY, ...missing } }];
    render(<UsagePage fetch={fetch} onSignedOut={vi.fn()} />);
    await screen.findByText('讀得到的對話裡，這段期間沒有人提問。');
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByRole('tabpanel').textContent).not.toMatch(/\b0\b/u);
  });

  test('真的沒有人問：是 0 次，圖上每一天都是 0', async () => {
    stats = [{ body: EMPTY }];
    await open();
    expect(region('提問次數').textContent).toBe('提問次數0次');
    expect(screen.getAllByRole('button', { name: /：0 次、0 人/u })).toHaveLength(7);
  });
});

describe('讀數字', () => {
  test('還在整理：寫進度，隔一下自動再問，好了就出來', async () => {
    vi.useFakeTimers({ now: AS_OF });
    stats = [
      { body: { state: 'building', done: 3, total: 10 } },
      { body: { state: 'building', done: 0, total: null } },
      { body: KNOWN },
    ];
    render(<UsagePage fetch={fetch} onSignedOut={vi.fn()} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('整理中（3／10 段）。')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS));
    expect(screen.getByText('整理中。')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS));
    expect(region('提問次數').textContent).toContain('10');
    expect(screen.queryByText(/整理中/u)).toBeNull();
  });

  test('整理到一半換到檢索：不再問', async () => {
    vi.useFakeTimers({ now: AS_OF });
    stats = [{ body: { state: 'building', done: 3, total: 10 } }];
    render(<UsagePage fetch={fetch} onSignedOut={vi.fn()} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(tab('對話檢索'));
    await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS * 3));
    expect(asked()).toHaveLength(1);
  });

  test.each<[string, Reply, RegExp]>([
    ['沒有保存對話', { body: { state: 'unavailable', reason: 'no-session-log' } }, /沒有保存對話/u],
    ['暫時讀不到', { body: { state: 'unavailable', reason: 'failed' } }, /現在讀不到/u],
    ['伺服器壞了', { status: 502, body: {} }, /沒有讀到/u],
    ['形狀不對', { body: {} }, /沒有讀到/u],
  ])('%s：說原因、不寫數字，再試一次就好', async (_, reply, text) => {
    stats = [reply];
    render(<UsagePage fetch={fetch} onSignedOut={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(text);
    expect(screen.queryByRole('region')).toBeNull();
    stats = [{ body: KNOWN }];
    press('再試一次');
    await screen.findByRole('region', { name: '提問次數' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('登入失效：交給外面，不寫錯誤', async () => {
    stats = [{ status: 401, body: {} }];
    const onSignedOut = vi.fn();
    render(<UsagePage fetch={fetch} onSignedOut={onSignedOut} />);
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('換日期：舊的數字先收掉；重新整理與切回來時留著，新的來了才換', async () => {
    const waiting: ((reply: object) => void)[] = [];
    const slow: typeof globalThis.fetch = async (input, init) => {
      if (!String(input).startsWith('admin/usage-stats')) return fetch(input, init);
      sent.push({ path: String(input), body: undefined });
      return new Promise((resolve) => void waiting.push((body) => resolve(Response.json(body))));
    };
    const answer = async (body: object) => {
      await waitFor(() => expect(waiting).toHaveLength(1));
      await act(async () => waiting.shift()!(body));
    };
    const shown = () => screen.queryByRole('region', { name: '提問次數' })?.textContent;
    render(<UsagePage fetch={slow} onSignedOut={vi.fn()} />);
    await screen.findByText('正在讀取…');
    await answer(KNOWN);
    expect(shown()).toContain('10');

    press('重新整理');
    expect(shown()).toContain('10');
    await answer({ ...KNOWN, turns: 11 });
    expect(shown()).toContain('11');

    fireEvent.click(tab('對話檢索'));
    fireEvent.click(tab('統計'));
    expect(shown()).toContain('11');
    await answer({ ...KNOWN, turns: 12 });
    expect(shown()).toContain('12');

    // 只換開始、只換結束都是另一段期間。
    press('最近 30 天');
    expect(shown()).toBeUndefined();
    expect(screen.getByText('正在讀取…')).toBeTruthy();
    press('自訂');
    fireEvent.change(screen.getByLabelText('結束日期'), { target: { value: '2026-12-29' } });
    await waitFor(() => expect(waiting).toHaveLength(3));
    // 晚到的舊回應不算。
    await act(async () => waiting[0]!({ ...KNOWN, turns: 77 }));
    expect(shown()).toBeUndefined();
    await act(async () => waiting[2]!({ ...KNOWN, turns: 13 }));
    expect(shown()).toContain('13');
    waiting.length = 0;
    fireEvent.change(screen.getByLabelText('結束日期'), { target: { value: '2026-12-28' } });
    expect(shown()).toBeUndefined();
    expect(asked().at(-1)).toBe('admin/usage-stats?to=2026-12-28');
  });
});

describe('點過去檢索', () => {
  const drills: [string, string, number, Record<string, unknown>][] = [
    ['提問次數', '提問次數 10 題', 10, {}],
    ['完成', '順利完成 8 題', 8, { outcomes: ['completed'] }],
    ['收尾', '已經收尾 10 題', 10, { outcomes: ['completed', 'failed', 'interrupted'] }],
    ['沒答', '無法回答 2 題', 2, { statuses: ['unanswered'] }],
    ['分母', '判斷得出答了沒 8 題', 8, { statuses: ['answered', 'partial', 'unanswered'] }],
    ['部分回答', '部分回答 1 題', 1, { statuses: ['partial'] }],
    ['標籤', '請假 5 題', 5, { topics: ['leave'] }],
    ['標籤沒答', '請假無法回答 2 題', 2, { topics: ['leave'], statuses: ['unanswered'] }],
    ['其他', '其他 1 題', 1, { topics: ['other'] }],
    ['未標記', '未標記 4 題', 4, { labeled: false }],
    ['失敗', '失敗 1 題', 1, { outcomes: ['failed'] }],
    ['中斷', '中斷 1 題', 1, { outcomes: ['interrupted'] }],
    ['讚', '讚 6 題', 6, { ratings: ['positive'] }],
    ['倒讚', '倒讚 9 題', 9, { ratings: ['negative'] }],
    ['未歸屬', '未歸屬 7 題', 7, { owners: [{ kind: 'none' }] }],
  ];
  test.each(drills)('%s：帶同樣的條件與截止時間直接查', async (_, name, turns, conditions) => {
    summary = { turns };
    await open();
    press(`${name}，到對話檢索查看`);
    await screen.findByText(`${String(turns)} 題，在 1 段對話裡`);
    expect(searched()).toEqual([{ ...WEEK, ...conditions, askedBefore: AS_OF }]);
    expect(screen.queryByText(/統計之後有更新/u)).toBeNull();
    expect(document.activeElement).toBe(tab('對話檢索'));
    expect(screen.getByText(/^只算 .*12:00 以前問的，跟統計同一刻。$/u)).toBeTruthy();
  });

  test('題數不一樣就寫統計之後有更新；沒權限看的算在一起', async () => {
    await open();
    summary = { turns: 3, restricted: true, outOfScopeTurns: 7 };
    press(/^提問次數 10 題/u);
    await screen.findByText('另有 7 題你沒有權限查看。');
    expect(screen.queryByText(/統計之後有更新/u)).toBeNull();
    fireEvent.click(tab('統計'));
    summary = { turns: 3, restricted: true, outOfScopeTurns: 8 };
    press(/^提問次數 10 題/u);
    await screen.findByText('統計之後有更新，統計那時是 10 題。');
  });

  test('再按查詢還是那一刻的；改了條件或日期就不帶截止時間，也不再跟統計比', async () => {
    await open();
    summary = { turns: 9 };
    press(/^失敗 1 題/u);
    await screen.findByText(/統計之後有更新/u);
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(2));
    expect(searched()[1]).toEqual(searched()[0]);
    fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value: '特休' } });
    expect(screen.queryByText(/^只算/u)).toBeNull();
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(3));
    expect(searched()[2]).toEqual({ ...WEEK, outcomes: ['failed'], keyword: '特休' });
    await waitFor(() => expect(screen.queryByText(/統計之後有更新/u)).toBeNull());

    fireEvent.click(tab('統計'));
    press(/^中斷 1 題/u);
    await waitFor(() => expect(searched()).toHaveLength(4));
    // 前一次打的關鍵字不留著。
    expect(searched()[3]).toEqual({ ...WEEK, outcomes: ['interrupted'], askedBefore: AS_OF });
    press('今天');
    expect(screen.queryByText(/^只算/u)).toBeNull();
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(5));
    expect(searched()[4]).toEqual({
      from: '2026-12-29',
      to: '2026-12-29',
      outcomes: ['interrupted'],
    });
  });

  test('過了半夜才點：日期照統計那時的', async () => {
    await open();
    vi.setSystemTime(AS_OF + 86_400_000);
    press(/^提問次數 10 題/u);
    await waitFor(() => expect(searched()).toHaveLength(1));
    expect(searched()[0]).toMatchObject(WEEK);
  });

  const day = () => screen.getByLabelText<HTMLInputElement>('開始日期').value;

  test('圖上的一天：檢索的日期是那一天，回統計還是整段；再到檢索，日期、結果與截止時間都還在，不重查', async () => {
    await open();
    summary = { turns: 4 };
    press(/^2026\/12\/24：4 次、2 人/u);
    const kept = () => {
      expect(button('自訂').getAttribute('aria-pressed')).toBe('true');
      expect(day()).toBe('2026-12-24');
      expect(screen.getByText('4 題，在 1 段對話裡')).toBeTruthy();
      expect(screen.getByText(/^只算/u)).toBeTruthy();
      expect(screen.queryByText(/統計之後有更新/u)).toBeNull();
      expect(searched()).toEqual([{ from: '2026-12-24', to: '2026-12-24', askedBefore: AS_OF }]);
    };
    await screen.findByText('4 題，在 1 段對話裡');
    kept();
    fireEvent.click(tab('統計'));
    expect(button('最近 7 天').getAttribute('aria-pressed')).toBe('true');
    expect(region('提問次數').textContent).toContain('10');
    fireEvent.click(tab('對話檢索'));
    kept();
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(2));
    expect(searched()[1]).toEqual(searched()[0]);
  });

  test('點過去之後在統計換日期：檢索的日期與截止時間不變；下一次點過去才換', async () => {
    await open();
    press(/^失敗 1 題/u);
    await screen.findByText('10 題，在 1 段對話裡');
    fireEvent.click(tab('統計'));
    press('今天');
    await waitFor(() => expect(asked()).toHaveLength(3));
    await screen.findByRole('region', { name: '其他數字' });
    fireEvent.click(tab('對話檢索'));
    expect(button('最近 7 天').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/^只算/u)).toBeTruthy();
    fireEvent.click(tab('統計'));
    expect(button('今天').getAttribute('aria-pressed')).toBe('true');
    press(/^中斷 1 題/u);
    expect(button('今天').getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(searched()).toHaveLength(2));
    expect(searched()[1]).toMatchObject({ from: '2026-12-29', outcomes: ['interrupted'] });
  });

  /** 檢索那一格寫的日期。 */
  const chosen = () =>
    within(screen.getByRole('group', { name: /^日期/u }))
      .getAllByRole('button', { pressed: true })
      .map((each) => each.textContent);
  /** 在統計換日期，再切回檢索。 */
  const changeInStats = (preset: string) => {
    fireEvent.click(tab('統計'));
    press(preset);
    expect(chosen()).toEqual([preset]);
    fireEvent.click(tab('對話檢索'));
  };

  test('點過去、改關鍵字再查，到統計換日期再切回：日期與題數都還是查的時候的；再查也一樣', async () => {
    await open();
    summary = { turns: 4 };
    press(/^2026\/12\/24：4 次/u);
    await screen.findByText('4 題，在 1 段對話裡');
    summary = { turns: 1 };
    fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value: '特休' } });
    expect(day()).toBe('2026-12-24');
    expect(screen.queryByText(/^只算/u)).toBeNull();
    press('查詢');
    await screen.findByText('1 題，在 1 段對話裡');
    changeInStats('最近 30 天');
    expect([chosen(), day()]).toEqual([['自訂'], '2026-12-24']);
    expect(screen.getByText('1 題，在 1 段對話裡')).toBeTruthy();
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(3));
    expect(searched()[2]).toEqual({ from: '2026-12-24', to: '2026-12-24', keyword: '特休' });
    expect(searched()[1]).toEqual(searched()[2]);
  });

  test('自己查過，到統計換日期再切回：日期與題數都還是查的時候的；再查也一樣', async () => {
    await open();
    summary = { turns: 6 };
    fireEvent.click(tab('對話檢索'));
    press('查詢');
    await screen.findByText('6 題，在 1 段對話裡');
    changeInStats('今天');
    expect(chosen()).toEqual(['最近 7 天']);
    expect(screen.getByText('6 題，在 1 段對話裡')).toBeTruthy();
    press('查詢');
    await waitFor(() => expect(searched()).toHaveLength(2));
    expect(searched()).toEqual([WEEK, WEEK]);
    // 在檢索換日期，統計一起換；之後在統計換，檢索還是自己的。
    press('最近 30 天');
    fireEvent.click(tab('統計'));
    expect(chosen()).toEqual(['最近 30 天']);
    changeInStats('今天');
    expect(chosen()).toEqual(['最近 30 天']);
  });

  test('檢索還沒查過：在統計換日期，檢索跟著換，照新的查', async () => {
    await open();
    changeInStats('今天');
    expect(chosen()).toEqual(['今天']);
    press('本月');
    changeInStats('今天');
    expect(chosen()).toEqual(['今天']);
    press('查詢');
    await waitFor(() => expect(searched()).toEqual([{ from: '2026-12-29', to: '2026-12-29' }]));
  });

  test('隨便按 200 步：檢索的日期沒被人在檢索改過時，寫的就是結果查的那一段', async () => {
    await open();
    const RANGES: Record<string, { from: string; to: string }> = {
      今天: { from: '2026-12-29', to: '2026-12-29' },
      '最近 7 天': WEEK,
      '最近 30 天': { from: '2026-11-30', to: '2026-12-29' },
      本月: { from: '2026-12-01', to: '2026-12-29' },
    };
    const shown = () =>
      RANGES[chosen()[0]!] ?? {
        from: day(),
        to: screen.getByLabelText<HTMLInputElement>('結束日期').value,
      };
    let seed = 3953;
    const pick = <T,>(from: readonly T[]): T => {
      seed = (seed * 48_271) % 2_147_483_647;
      return from[seed % from.length]!;
    };
    /** 結果查的那一段；沒有結果，或之後在檢索改過日期，就沒有得比。 */
    let answered: object | undefined;
    let compared = 0;
    const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
    for (let step = 0; step < 200; step += 1) {
      const before = searched().length;
      const inStats = tab('統計').getAttribute('aria-selected') === 'true';
      const move = pick(
        inStats ? ['bar', 'count', 'date', 'tab'] : ['search', 'keyword', 'date', 'tab'],
      );
      if (move === 'tab') fireEvent.click(tab(inStats ? '對話檢索' : '統計'));
      else if (move === 'date') {
        press(pick(Object.keys(RANGES)));
        if (!inStats) answered = undefined;
      } else if (move === 'keyword') {
        const value = String(step);
        fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value } });
      } else if (move === 'search') press('查詢');
      else if (move === 'count') press(/^提問次數 10 題/u);
      else {
        press('每週');
        const bars = screen.queryAllByRole('button', { name: /^2026.*查看$/u });
        if (bars.length > 0) fireEvent.click(pick(bars));
      }
      await settle();
      await settle();
      if (searched().length > before) {
        const { from, to } = searched().at(-1)!;
        answered = { from, to };
      }
      if (tab('對話檢索').getAttribute('aria-selected') === 'true' && answered !== undefined) {
        compared += 1;
        expect(shown(), `第 ${String(step)} 步 ${move}`).toEqual(answered);
      }
    }
    expect(compared).toBeGreaterThan(60);
  }, 60_000);

  test('唯讀檢視開著時回統計點別的題數：舊的對話收掉，看得到新的結果', async () => {
    items = [
      {
        threadId: 'a',
        title: '舊的對話',
        owner: { kind: 'none' },
        deleted: false,
        turnSeq: 0,
        askedAt: 0,
        topics: [],
        snippet: '片段',
        matched: 1,
      },
    ];
    await open();
    press(/^失敗 1 題/u);
    fireEvent.click(await screen.findByRole('button', { name: /^舊的對話/u }));
    expect(button('回到檢索結果')).toBeTruthy();
    fireEvent.click(tab('統計'));
    press(/^中斷 1 題/u);
    await waitFor(() => expect(searched()).toHaveLength(2));
    expect(screen.queryByRole('button', { name: '回到檢索結果' })).toBeNull();
    expect(await screen.findByRole('button', { name: /^舊的對話/u })).toBeTruthy();
    expect(document.activeElement).toBe(tab('對話檢索'));
  });

  test('在檢索換過日期：回統計就用那個日期', async () => {
    await open();
    press(/^2026\/12\/24：4 次/u);
    press('今天');
    fireEvent.click(tab('統計'));
    expect(button('今天').getAttribute('aria-pressed')).toBe('true');
    await waitFor(() =>
      expect(asked().at(-1)).toBe('admin/usage-stats?from=2026-12-29&to=2026-12-29'),
    );
  });
});

test('分頁：左右鍵切換，別的鍵不動；選到的那個才停得到 Tab', async () => {
  await open();
  const chosen = () =>
    screen
      .getAllByRole('tab')
      .map((each) => [
        each.textContent,
        each.getAttribute('aria-selected'),
        each.tabIndex,
        each.className.includes('bg-secondary'),
      ]);
  expect(chosen()).toEqual([
    ['統計', 'true', 0, true],
    ['對話檢索', 'false', -1, false],
  ]);
  fireEvent.keyDown(tab('統計'), { key: 'Enter' });
  expect(tab('統計').getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(tab('統計'), { key: 'ArrowRight' });
  expect(chosen()).toEqual([
    ['統計', 'false', -1, false],
    ['對話檢索', 'true', 0, true],
  ]);
  expect(document.activeElement).toBe(tab('對話檢索'));
  expect(button('查詢')).toBeTruthy();
  fireEvent.keyDown(tab('對話檢索'), { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(tab('統計'));
  expect(region('提問次數')).toBeTruthy();
});

describe('趨勢圖', () => {
  const texts = (kind: string) =>
    [...document.querySelectorAll(`[data-value="${kind}"]`)].map((node) => node.textContent);

  test('每天、每週、每月：格子與數字跟著換，加起來等於總數；沒人問的那天是 0', async () => {
    await open();
    const pressed = () =>
      within(screen.getByRole('group', { name: '多久一格' }))
        .getAllByRole('button')
        .map((each) => [
          each.getAttribute('aria-pressed'),
          each.querySelector('svg') !== null,
          each.className.includes('bg-secondary'),
        ]);
    const off = ['false', false, false];
    const on = ['true', true, true];
    expect(pressed()).toEqual([on, off, off]);
    expect(texts('turns')).toEqual(['0', '4', '0', '0', '0', '0', '6']);
    expect(texts('users')).toEqual(['0', '2', '0', '0', '0', '0', '3']);
    expect(document.querySelector('[data-halo]')).not.toBeNull();
    expect(document.querySelectorAll('[data-series="users"]')).toHaveLength(7);
    expect(screen.queryByText(/^指到就看得到/u)).toBeNull();
    press('每週');
    expect(pressed()).toEqual([off, on, off]);
    expect(texts('turns')).toEqual(['4', '6']);
    press('每月');
    expect(texts('turns')).toEqual(['10']);
    expect(texts('users')).toEqual(['4']);
    expect(document.querySelectorAll('[data-series="turns"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-series="users"]')).toHaveLength(1);
    expect(asked()).toHaveLength(1);
  });

  test('太長畫不出來、沒有可以畫的日子：各說一句', async () => {
    await open();
    press('自訂');
    fireEvent.change(screen.getByLabelText('開始日期'), { target: { value: '2020-01-01' } });
    await screen.findByText('這段期間太長，畫不出來。請縮短日期，或改看每週、每月。');
    press('每月');
    await screen.findByRole('slider', { name: '趨勢' });
    stats = [{ body: EMPTY }];
    fireEvent.change(screen.getByLabelText('開始日期'), { target: { value: '2027-02-01' } });
    await screen.findByText('這段期間沒有可以畫的日子。');
  });

  test('點與數字照右軸：兩軸的刻度不同時也對', async () => {
    await open();
    // 左軸頂是 8、右軸頂是 4；0 在 212、頂在 40。
    const heights = (kind: string, attribute: string) =>
      [...document.querySelectorAll(kind)].map((node) => Number(node.getAttribute(attribute)));
    expect(heights('circle[data-series="users"]', 'cy')).toEqual([
      212, 126, 212, 212, 212, 212, 83,
    ]);
    expect(heights('[data-value="users"]', 'y')).toEqual([203, 117, 203, 203, 203, 203, 74]);
    expect(heights('rect[data-series="turns"]', 'height')).toEqual([0, 86, 0, 0, 0, 0, 129]);
  });

  test('今天照 serve 的時區：台北剛過半夜，圖上就有今天', async () => {
    // 台北 2026-12-30 00:30，UTC 還是 29 日。
    const now = Date.parse('2026-12-29T16:30:00Z');
    vi.setSystemTime(now);
    stats = [{ body: { ...KNOWN, asOf: now } }];
    await open();
    expect(button(/^2026\/12\/30：0 次、0 人/u)).toBeTruthy();
  });

  const days = (count: number, turns = (index: number) => index) =>
    Array.from({ length: count }, (_, index) => {
      const date = new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
      return { from: date, to: date, turns: turns(index), users: 1 };
    });

  test('放不下：數字不寫在圖上；指到、點到、用鍵盤移到才寫出那一格的兩個數字；選到才有鈕，開的就是選到的', () => {
    const onOpen = vi.fn();
    render(<TrendChart buckets={days(100)} grain="day" onOpen={onOpen} />);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      width: 500,
    } as DOMRect);
    const slider = screen.getByRole('slider', { name: '趨勢' });
    const shown = () => screen.queryByText(/次、.*人$/u)?.textContent;
    const marks = () => document.querySelectorAll('[data-series="users"]').length;
    expect(texts('turns')).toEqual([]);
    expect(shown()).toBeUndefined();
    expect(marks()).toBe(0);
    expect(document.querySelector('[data-halo]')).toBeNull();
    expect(slider.getAttribute('aria-valuenow')).toBe('99');
    const hint = () => screen.queryByText(/^指到就看得到數字；按一下/u) !== null;
    const buttons = () => screen.queryAllByRole('button').map((each) => each.ariaLabel);
    expect([hint(), buttons()]).toEqual([true, []]);

    // 每格 5px。
    fireEvent.pointerMove(slider, { clientX: 112 });
    expect(shown()).toBe('2026/01/03：2 次、1 人');
    expect(marks()).toBe(1);
    expect(document.querySelectorAll('[data-cursor]')).toHaveLength(1);
    expect([hint(), buttons()]).toEqual([true, []]);
    fireEvent.pointerLeave(slider);
    expect(document.querySelector('[data-cursor]')).toBeNull();
    expect(shown()).toBeUndefined();
    fireEvent.pointerMove(slider, { clientX: 117 });
    fireEvent.click(slider, { clientX: 117 });
    expect([hint(), buttons()]).toEqual([false, ['2026/01/04 3 題，到對話檢索查看']]);
    expect(shown()).toBe('2026/01/04：3 次、1 人');
    fireEvent.pointerMove(slider, { clientX: 9_999 });
    expect(shown()).toBe('2026/04/10：99 次、1 人');
    fireEvent.pointerMove(slider, { clientX: 0 });
    expect(shown()).toBe('2026/01/01：0 次、1 人');
    expect([hint(), buttons()]).toEqual([true, []]);
    fireEvent.pointerLeave(slider);
    expect(shown()).toBe('2026/01/04：3 次、1 人');
    press('2026/01/04 3 題，到對話檢索查看');
    expect(onOpen).toHaveBeenLastCalledWith(days(4)[3]);

    fireEvent.pointerMove(slider, { clientX: 0 });
    const key = (name: string) => fireEvent.keyDown(slider, { key: name });
    key('ArrowRight');
    expect(slider.getAttribute('aria-valuetext')).toBe('2026/01/05：4 次、1 人');
    expect(shown()).toBe('2026/01/05：4 次、1 人');
    key('ArrowLeft');
    expect(slider.getAttribute('aria-valuenow')).toBe('3');
    key('Home');
    key('ArrowLeft');
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
    key('End');
    key('ArrowRight');
    expect(slider.getAttribute('aria-valuenow')).toBe('99');
    expect(key('a')).toBe(true);
    expect(slider.getAttribute('aria-valuenow')).toBe('99');
    key('Home');
    press('2026/01/01 0 題，到對話檢索查看');
    expect(onOpen).toHaveBeenLastCalledWith(days(1)[0]);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  test('鍵盤走到圖上就選最後一格；已經選過的不動', () => {
    render(<TrendChart buckets={days(100)} grain="day" onOpen={vi.fn()} />);
    const slider = screen.getByRole('slider');
    fireEvent.focus(slider);
    expect(screen.getByText('2026/04/10：99 次、1 人')).toBeTruthy();
    fireEvent.keyDown(slider, { key: 'Home' });
    fireEvent.focus(slider);
    expect(screen.getByText('2026/01/01：0 次、1 人')).toBeTruthy();
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(screen.getByText('2026/01/02：1 次、1 人')).toBeTruthy();
  });

  test('沒選過就按左鍵：從最後一格往前', () => {
    render(<TrendChart buckets={days(100)} grain="day" onOpen={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' });
    expect(screen.getByText('2026/04/09：98 次、1 人')).toBeTruthy();
  });

  test('放不放得下看寬度與數字有幾位；日期太密就隔幾格寫一個', () => {
    let resized: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(): void {}
        disconnect(): void {
          resized = undefined;
        }
      },
    );
    let width = 343;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    const { unmount } = render(
      <TrendChart buckets={days(12, () => 5)} grain="day" onOpen={vi.fn()} />,
    );
    const fits = () => screen.queryByRole('slider') === null;
    const ticks = () => document.querySelectorAll('[data-tick]').length;
    // 343 減兩軸剩 279，12 格一格 23.25，比 24 窄。
    expect(fits()).toBe(false);
    expect(ticks()).toBe(6);
    fireEvent.focus(screen.getByRole('slider'));
    expect(document.querySelector('[data-cursor]')).not.toBeNull();
    width = 360;
    act(() => resized!());
    expect(fits()).toBe(true);
    expect(document.querySelector('[data-cursor]')).toBeNull();
    // 藏起來時量到 0，照原本的。
    width = 0;
    act(() => resized!());
    expect(fits()).toBe(true);
    unmount();
    expect(resized).toBeUndefined();
    width = 360;
    render(<TrendChart buckets={days(7, () => 1_234_567)} grain="day" onOpen={vi.fn()} />);
    expect(fits()).toBe(false);
  });

  test('只有一天也看得到長條與點；兩軸從 0 起、共用格線', () => {
    render(<TrendChart buckets={[{ ...days(1)[0]!, turns: 3 }]} grain="day" onOpen={vi.fn()} />);
    const [bar] = document.querySelectorAll('[data-series="turns"]');
    const [dot] = document.querySelectorAll('[data-series="users"]');
    // 軸頂都是 4，0 在 212、頂在 40。
    expect([bar!.getAttribute('y'), bar!.getAttribute('height')]).toEqual(['83', '129']);
    expect(dot!.getAttribute('cy')).toBe('169');
  });

  test('只有一格又放不下數字：點照樣畫', () => {
    const [day] = days(1);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(80);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    render(<TrendChart buckets={[day!]} grain="day" onOpen={vi.fn()} />);
    expect(screen.getByRole('slider')).toBeTruthy();
    expect(document.querySelectorAll('[data-series="users"]')).toHaveLength(1);
  });
});
