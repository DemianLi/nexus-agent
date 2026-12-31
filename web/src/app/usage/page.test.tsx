/** 使用統計那一頁：假的 serve 照路徑回，看畫面與送出去的東西。統計那一格見 `stats.test.tsx`。真的 serve 上的見 `e2e/conversation-search.e2e.ts`。 */

import type { ConversationHit, ConversationSearchSummary, ConversationTurn } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { UsageDialog } from '@/app/usage/dialog';
import { UsagePage } from '@/app/usage/page';
import { BUILDING_POLL_MS } from '@/features/conversation-search/use-search';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const TOPICS = [
  { id: 'leave', label: '請假' },
  { id: 'pay', label: '薪資' },
  { id: 'old', label: '舊的', disabled: true },
  { id: 'gone', label: '併掉的', mergedInto: 'pay' },
];

const SUMMARY: ConversationSearchSummary = {
  turns: 1,
  conversations: 1,
  restricted: true,
  outOfScopeTurns: 0,
  asOf: 0,
  timeZone: 'Asia/Taipei',
  unreadable: 0,
  unflushed: 0,
};

const hit = (threadId: string, over: Partial<ConversationHit> = {}): ConversationHit => ({
  threadId,
  title: `標題 ${threadId}`,
  owner: { kind: 'account', userId: 'alice' },
  deleted: false,
  turnSeq: 0,
  askedAt: Date.parse('2026-12-30T01:00:00Z'),
  topics: ['leave'],
  snippet: `片段 ${threadId}`,
  matched: 1,
  ...over,
});

const TURN: ConversationTurn = {
  turnSeq: 0,
  askedAt: 0,
  question: '特休幾天？',
  outcome: 'completed',
  label: { topics: ['old'], status: 'answered', source: 'model' },
};

const ready = (items: readonly ConversationHit[], over: object = {}) => ({
  state: 'ready',
  searchId: 's',
  items,
  nextOffset: null,
  summary: SUMMARY,
  ...over,
});

type Reply =
  | { readonly status?: number; readonly body: unknown }
  /** 本文照字面回，不一定是 JSON。 */
  | { readonly status?: number; readonly raw: string }
  | 'offline';
let search: Reply[];
let turns: Reply;
let correction: Reply;
let history: Reply[];
let settings: Reply;
let accounts: Reply;
let topics: Reply;
let sent: { path: string; body: unknown }[];

beforeEach(() => {
  settings = { body: { timeZone: 'Asia/Taipei' } };
  accounts = { body: { accounts: [], creatableRoles: [] } };
  topics = { body: { version: 1, topics: TOPICS } };
  search = [{ body: ready([hit('a')]) }];
  turns = { body: { state: 'ready', turns: [TURN] } };
  correction = {
    body: { turnSeq: 0, topic: 'pay', status: 'unanswered', topicsVersion: 1 },
  };
  history = [];
  sent = [];
});

const next = <T,>(queue: T[]): T => (queue.length > 1 ? queue.shift()! : queue[0]!);

const fetch: typeof globalThis.fetch = async (input, init) => {
  const path = String(input);
  const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown);
  sent.push({ path, body });
  const reply = ((): Reply => {
    if (path.startsWith('admin/usage-stats')) {
      return { body: { state: 'building', done: 0, total: null } };
    }
    if (path === 'auth/accounts') return accounts;
    if (path === 'admin/turn-topics') return topics;
    if (path === 'admin/turn-label-corrections') return correction;
    if (path === 'admin/conversation-search/turns') return turns;
    if (path.startsWith('admin/conversation-history')) return next(history);
    return body === undefined ? settings : next(search);
  })();
  if (reply === 'offline') throw new TypeError('fetch failed');
  const status = { status: reply.status ?? 200 };
  return 'raw' in reply ? new Response(reply.raw, status) : Response.json(reply.body, status);
};

const searches = () =>
  sent.filter(({ path, body }) => path === 'admin/conversation-search' && body);

/** 換到檢索那一格。統計那一格見 `stats.test.tsx`。 */
async function showSearch(): Promise<void> {
  fireEvent.click(await screen.findByRole('tab', { name: '對話檢索' }));
  await screen.findByRole('button', { name: '查詢' });
}
async function open(onSignedOut = vi.fn()) {
  render(<UsagePage fetch={fetch} onSignedOut={onSignedOut} />);
  await showSearch();
  return onSignedOut;
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: '查詢' }));
/** 按下與否看得出來的三處：報讀、勾、外觀。 */
const look = (button: HTMLElement) => ({
  pressed: button.getAttribute('aria-pressed') === 'true',
  checked: button.querySelector('svg:not(.invisible)') !== null,
  className: button.className,
});
function expectOnlyOn(buttons: readonly HTMLElement[], on: readonly string[]): void {
  const looks = buttons.map((button) => ({ name: button.textContent, ...look(button) }));
  expect(looks.filter(({ pressed }) => pressed).map(({ name }) => name)).toEqual(on);
  expect(looks.filter(({ checked }) => checked).map(({ name }) => name)).toEqual(on);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

test('打開時不查；預設最近 7 天；寫明時區', async () => {
  await open();
  expect(searches()).toEqual([]);
  expect(screen.getByText('時區 Asia/Taipei')).toBeTruthy();
  expect(screen.getByRole('button', { name: '最近 7 天' }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  submit();
  await screen.findByText('1 題，在 1 段對話裡');
  const { filter } = searches()[0]!.body as { filter: { from: string; to: string } };
  expect(Date.parse(filter.to) - Date.parse(filter.from)).toBe(6 * 86_400_000);
});

test('時區讀不到：說原因，按了重試就好', async () => {
  settings = { status: 500, body: {} };
  render(<UsagePage fetch={fetch} onSignedOut={vi.fn()} />);
  await screen.findByRole('alert');
  settings = { body: { timeZone: 'UTC' } };
  press('再試一次');
  await screen.findByText('時區 UTC');
});

test('題數旁邊的說明：另有幾題、只搜有權限的、讀不了的、沒寫完的，各自有才寫', async () => {
  const { outOfScopeTurns: _none, ...keyed } = SUMMARY;
  search = [
    { body: ready([hit('a')], { summary: { ...SUMMARY, outOfScopeTurns: 3 } }) },
    { body: ready([hit('b')], { searchId: 'k', summary: keyed }) },
    {
      body: ready([hit('c')], {
        searchId: 'd',
        summary: { ...keyed, restricted: false, unreadable: 2, unflushed: 1 },
      }),
    },
    { body: ready([], { searchId: 'z', summary: { ...SUMMARY, turns: 0 } }) },
  ];
  await open();
  submit();
  await screen.findByText('另有 3 題你沒有權限查看。');
  expect(screen.queryByText('只搜尋你有權限查看的對話。')).toBeNull();

  fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value: '特休' } });
  submit();
  await screen.findByText('只搜尋你有權限查看的對話。');
  expect(screen.queryByText(/另有/u)).toBeNull();

  submit();
  await screen.findByText('有 2 段對話讀不了，可能沒有算進來。');
  expect(screen.getByText('可能少了最近幾秒的提問。')).toBeTruthy();
  expect(screen.queryByText('只搜尋你有權限查看的對話。')).toBeNull();

  fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value: '' } });
  submit();
  await screen.findByText('沒有符合的題目。');
  expect(screen.queryByText(/另有|讀不了|最近幾秒/u)).toBeNull();
});

test('還在整理：寫進度、不寫題數，隔一下自動再查，好了就出來', async () => {
  search = [
    { body: { state: 'building', done: 3, total: 10 } },
    { body: { state: 'building', done: 0, total: null } },
    { body: ready([hit('a')]) },
  ];
  await open();
  vi.useFakeTimers();
  submit();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText(/3／10 段/u)).toBeTruthy();
  expect(screen.queryByText(/題，在|沒有符合/u)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS));
  expect(screen.getByText('正在整理對話資料，整理完會自動查詢。')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS));
  expect(screen.getByText('1 題，在 1 段對話裡')).toBeTruthy();
  expect(searches()).toHaveLength(3);
});

test.each([
  [{ body: { state: 'unavailable', reason: 'no-session-log' } }, /沒有保存對話/u],
  [{ body: { state: 'unavailable', reason: 'failed' } }, /現在讀不到/u],
  [{ status: 503, body: { error: 'audit_unavailable' } }, /稽核紀錄寫不進去/u],
  [{ status: 400, body: { error: 'invalid', message: '開始的日期晚於結束的。' } }, /晚於/u],
  [{ status: 502, body: 'x' }, /沒有讀到/u],
])('查不了（%j）：說原因，不當成 0 題，上一次的結果也收掉', async (reply, text) => {
  search = [{ body: ready([hit('a')]) }, reply];
  await open();
  submit();
  await screen.findByText('標題 a');
  submit();
  expect((await screen.findByRole('alert')).textContent).toMatch(text);
  expect(screen.queryByText(/標題 a|題，在|沒有符合/u)).toBeNull();
});

test('登入失效：交給外面', async () => {
  const onSignedOut = await open();
  search = [{ status: 401, body: {} }];
  submit();
  await waitFor(() => expect(onSignedOut).toHaveBeenCalled());
});

test('載下一批：帶同一個查詢接在後面；沒成就說原因、留著已載入的，要人按才再試', async () => {
  let seen: (() => void) | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        seen = () => callback([{ isIntersecting: true }]);
        callback([{ isIntersecting: false }]);
      }
      observe(): void {}
      disconnect(): void {
        seen = undefined;
      }
    },
  );
  search = [
    { body: ready([hit('a')], { nextOffset: 20 }) },
    { status: 410, body: { error: 'search_expired' } },
    { body: ready([hit('b')], { summary: undefined }) },
  ];
  await open();
  submit();
  await screen.findByText('標題 a');
  // 盯著捲動是畫完之後才掛上的。
  await waitFor(() => expect(seen).toBeDefined());
  act(() => seen!());
  await screen.findByText('這次查詢的結果已經過期，請重新查詢。');
  expect(seen).toBeUndefined();
  expect(screen.getByText('標題 a')).toBeTruthy();
  press('再試一次');
  await screen.findByText('標題 b');
  expect(screen.getByText('標題 a')).toBeTruthy();
  expect(
    searches()
      .slice(1)
      .map(({ body }) => body),
  ).toEqual([
    { searchId: 's', offset: 20 },
    { searchId: 's', offset: 20 },
  ]);
  expect(screen.queryByRole('button', { name: /載入更多|再試/u })).toBeNull();
});

test('列上寫使用者、標籤與已刪除；嵌入與未歸屬也說得出來', async () => {
  search = [
    {
      body: ready([
        hit('a', { deleted: true }),
        hit('b', { owner: { kind: 'embed', embedder: 'portal', userId: 'u1' } }),
        hit('c', { owner: { kind: 'none' }, topics: ['other', 'mystery'] }),
      ]),
    },
  ];
  await open();
  submit();
  const rows = within(await screen.findByRole('list', { name: '檢索結果' })).getAllByRole(
    'listitem',
  );
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringMatching(/片段 a.*alice.*已刪除.*請假/u),
    expect.stringMatching(/u1（portal）/u),
    expect.stringMatching(/未歸屬.*其他.*mystery/u),
  ]);
  expect(rows[1]!.textContent).not.toContain('已刪除');
  expect(rows[0]!.textContent).not.toContain('（undefined）');
});

test('更正：只能選使用中的；沒動標籤就不送標籤；改完標人工，列上的標籤跟著換', async () => {
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: /更正標籤/u }));
  const editor = screen.getByRole('group', { name: '更正標籤' });
  const names = within(editor)
    .getAllByRole('button')
    .map((button) => button.textContent);
  expect(names).toEqual(['請假', '薪資', '其他', '有答', '部分有答', '沒答', '儲存', '取消']);
  fireEvent.click(within(editor).getByRole('button', { name: '沒答' }));
  fireEvent.click(within(editor).getByRole('button', { name: '儲存' }));
  await screen.findByText('人工');
  expect(sent.at(-1)!.body).toEqual({ threadId: 'a', turnSeq: 0, status: 'unanswered' });
  const row = within(screen.getByRole('list', { name: '檢索結果' })).getAllByRole('listitem')[0]!;
  expect(row.textContent).not.toContain('請假');

  fireEvent.click(screen.getByRole('button', { name: /更正標籤/u }));
  press('請假');
  press('儲存');
  await waitFor(() =>
    expect(sent.at(-1)!.body).toEqual({
      threadId: 'a',
      turnSeq: 0,
      status: 'unanswered',
      topics: ['pay', 'leave'],
    }),
  );
});

test('還沒標籤的題目：標籤與答了沒都要選；server 不收就說原因、留在原地', async () => {
  const { label: _label, ...unlabeled } = TURN;
  turns = { body: { state: 'ready', turns: [unlabeled] } };
  correction = { status: 404, body: { error: 'thread_not_found' } };
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: /更正標籤/u }));
  press('有答');
  press('儲存');
  expect(screen.getByRole('alert').textContent).toContain('都要選');
  expect(sent.some(({ path }) => path.includes('corrections'))).toBe(false);
  press('請假');
  press('儲存');
  await screen.findByText('找不到這一題，可能剛被刪除。');
  expect(screen.getByRole('group', { name: '更正標籤' })).toBeTruthy();
});

test('已刪除的：沒有更正鈕，寫明原因', async () => {
  search = [{ body: ready([hit('a', { deleted: true })]) }];
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  await screen.findByText('對話已刪除，不能更正標籤。');
  expect(screen.queryByRole('button', { name: /更正標籤/u })).toBeNull();
});

const page = (seq: number, hasMore: boolean) => ({
  body: {
    title: '標題 a',
    owner: { kind: 'account', userId: 'alice' },
    deleted: false,
    page: {
      events: [
        { event: 'message-start', role: 'human', id: `history-${String(seq)}` },
        {
          event: 'content-block-delta',
          id: `history-${String(seq)}`,
          delta: { type: 'text-delta', text: `第 ${String(seq)} 句` },
        },
        { event: 'message-finish', id: `history-${String(seq)}` },
      ].map((data) => ({
        type: 'event',
        method: 'messages',
        params: { namespace: [], timestamp: 0, data },
      })),
      firstSeq: seq,
      throughSeq: 90,
      hasMore,
      legacy: false,
    },
  },
});

test('唯讀檢視：那一題不在第一頁就往前翻到它；沒有輸入框；回來結果還在', async () => {
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  history = [page(50, true), page(30, true), page(10, true)];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /標題 a.*片段/u }));
  const viewer = await screen.findByRole('region', { name: '唯讀：標題 a' });
  await within(viewer).findByText('第 10 句');
  expect(within(viewer).getByText('第 50 句')).toBeTruthy();
  expect(within(viewer).queryByRole('textbox')).toBeNull();
  const asked = sent.filter(({ path }) => path.startsWith('admin/conversation-history'));
  expect(asked.map(({ path }) => path.split('?')[1])).toEqual([
    'threadId=a&turnSeq=10',
    'threadId=a&beforeSeq=50&throughSeq=90',
    'threadId=a&beforeSeq=30&throughSeq=90',
  ]);
  fireEvent.click(within(viewer).getByRole('button', { name: '回到檢索結果' }));
  expect(screen.queryByRole('region', { name: /唯讀/u })).toBeNull();
  expect(screen.getByText('標題 a')).toBeTruthy();
});

test('唯讀檢視打不開：說原因，不畫內容', async () => {
  history = [{ status: 503, body: { error: 'audit_unavailable' } }];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /標題 a.*片段/u }));
  expect((await screen.findByRole('alert')).textContent).toContain('稽核紀錄寫不進去');
  expect(screen.queryByRole('log')).toBeNull();
});

test('一次只送一個：上一個還沒回來時再按，只留最後那一次；晚到的回應不算', async () => {
  const waiting: ((response: Response) => void)[] = [];
  const slow: typeof globalThis.fetch = async (input, init) => {
    const answered = fetch(input, init);
    return String(input) === 'admin/conversation-search' && init?.method === 'POST'
      ? new Promise((resolve) => void waiting.push(resolve))
      : answered;
  };
  render(<UsagePage fetch={slow} onSignedOut={vi.fn()} />);
  await showSearch();
  const ask = (value: string) => {
    fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value } });
    submit();
  };
  const keywords = () =>
    searches().map(({ body }) => (body as { filter?: { keyword: string } }).filter?.keyword);
  ask('一');
  await waitFor(() => expect(waiting).toHaveLength(1));
  ask('二');
  ask('三');
  await act(async () => undefined);
  expect(keywords()).toEqual(['一']);

  await act(async () => waiting[0]!(Response.json(ready([hit('late')], { searchId: 'late' }))));
  await waitFor(() => expect(waiting).toHaveLength(2));
  expect(keywords()).toEqual(['一', '三']);
  expect(screen.queryByText('標題 late')).toBeNull();

  await act(async () =>
    waiting[1]!(Response.json(ready([hit('a')], { searchId: 'three', nextOffset: 20 }))),
  );
  await screen.findByText('標題 a');
  press('載入更多');
  await waitFor(() => expect(waiting).toHaveLength(3));
  ask('四');
  await act(async () => undefined);
  expect(waiting).toHaveLength(3);
  await act(async () => waiting[2]!(Response.json(ready([hit('b')]))));
  await waitFor(() => expect(waiting).toHaveLength(4));
  expect(screen.queryByText('標題 b')).toBeNull();
  expect(keywords().at(-1)).toBe('四');
});

test('標籤的選項：併掉的不列、停用的寫明；填了使用者帳號，擁有者種類就按不了', async () => {
  await open();
  await waitFor(() => expect(sent.some(({ path }) => path === 'admin/turn-topics')).toBe(true));
  press('標籤');
  const options = await screen.findByRole('group', { name: '標籤' });
  await waitFor(() =>
    expect(
      within(options)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['未標記', '請假', '薪資', '舊的（已停用）', '其他']),
  );
  const owners = () => screen.getByRole<HTMLButtonElement>('button', { name: '擁有者種類' });
  expect(owners().disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('使用者帳號'), { target: { value: 'alice' } });
  expect(owners().disabled).toBe(true);
});

test('更正最多選五個：滿了其餘按不了，「其他」照樣換得過去', async () => {
  const many = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: `標籤 ${id}` }));
  TOPICS.push(...many);
  turns = {
    body: {
      state: 'ready',
      turns: [{ ...TURN, label: { ...TURN.label, topics: ['a', 'b', 'c', 'd'] } }],
    },
  };
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: /更正標籤/u }));
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
  expect(button('請假').disabled).toBe(false);
  press('標籤 e');
  expect(button('請假').disabled).toBe(true);
  expect(button('標籤 a').disabled).toBe(false);
  press('其他');
  expect(button('標籤 a').getAttribute('aria-pressed')).toBe('false');
  expect(button('請假').disabled).toBe(false);
  TOPICS.splice(-many.length);
});

test.each([
  [{ status: 503, body: { error: 'audit_unavailable' } }, /稽核紀錄寫不進去/u],
  [{ body: { state: 'building', done: 1, total: 2 } }, /1／2 段/u],
  [{ body: { state: 'unavailable', reason: 'failed' } }, /現在讀不到/u],
])('展開沒成（%j）：說原因，再試一次就好', async (reply, text) => {
  turns = reply;
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  expect((await screen.findByRole('alert')).textContent).toMatch(text);
  turns = { body: { state: 'ready', turns: [TURN] } };
  press('再試一次');
  await screen.findByText('特休幾天？');
});

test.each([
  [{ body: { state: 'building', done: 1, total: 2 } }, /1／2 段/u],
  [{ body: { state: 'unavailable', reason: 'failed' } }, /現在讀不到/u],
])('下一批查不了（%j）：說原因，已載入的留著', async (reply, text) => {
  search = [{ body: ready([hit('a')], { nextOffset: 20 }) }, reply];
  await open();
  submit();
  await screen.findByText('標題 a');
  press('載入更多');
  expect((await screen.findByRole('alert')).textContent).toMatch(text);
  expect(screen.getByText('標題 a')).toBeTruthy();
});

test('唯讀檢視往前翻沒成：讀到的留著，說原因，再按一次接得上', async () => {
  history = [
    page(50, true),
    { status: 503, body: { error: 'audit_unavailable' } },
    { status: 503, body: { error: 'unreadable' } },
    page(10, false),
  ];
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /標題 a.*片段/u }));
  await screen.findByText(/稽核紀錄寫不進去/u);
  expect(screen.getByText('第 50 句')).toBeTruthy();
  press('再試一次');
  await screen.findByText(/日誌讀不了/u);
  expect(screen.getByText('第 50 句')).toBeTruthy();
  press('再試一次');
  await screen.findByText('第 10 句');
  expect(screen.queryByRole('button', { name: /更早|再試/u })).toBeNull();
});

test('展開、更正、唯讀檢視、往前翻：登入失效都交給外面', async () => {
  const onSignedOut = await open();
  const expired: Reply = { status: 401, body: {} };
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: /更正標籤/u }));
  correction = expired;
  press('儲存');
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));

  history = [expired];
  fireEvent.click(screen.getByRole('button', { name: /標題 a.*片段/u }));
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(2));
  press('回到檢索結果');

  history = [page(0, true), expired];
  fireEvent.click(screen.getByRole('button', { name: /標題 a.*片段/u }));
  await screen.findByText('第 0 句');
  press('載入更早的對話');
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(3));
  press('回到檢索結果');

  turns = expired;
  press(/命中 1 題/u);
  press(/命中 1 題/u);
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(4));
});

test('日期：按下的那一顆標出來；自訂才有兩欄，填的日期送出去', async () => {
  await open();
  const presets = () =>
    within(screen.getByRole('group', { name: /^日期/u })).getAllByRole('button');
  expectOnlyOn(presets(), ['最近 7 天']);
  expect(screen.queryByLabelText('開始日期')).toBeNull();
  const idle = look(screen.getByRole('button', { name: '自訂' })).className;
  press('自訂');
  expectOnlyOn(presets(), ['自訂']);
  expect(look(screen.getByRole('button', { name: '自訂' })).className).not.toBe(idle);
  expect(look(screen.getByRole('button', { name: '最近 7 天' })).className).toBe(idle);
  fireEvent.change(screen.getByLabelText('開始日期'), { target: { value: '2026-12-01' } });
  fireEvent.change(screen.getByLabelText('結束日期'), { target: { value: '2026-12-05' } });
  submit();
  await screen.findByText('標題 a');
  expect(searches()[0]!.body).toEqual({ filter: { from: '2026-12-01', to: '2026-12-05' } });
});

test('頁面剛打開：讀到時區之前只寫正在讀取；時區那支登入失效交給外面', async () => {
  settings = { status: 401, body: {} };
  const onSignedOut = vi.fn();
  render(<UsagePage fetch={fetch} onSignedOut={onSignedOut} />);
  expect(screen.getByText('正在讀取…')).toBeTruthy();
  expect(screen.queryByText(/時區/u)).toBeNull();
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
  expect(screen.queryByRole('alert')).toBeNull();
});

test('使用者那一欄的建議來自帳號清單；清單讀不到就沒有建議，照樣能查', async () => {
  const suggested = () =>
    [...document.querySelectorAll('datalist option')].map((option) => option.getAttribute('value'));
  accounts = { body: { accounts: [{ id: 'alice' }, { id: 'bob' }], creatableRoles: [] } };
  await open();
  await waitFor(() => expect(suggested()).toEqual(['alice', 'bob']));
  cleanup();
  accounts = { status: 500, body: {} };
  await open();
  submit();
  await screen.findByText('標題 a');
  expect(suggested()).toEqual([]);
});

test('標籤清單讀不到：說原因，照樣能查；登入失效交給外面；頁面關了就不管', async () => {
  topics = { status: 500, body: {} };
  const onSignedOut = await open();
  await screen.findByText('標籤清單讀不到：沒有讀到，請稍後再試。');
  submit();
  await screen.findByText('標題 a');
  expect(onSignedOut).not.toHaveBeenCalled();
  cleanup();

  topics = { status: 401, body: {} };
  const signedOut = await open();
  await waitFor(() => expect(signedOut).toHaveBeenCalledOnce());
  expect(screen.queryByText(/標籤清單讀不到/u)).toBeNull();
  cleanup();

  let late: ((response: Response) => void) | undefined;
  const closed = vi.fn();
  const slow: typeof globalThis.fetch = async (input, init) =>
    String(input) === 'admin/turn-topics'
      ? new Promise((resolve) => void (late = resolve))
      : fetch(input, init);
  const { unmount } = render(<UsagePage fetch={slow} onSignedOut={closed} />);
  await waitFor(() => expect(late).toBeDefined());
  unmount();
  await act(async () => late!(new Response(null, { status: 401 })));
  expect(closed).not.toHaveBeenCalled();
});

test('標籤清單讀得到：沒有錯誤那一行', async () => {
  await open();
  press('標籤');
  await screen.findByRole('button', { name: '請假' });
  expect(document.querySelector('form p.text-destructive')).toBeNull();
});

test('條件收著時寫選了哪幾個；選了的打勾', async () => {
  await open();
  press('答了沒');
  const options = await screen.findByRole('group', { name: '答了沒' });
  expectOnlyOn(within(options).getAllByRole('button'), []);
  fireEvent.click(within(options).getByRole('button', { name: '沒答' }));
  fireEvent.click(within(options).getByRole('button', { name: '有答' }));
  expectOnlyOn(within(options).getAllByRole('button'), ['有答', '沒答']);
  expect(screen.getByText('答了沒：有答、沒答')).toBeTruthy();
  expect(screen.getByRole('button', { name: '評分' })).toBeTruthy();
});

test.each<[string, Reply, string]>([
  ['200 但不是 JSON', { raw: '<html>' }, '沒有讀到，請稍後再試。'],
  ['200 但是 null', { body: null }, '沒有讀到，請稍後再試。'],
  ['200 但沒有 state', { body: {} }, '沒有讀到，請稍後再試。'],
  ['第一批沒有題數', { body: ready([], { summary: undefined }) }, '沒有讀到，請稍後再試。'],
  ['502 而且不是 JSON', { status: 502, raw: '<html>' }, '沒有讀到，請稍後再試。'],
  ['連不上', 'offline', '連不上伺服器，請檢查網路後再試。'],
  ['400 沒說原因', { status: 400, body: { error: 'invalid' } }, '條件不對，請改過再查。'],
  [
    '400 的原因不是字',
    { status: 400, body: { error: 'invalid', message: {} } },
    '條件不對，請改過再查。',
  ],
  [
    '別種錯帶的字不照貼',
    { status: 503, body: { error: 'audit_unavailable', message: 'ENOSPC' } },
    '稽核紀錄寫不進去，所以不顯示內容。請通知主機管理員。',
  ],
])('查詢的回應不對（%s）：說得出來，不當成 0 題', async (_, reply, text) => {
  search = [reply];
  await open();
  submit();
  expect((await screen.findByRole('alert')).textContent).toBe(text);
  expect(screen.queryByText(/題，在|沒有符合/u)).toBeNull();
});

test('查詢中寫正在查詢，結果出來就收掉；一段都沒有時不留空的清單', async () => {
  search = [{ body: ready([], { summary: { ...SUMMARY, turns: 0 } }) }];
  await open();
  submit();
  expect(screen.getByText('正在查詢…')).toBeTruthy();
  await screen.findByText('沒有符合的題目。');
  expect(screen.queryByText('正在查詢…')).toBeNull();
  expect(screen.queryByRole('list', { name: '檢索結果' })).toBeNull();
});

test('「只搜尋有權限的」：有關鍵字或指名使用者才寫；只選擁有者種類不寫', async () => {
  const { outOfScopeTurns: _none, ...keyed } = SUMMARY;
  let count = 0;
  const only = async (): Promise<boolean> => {
    count += 1;
    search = [
      {
        body: ready([hit(`n${String(count)}`)], { searchId: `s${String(count)}`, summary: keyed }),
      },
    ];
    submit();
    await screen.findByText(`標題 n${String(count)}`);
    return screen.queryByText('只搜尋你有權限查看的對話。') !== null;
  };
  await open();
  expect(await only()).toBe(false);
  press('擁有者種類');
  fireEvent.click(await screen.findByRole('button', { name: '嵌入' }));
  expect(await only()).toBe(false);
  press('擁有者種類：嵌入');
  fireEvent.click(await screen.findByRole('button', { name: '未歸屬' }));
  expect(await only()).toBe(false);
  fireEvent.change(screen.getByLabelText('使用者帳號'), { target: { value: 'alice' } });
  expect(await only()).toBe(true);
});

test('載下一批的途中：鈕寫正在載入、不再盯著捲動，也不重送', async () => {
  let watching = 0;
  let seen: (() => void) | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        seen = () => callback([{ isIntersecting: true }]);
      }
      observe(): void {
        watching += 1;
      }
      disconnect(): void {
        watching -= 1;
      }
    },
  );
  let answer: ((response: Response) => void) | undefined;
  const slow: typeof globalThis.fetch = async (input, init) => {
    const answered = await fetch(input, init);
    return init?.body !== undefined && String(init.body).includes('offset')
      ? new Promise((resolve) => void (answer = resolve))
      : answered;
  };
  search = [{ body: ready([hit('a')], { nextOffset: 20 }) }];
  render(<UsagePage fetch={slow} onSignedOut={vi.fn()} />);
  await showSearch();
  submit();
  await screen.findByText('標題 a');
  // 盯著捲動是畫完之後才掛上的。
  await waitFor(() => expect(watching).toBe(1));
  act(() => seen!());
  const loading = await screen.findByRole('button', { name: '正在載入…' });
  expect(watching).toBe(0);
  fireEvent.click(loading);
  await waitFor(() => expect(answer).toBeDefined());
  expect(searches()).toHaveLength(2);
  await act(async () => answer!(Response.json(ready([hit('b')]))));
  await screen.findByText('標題 b');
  expect(watching).toBe(0);
});

test('沒有標題的對話：列上與唯讀檢視都寫沒有標題', async () => {
  const { title: _title, ...untitled } = hit('a');
  search = [{ body: ready([untitled]) }];
  const { title: _pageTitle, ...body } = page(0, false).body;
  history = [{ body }];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^（沒有標題）/u }));
  await screen.findByRole('region', { name: '唯讀：（沒有標題）' });
});

test('展開的每一題：命中在回答就給片段；評分、人工各自有才寫', async () => {
  turns = {
    body: {
      state: 'ready',
      turns: [
        { ...TURN, rating: 'negative', match: { field: 'answer', snippet: '回答裡的字' } },
        {
          ...TURN,
          turnSeq: 1,
          question: '第二題',
          match: { field: 'question', snippet: '提問裡的字' },
        },
        {
          ...TURN,
          turnSeq: 2,
          question: '第三題',
          label: { topics: ['pay'], status: 'answered', source: 'correction' },
        },
      ],
    },
  };
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  const rows = (await screen.findAllByRole('button', { name: /^更正標籤/u })).map(
    (button) => button.closest('li')!.textContent,
  );
  expect(rows[0]).toMatch(/回答裡的字.*倒讚/u);
  expect(rows[1]).not.toMatch(/提問裡的字|讚/u);
  expect(rows.map((row) => row!.includes('人工'))).toEqual([false, false, true]);
  expect(screen.queryByText('對話已刪除，不能更正標籤。')).toBeNull();
});

test('更正其中一題：只換那一題，列上是每一題合起來的；存好幾個標籤就都寫', async () => {
  const { label: _label, ...unlabeled } = TURN;
  turns = {
    body: {
      state: 'ready',
      turns: [
        { ...TURN, label: { topics: ['leave'], status: 'answered', source: 'model' } },
        { ...unlabeled, turnSeq: 1, question: '沒標籤的' },
        { ...TURN, turnSeq: 2, question: '要改的' },
      ],
    },
  };
  correction = {
    body: {
      turnSeq: 2,
      topic: 'pay',
      topics: ['pay', 'other'],
      status: 'partial',
      topicsVersion: 1,
    },
  };
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: '更正標籤：要改的' }));
  press('薪資');
  press('儲存');
  await screen.findByText('人工');
  const row = screen.getByRole('button', { name: /^標題 a/u }).closest('li')!;
  const badges = (within_: Element) =>
    [...within_.querySelectorAll('.max-w-48')].map((badge) => badge.textContent);
  expect(badges(row.children[1]!)).toEqual(['薪資', '其他', '請假']);
  const listed = screen
    .getAllByRole('button', { name: /^更正標籤/u })
    .map((button) => badges(button.closest('li')!));
  expect(listed).toEqual([['請假'], [], ['薪資', '其他']]);
});

test('更正的格子：選了的打勾；清光標籤、少選一邊都不送；連按只送一次', async () => {
  let answer: ((response: Response) => void) | undefined;
  const slow: typeof globalThis.fetch = async (input, init) => {
    const answered = await fetch(input, init);
    return String(input).endsWith('corrections')
      ? new Promise((resolve) => void (answer = resolve))
      : answered;
  };
  const { label: _label, ...unlabeled } = TURN;
  turns = {
    body: {
      state: 'ready',
      turns: [
        { ...TURN, label: { ...TURN.label, topics: ['leave'] } },
        { ...unlabeled, turnSeq: 1, question: '沒標籤的' },
      ],
    },
  };
  render(<UsagePage fetch={slow} onSignedOut={vi.fn()} />);
  await showSearch();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  const corrections = () => sent.filter(({ path }) => path.endsWith('corrections'));

  fireEvent.click(await screen.findByRole('button', { name: '更正標籤：沒標籤的' }));
  const statuses = () =>
    within(screen.getByRole('group', { name: '答了沒' })).getAllByRole('button');
  expectOnlyOn(statuses(), []);
  press('薪資');
  press('儲存');
  expect(screen.getByRole('alert').textContent).toContain('都要選');
  const idle = look(statuses()[0]!).className;
  press('有答');
  expectOnlyOn(statuses(), ['有答']);
  expect(look(statuses()[0]!).className).not.toBe(idle);
  expect(look(statuses()[1]!).className).toBe(idle);
  press('取消');

  press('更正標籤：特休幾天？');
  press('請假');
  press('儲存');
  expect(screen.getByRole('alert').textContent).toContain('都要選');
  expect(corrections()).toEqual([]);
  press('薪資');
  const save = screen.getByRole('button', { name: '儲存' });
  act(() => {
    save.click();
    save.click();
  });
  await waitFor(() => expect(answer).toBeDefined());
  expect(corrections()).toHaveLength(1);
});

test.each<[string, Reply, string]>([
  ['server 說得出原因', { status: 409, body: { error: 'x', message: '清單換過了' } }, '清單換過了'],
  ['說不出原因', { status: 500, body: {} }, '沒有改成，請稍後再試。'],
  ['連不上', 'offline', '連不上伺服器，請檢查網路後再試。'],
])('更正沒成（%s）：寫原因', async (_, reply, text) => {
  correction = reply;
  await open();
  submit();
  await screen.findByText('標題 a');
  press(/命中 1 題/u);
  fireEvent.click(await screen.findByRole('button', { name: /^更正標籤/u }));
  press('儲存');
  await screen.findByText(text);
});

test('唯讀檢視的標頭：標題、擁有者；已刪除才標；讀到之前只寫正在讀取；回來焦點還給那一列', async () => {
  history = [page(0, false)];
  await open();
  submit();
  const row = await screen.findByRole('button', { name: /^標題 a/u });
  row.focus();
  fireEvent.click(row);
  expect(screen.getByText('正在讀取對話…')).toBeTruthy();
  const viewer = await screen.findByRole('region', { name: '唯讀：標題 a' });
  expect(within(viewer).getByRole('heading', { name: '標題 a' })).toBeTruthy();
  expect(within(viewer).getByText('alice')).toBeTruthy();
  expect(within(viewer).queryByText('已刪除')).toBeNull();
  expect(within(viewer).queryByText('正在讀取對話…')).toBeNull();
  expect(document.activeElement?.textContent).toBe('回到檢索結果');
  press('回到檢索結果');
  expect(document.activeElement).toBe(row);

  const { body } = page(0, false);
  history = [{ body: { ...body, deleted: true } }];
  fireEvent.click(row);
  await within(await screen.findByRole('region', { name: '唯讀：標題 a' })).findByText('已刪除');
});

test('唯讀檢視：前面沒有了就不再往前翻；往前翻的途中登入失效交給外面', async () => {
  search = [{ body: ready([hit('a', { turnSeq: 1 })]) }];
  history = [page(5, false), 'offline'];
  const onSignedOut = await open();
  submit();
  const row = await screen.findByRole('button', { name: /^標題 a/u });
  fireEvent.click(row);
  await screen.findByText('第 5 句');
  expect(sent.filter(({ path }) => path.startsWith('admin/conversation-history'))).toHaveLength(1);
  press('回到檢索結果');

  history = [page(50, true), { status: 401, body: {} }];
  fireEvent.click(row);
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
  expect(screen.queryByText('第 50 句')).toBeNull();
});

test.each([0, 1])('唯讀檢視：第 %i 頁還沒回來就先回去了，晚到的登入失效不管', async (index) => {
  const waiting: ((response: Response) => void)[] = [];
  const slow: typeof globalThis.fetch = async (input, init) =>
    String(input).startsWith('admin/conversation-history')
      ? new Promise((resolve) => void waiting.push(resolve))
      : fetch(input, init);
  search = [{ body: ready([hit('a', { turnSeq: 1 })]) }];
  const onSignedOut = vi.fn();
  render(<UsagePage fetch={slow} onSignedOut={onSignedOut} />);
  await showSearch();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
  for (let at = 0; at < index; at += 1) waiting[at]!(Response.json(page(50, true).body));
  await waitFor(() => expect(waiting).toHaveLength(index + 1));
  press('回到檢索結果');
  await act(async () => waiting[index]!(new Response(null, { status: 401 })));
  expect(onSignedOut).not.toHaveBeenCalled();
});

test('整理中關掉頁面：之後不再問', async () => {
  search = [{ body: { state: 'building', done: 1, total: 2 } }];
  await open();
  vi.useFakeTimers();
  submit();
  await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS));
  expect(searches()).toHaveLength(2);
  cleanup();
  await act(() => vi.advanceTimersByTimeAsync(BUILDING_POLL_MS * 5));
  expect(searches()).toHaveLength(2);
});

test('同一刻觸發兩次載入下一批：只送一次；換了查詢、再下一批都照送', async () => {
  search = [
    { body: ready([hit('a')], { nextOffset: 20 }) },
    { body: ready([hit('b')]) },
    { body: ready([hit('c')], { searchId: 't', nextOffset: 20 }) },
    { body: ready([hit('d')], { nextOffset: 40 }) },
    { body: ready([hit('e')]) },
  ];
  await open();
  const twice = () => {
    const button = screen.getByRole('button', { name: '載入更多' });
    act(() => {
      button.click();
      button.click();
    });
  };
  submit();
  await screen.findByText('標題 a');
  twice();
  await screen.findByText('標題 b');
  submit();
  await screen.findByText('標題 c');
  twice();
  await screen.findByText('標題 d');
  twice();
  await screen.findByText('標題 e');
  expect(searches().map(({ body }) => (body as { offset?: number }).offset)).toEqual([
    undefined,
    20,
    undefined,
    20,
    40,
  ]);
});

describe('按 Escape', () => {
  const escape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  const closed = vi.fn();
  function Host() {
    const [shown, setShown] = useState(true);
    return (
      <UsageDialog
        open={shown}
        onOpenChange={(next) => {
          closed(next);
          setShown(next);
        }}
        fetch={fetch}
        onSignedOut={vi.fn()}
      />
    );
  }
  async function find(): Promise<void> {
    closed.mockClear();
    render(<Host />);
    await showSearch();
    fireEvent.change(screen.getByLabelText('關鍵字'), { target: { value: '特休' } });
    submit();
    await screen.findByText('標題 a');
  }
  const kept = () => {
    expect(closed).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>('關鍵字').value).toBe('特休');
    expect(screen.getByText('標題 a')).toBeTruthy();
    expect(searches()).toHaveLength(1);
  };

  test('唯讀檢視開著：回到結果，條件與結果都在；再按一次才關整頁', async () => {
    history = [page(0, false)];
    await find();
    fireEvent.click(screen.getByRole('button', { name: /^標題 a/u }));
    await screen.findByText('第 0 句');
    escape();
    await waitFor(() => expect(screen.queryByRole('region', { name: /唯讀/u })).toBeNull());
    kept();
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(closed).toHaveBeenCalledExactlyOnceWith(false);
  });

  test('更正標籤改到一半：收掉那一格，焦點回到更正標籤；檢視疊在上面就先收檢視', async () => {
    history = [page(0, false)];
    await find();
    press(/命中 1 題/u);
    fireEvent.click(await screen.findByRole('button', { name: /^更正標籤/u }));
    fireEvent.click(screen.getByRole('button', { name: /^標題 a/u }));
    await screen.findByText('第 0 句');
    escape();
    await waitFor(() => expect(screen.queryByRole('region', { name: /唯讀/u })).toBeNull());
    expect(screen.getByRole('group', { name: '更正標籤' })).toBeTruthy();
    escape();
    await waitFor(() => expect(screen.queryByRole('group', { name: '更正標籤' })).toBeNull());
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^更正標籤/u);
    kept();
  });

  test('條件的選單開著：只關選單', async () => {
    await find();
    press('答了沒');
    await screen.findByRole('group', { name: '答了沒' });
    escape();
    await waitFor(() => expect(screen.queryByRole('group', { name: '答了沒' })).toBeNull());
    kept();
  });

  test('整頁裡登入失效：交給外面', async () => {
    settings = { status: 401, body: {} };
    const onSignedOut = vi.fn();
    render(<UsageDialog open onOpenChange={vi.fn()} fetch={fetch} onSignedOut={onSignedOut} />);
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
  });

  test('按關閉鈕：檢視開著也整頁關掉', async () => {
    history = [page(0, false)];
    await find();
    fireEvent.click(screen.getByRole('button', { name: /^標題 a/u }));
    await screen.findByText('第 0 句');
    press('關閉');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

test('往前翻到一半沒成：原因與再試一次在對話外面，只有這一顆；按了接著翻到那一題並標示', async () => {
  history = [
    page(50, true),
    'offline',
    page(30, true),
    { status: 503, body: { error: 'unreadable' } },
    page(10, true),
  ];
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('還沒讀到這一題：連不上伺服器，請檢查網路後再試。');
  expect(alert.closest('[data-slot="message-scroller"]')).toBeNull();
  expect(screen.getByText('第 50 句')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '載入更早的對話' })).toBeNull();
  const retry = screen.getByRole('button', { name: '再試一次' });
  retry.focus();
  press('再試一次');
  expect(retry.textContent).toBe('正在讀取對話…');
  // 讀取中按不了，焦點留在原地。
  expect(retry.getAttribute('aria-disabled')).toBe('true');
  expect(retry.hasAttribute('disabled')).toBe(false);
  expect(document.activeElement).toBe(retry);
  expect(screen.queryByRole('alert')).toBeNull();
  await screen.findByText(/^還沒讀到這一題：這段對話的日誌讀不了/u);
  expect(screen.getByText('第 30 句')).toBeTruthy();
  press('再試一次');
  await screen.findByText('第 10 句');
  expect(screen.queryByRole('button', { name: '再試一次' })).toBeNull();
  // 標示與焦點都是畫完之後才放上的。
  await waitFor(() =>
    expect(document.querySelector('[data-located]')?.textContent).toBe('第 10 句'),
  );
  await waitFor(() => expect(document.activeElement?.textContent).toBe('回到檢索結果'));
  expect(screen.getByRole('button', { name: '載入更早的對話' })).toBeTruthy();
});

test('打開唯讀檢視沒成，再試一次就好；再試的途中登入失效交給外面', async () => {
  history = ['offline', page(50, true), 'offline', { status: 401, body: {} }];
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  const onSignedOut = await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
  await screen.findByRole('alert');
  press('再試一次');
  await screen.findByText('第 50 句');
  press('再試一次');
  await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
});

test('翻到那一題之後自己再往前翻：接在前面；沒成說原因、讀到的留著，再試一次接得上', async () => {
  history = [
    page(10, true),
    page(5, true),
    { status: 503, body: { error: 'unreadable' } },
    page(0, false),
  ];
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  const onSignedOut = await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
  await screen.findByText('第 10 句');
  press('載入更早的對話');
  await screen.findByText('第 5 句');
  expect(screen.getByText('第 10 句')).toBeTruthy();
  expect(screen.queryByText(/讀不到更早/u)).toBeNull();
  press('載入更早的對話');
  await screen.findByText(/讀不到更早的對話：這段對話的日誌讀不了/u);
  expect(screen.getByText('第 5 句')).toBeTruthy();
  press('再試一次');
  await screen.findByText('第 0 句');
  expect(screen.queryByRole('button', { name: /載入更早|再試/u })).toBeNull();
  expect(onSignedOut).not.toHaveBeenCalled();
});

test('再試的途中焦點自己移到別處：接上之後不搶', async () => {
  history = [page(50, true), 'offline', page(10, false)];
  search = [{ body: ready([hit('a', { turnSeq: 10 })]) }];
  await open();
  submit();
  fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
  await screen.findByRole('alert');
  press('再試一次');
  const log = screen.getByRole('region', { name: '對話訊息' });
  log.focus();
  await screen.findByText('第 10 句');
  expect(document.activeElement).toBe(log);
});

/** 有一支不自己回：送出去的一個一個記著，要回哪一個由測試決定。 */
function holding(path: string) {
  const waiting: ((response: Response) => void)[] = [];
  const held: typeof globalThis.fetch = async (input, init) =>
    String(input).startsWith(path)
      ? new Promise((resolve) => void waiting.push(resolve))
      : fetch(input, init);
  const answer = (at: number, response: Response) => act(async () => waiting[at]!(response));
  return { waiting, held, answer };
}

describe('存標籤的回應晚到', () => {
  const saved = (topic: string, status = 'unanswered', turnSeq = 0) =>
    Response.json({ turnSeq, topic, status, topicsVersion: 1 });
  const editors = () => screen.queryAllByRole('group', { name: '更正標籤' });
  const badges = () =>
    [
      ...screen
        .getByRole('button', { name: /^標題 a/u })
        .closest('li')!
        .children[1]!.querySelectorAll('.max-w-48'),
    ].map((badge) => badge.textContent);
  const escape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  async function expand() {
    const held = holding('admin/turn-label-corrections');
    render(<UsageDialog open onOpenChange={vi.fn()} fetch={held.held} onSignedOut={vi.fn()} />);
    await showSearch();
    submit();
    fireEvent.click(await screen.findByRole('button', { name: /命中 1 題/u }));
    await screen.findAllByRole('button', { name: /^更正標籤/u });
    return held;
  }
  const edit = () => press(/^更正標籤/u);

  test('沒去別處：格子收掉，焦點回到更正標籤', async () => {
    const { answer } = await expand();
    edit();
    screen.getByRole('button', { name: '儲存' }).focus();
    press('儲存');
    await answer(0, saved('pay'));
    expect(editors()).toEqual([]);
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^更正標籤/u);
  });

  test.each([
    ['直接去', false],
    ['先按 Escape 再去', true],
  ])('途中去打關鍵字（%s）：存好不搶焦點，標籤照樣更新', async (_, left) => {
    const { answer } = await expand();
    edit();
    press('儲存');
    if (left) {
      escape();
      await waitFor(() => expect(editors()).toEqual([]));
    }
    const keyword = screen.getByLabelText('關鍵字');
    keyword.focus();
    await answer(0, saved('pay'));
    await screen.findByText('人工');
    expect(editors()).toEqual([]);
    expect(document.activeElement).toBe(keyword);
  });

  test('取消之後又打開同一題：新開的那一格與剛選的都留著，標籤照樣更新', async () => {
    const { answer } = await expand();
    edit();
    press('儲存');
    press('取消');
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^更正標籤/u);
    edit();
    press('請假');
    const chosen = screen.getByRole('button', { name: '請假' });
    chosen.focus();
    await answer(0, saved('pay'));
    expect(badges()).toEqual(['薪資']);
    expect(editors()).toHaveLength(1);
    expect(chosen.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(chosen);
  });

  test('連存兩次、回應順序顛倒：停在後存的那一次；再存一次照樣更新', async () => {
    const { answer } = await expand();
    edit();
    press('儲存');
    press('取消');
    edit();
    press('儲存');
    await answer(1, saved('leave'));
    expect(badges()).toEqual(['請假']);
    await answer(0, saved('pay'));
    expect(badges()).toEqual(['請假']);
    edit();
    press('儲存');
    await answer(2, saved('pay'));
    expect(badges()).toEqual(['薪資']);
  });

  test('兩題同時在存：各改各的，不互相蓋掉', async () => {
    turns = {
      body: { state: 'ready', turns: [TURN, { ...TURN, turnSeq: 1, question: '第二題' }] },
    };
    const { answer } = await expand();
    press('更正標籤：特休幾天？');
    press('儲存');
    press('更正標籤：第二題');
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1]!);
    await answer(0, saved('pay'));
    await answer(1, saved('leave', 'unanswered', 1));
    expect(badges()).toEqual(['請假', '薪資']);
    expect(screen.getAllByText('人工')).toHaveLength(2);
  });
});

describe('唯讀檢視的再試一次', () => {
  const failed = () => new Response('{}', { status: 503 });
  async function view() {
    const held = holding('admin/conversation-history');
    search = [{ body: ready([hit('a', { turnSeq: 1 })]) }];
    render(<UsagePage fetch={held.held} onSignedOut={vi.fn()} />);
    await showSearch();
    submit();
    fireEvent.click(await screen.findByRole('button', { name: /^標題 a/u }));
    return held;
  }
  const twice = (name: string) => {
    const button = screen.getByRole('button', { name });
    act(() => {
      button.click();
      button.click();
    });
  };
  const got = (seq: number, hasMore = true) => Response.json(page(seq, hasMore).body);

  test('第一頁就沒成，再試的途中先回去了：不再往前翻', async () => {
    const { waiting, answer } = await view();
    await answer(0, failed());
    press('再試一次');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('正在讀取對話…')).toBeTruthy();
    press('回到檢索結果');
    await answer(1, got(50));
    expect(waiting).toHaveLength(2);
  });

  test('翻到一半沒成，再試的途中先回去了：不再往前翻', async () => {
    const { waiting, answer } = await view();
    await answer(0, got(50));
    await answer(1, failed());
    press('再試一次');
    press('回到檢索結果');
    await answer(2, got(30));
    expect(waiting).toHaveLength(3);
  });

  test('同一刻按兩下只送一次，之後照樣按得動：第一頁、翻到一半、載入更早的對話', async () => {
    const { waiting, answer } = await view();
    await answer(0, failed());
    twice('再試一次');
    expect(waiting).toHaveLength(2);
    await answer(1, got(50));
    await answer(2, failed());
    twice('再試一次');
    expect(waiting).toHaveLength(4);
    await answer(3, got(1));
    twice('載入更早的對話');
    expect(waiting).toHaveLength(5);
    await answer(4, failed());
    twice('再試一次');
    expect(waiting).toHaveLength(6);
    await answer(5, got(0, false));
    expect(screen.getByText('第 0 句')).toBeTruthy();
  });
});
