/** 使用統計那一頁：假的 serve 照路徑回，看畫面與送出去的東西。真的 serve 上的見 `e2e/conversation-search.e2e.ts`。 */

import type { ConversationHit, ConversationSearchSummary, ConversationTurn } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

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

type Reply = { readonly status?: number; readonly body: unknown };
let search: Reply[];
let turns: Reply;
let correction: Reply;
let history: Reply[];
let settings: Reply;
let sent: { path: string; body: unknown }[];

beforeEach(() => {
  settings = { body: { timeZone: 'Asia/Taipei' } };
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
    if (path === 'auth/accounts') return { body: { accounts: [], creatableRoles: [] } };
    if (path === 'admin/turn-topics') return { body: { version: 1, topics: TOPICS } };
    if (path === 'admin/turn-label-corrections') return correction;
    if (path === 'admin/conversation-search/turns') return turns;
    if (path.startsWith('admin/conversation-history')) return next(history);
    return body === undefined ? settings : next(search);
  })();
  return Response.json(reply.body, { status: reply.status ?? 200 });
};

const searches = () =>
  sent.filter(({ path, body }) => path === 'admin/conversation-search' && body);

async function open(onSignedOut = vi.fn()) {
  render(<UsagePage fetch={fetch} onSignedOut={onSignedOut} />);
  await screen.findByRole('button', { name: '查詢' });
  return onSignedOut;
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: '查詢' }));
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
  await screen.findByRole('button', { name: '查詢' });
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
