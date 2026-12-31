/**
 * 使用統計那一頁的標籤管理與補貼（#4657）：假的 serve 記得清單與那一份工作，看畫面上的字、數字與送出去的東西。
 * 真的 serve 上的見 `e2e/label-admin.e2e.ts`。
 */

import type {
  LabelBackfillJob,
  LabelBackfillPreview,
  TurnTopic,
  TurnTopicAction,
  UsageStatsReady,
} from '@nexus/wire';
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { UsagePage } from '@/app/usage/page';
import { SETTLE_MS } from '@/features/topic-admin/use-settled';
import { axeViolations } from '@/test/axe';

// 整頁畫出來要好幾趟來回，機器忙的時候一秒等不到。
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000 });

/** 台北 2026-12-29 12:00。 */
const AS_OF = Date.parse('2026-12-29T04:00:00Z');
const DAY = 86_400_000;

const STATS: UsageStatsReady = {
  state: 'ready',
  asOf: AS_OF,
  labeling: true,
  unreadable: 0,
  unflushed: 0,
  turns: 20,
  users: { accounts: 1, embeds: 0 },
  outcomes: { completed: 20, failed: 0, interrupted: 0, open: 0 },
  statuses: { answered: 9, partial: 0, unanswered: 0 },
  unlabeledTurns: 11,
  unattributedTurns: 0,
  ratings: { positive: 0, negative: 0 },
  medianWaitMs: 1_000,
  topics: [
    { id: 'leave', label: '請假', disabled: false, turns: 5, unanswered: 0 },
    { id: 'other', disabled: false, turns: 4, unanswered: 0 },
  ],
  trend: { day: [], week: [], month: [] },
};
const LEAVE: TurnTopic = { id: 'leave', label: '請假' };
const PAY: TurnTopic = { id: 'pay', label: '薪資' };
const OLD: TurnTopic = { id: 'old', label: '舊的', disabled: true };
const SICK: TurnTopic = { id: 'sick', label: '病假', mergedInto: 'leave' };

const NONE = { labeled: 0, skipped: 0, failed: 0, deleted: 0 };
const JOB: LabelBackfillJob = {
  id: 'j1',
  state: 'running',
  by: 'buyer',
  from: Date.parse('2026-12-23T00:00:00+08:00'),
  to: Date.parse('2026-12-30T00:00:00+08:00'),
  startedAt: AS_OF,
  total: 12,
  counts: NONE,
  waiting: false,
  auditPending: false,
};
const PREVIEW: LabelBackfillPreview = {
  state: 'ready',
  unlabeled: 8,
  relabel: 4,
  deleted: 2,
  open: 1,
  unreadable: 0,
};

interface Refusal {
  readonly status: number;
  readonly body: unknown;
}
let version: number;
let list: TurnTopic[];
/** 下一個動作不做，照這個回。 */
let refuseAction: ((action: TurnTopicAction) => Refusal) | undefined;
let enabled: boolean;
let job: LabelBackfillJob | null;
let refuseCommand: Refusal | undefined;
/** 預覽照查的日期與截止時間回。 */
let preview: (search: URLSearchParams) => unknown;
let stats: UsageStatsReady;
let sent: { path: string; body: unknown }[];
/** 有的話，`POST` 等它放行才回。 */
let gate: Promise<void> | undefined;
/** 這條路徑的 `GET` 照這個回。 */
let broken: Record<string, Refusal>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: AS_OF });
  version = 3;
  list = [OLD, SICK, LEAVE, PAY];
  gate = undefined;
  broken = {};
  refuseAction = undefined;
  enabled = true;
  job = null;
  refuseCommand = undefined;
  preview = () => PREVIEW;
  stats = STATS;
  sent = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const current = () => ({ version, topics: list });

/** 只夠畫面用：真的規則在 harness 的 `topic-actions.ts`。 */
function apply(action: TurnTopicAction): void {
  version += 1;
  if (action.action === 'add') {
    list = [...list, { id: `t${String(version)}`, label: action.label }];
    return;
  }
  const { id, label } = action.topic;
  const next: TurnTopic =
    action.action === 'rename'
      ? { ...action.topic, label: action.label }
      : action.action === 'disable'
        ? { id, label, disabled: true }
        : action.action === 'merge'
          ? { id, label, mergedInto: action.into.id }
          : { id, label };
  list = list.map((topic) => (topic.id === id ? next : topic));
}

const reply = (path: string, body: unknown): Refusal | object => {
  if (path === 'admin/turn-topics') {
    if (body === undefined) return current();
    const refused = refuseAction?.(body as TurnTopicAction);
    if (refused !== undefined) return refused;
    apply(body as TurnTopicAction);
    return current();
  }
  if (path === 'admin/label-backfill') {
    if (body === undefined) return { enabled, job };
    if (refuseCommand !== undefined) return refuseCommand;
    const { action } = body as { action: string };
    job = action === 'stop' ? { ...job!, state: 'stopped' } : JOB;
    return { enabled, job };
  }
  if (path.startsWith('admin/label-backfill/preview')) {
    return preview(new URLSearchParams(path.split('?')[1])) as object;
  }
  if (path.startsWith('admin/usage-stats')) return stats;
  if (path === 'auth/accounts') return { accounts: [], creatableRoles: [] };
  if (body === undefined) return { timeZone: 'Asia/Taipei' };
  return {
    state: 'ready',
    searchId: 's',
    items: [],
    nextOffset: null,
    summary: {
      turns: 4,
      conversations: 1,
      restricted: false,
      asOf: AS_OF,
      timeZone: 'Asia/Taipei',
      unreadable: 0,
      unflushed: 0,
    },
  };
};

const fetch: typeof globalThis.fetch = async (input, init) => {
  const path = String(input);
  const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown);
  sent.push({ path, body });
  const failed = body === undefined ? broken[path.split('?')[0]!] : undefined;
  if (body !== undefined) await gate;
  const answer = failed ?? (reply(path, body) as Refusal);
  return typeof answer.status === 'number'
    ? Response.json(answer.body, { status: answer.status })
    : Response.json(answer);
};

const requests = (path: string) => sent.filter((each) => each.path.startsWith(path));
const actions = () =>
  requests('admin/turn-topics').flatMap(({ body }) => (body === undefined ? [] : [body]));
const commands = () =>
  sent.flatMap(({ path, body }) =>
    path === 'admin/label-backfill' && body !== undefined ? [body] : [],
  );
const searches = () =>
  sent.filter(({ path, body }) => path === 'admin/conversation-search' && body !== undefined);
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
/** 畫面剛換過時鈕不收（`use-settled.ts`）：等它收了再按。 */
async function tap(get: () => HTMLElement): Promise<void> {
  await waitFor(() => expect(get().getAttribute('aria-disabled')).not.toBe('true'), {
    timeout: 3_000,
  });
  fireEvent.click(get());
}
/** 扣住「畫面停下來了」的計時，機器再慢也按在停下來之前；回的那支放行、之後照常。 */
function holdSettling(): () => void {
  const real = globalThis.setTimeout;
  const held: (() => void)[] = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms?: number,
  ) => {
    if (ms !== SETTLE_MS) return real(run, ms);
    held.push(run);
    return undefined;
  }) as typeof setTimeout);
  return () => {
    spy.mockRestore();
    act(() => {
      for (const run of held) run();
    });
  };
}
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const panel = () => screen.findByRole('region', { name: '補貼標籤' });

async function open(onSignedOut = vi.fn()) {
  render(
    <main>
      <UsagePage fetch={fetch} onSignedOut={onSignedOut} />
    </main>,
  );
  await panel();
  return onSignedOut;
}

async function manage(): Promise<HTMLElement> {
  await open();
  press('管理標籤');
  const dialog = await screen.findByRole('dialog', { name: '管理標籤' });
  await within(dialog).findByRole('list', { name: '標籤清單' });
  return dialog;
}

const rows = (dialog: HTMLElement) =>
  within(dialog)
    .getAllByRole('listitem')
    .map((row) => [
      row.querySelector('span')!.textContent,
      ...[...row.querySelectorAll('[data-slot="badge"]')].map((badge) => badge.textContent),
      ...within(row)
        .queryAllByRole('button')
        .map((each) => each.textContent),
    ]);
const inside = (dialog: HTMLElement, name: string) =>
  within(dialog).getByRole<HTMLButtonElement>('button', { name });

describe('管理標籤', () => {
  test('使用中的在前；每一列只給做得了的動作，看不到 id；沒有刪除', async () => {
    const dialog = await manage();
    expect(rows(dialog)).toEqual([
      // 有別的併進來，停用與合併都要先解除那些。
      ['請假', '改名'],
      ['薪資', '改名', '合併', '停用'],
      ['病假', '併入「請假」', '改名', '解除合併'],
      ['舊的', '已停用', '改名', '恢復'],
    ]);
    expect(dialog.textContent).not.toMatch(/leave|pay|sick|old|刪除/u);
    expect(await axeViolations(dialog)).toEqual([]);
  });

  test('新增：只送名稱；加好之後清空、焦點留著，可以接著加；統計與檢索的清單都重讀', async () => {
    const dialog = await manage();
    const field = within(dialog).getByLabelText<HTMLInputElement>('新增標籤');
    const before = requests('admin/usage-stats').length;
    const lists = requests('admin/turn-topics').length;
    fireEvent.change(field, { target: { value: ' 出差 ' } });
    fireEvent.click(inside(dialog, '新增'));
    await waitFor(() => expect(rows(dialog)[2]).toEqual(['出差', '改名', '合併', '停用']));
    expect(actions()).toEqual([{ action: 'add', label: '出差' }]);
    expect(field.value).toBe('');
    expect(document.activeElement).toBe(field);
    await waitFor(() => expect(requests('admin/usage-stats')).toHaveLength(before + 1));
    // 新增那一次，加上檢索那一格重讀的一次。
    await waitFor(() => expect(requests('admin/turn-topics')).toHaveLength(lists + 2));
  });

  test('空的名稱不送；同名由 serve 說是哪一個，欄位標成不對、字留著', async () => {
    const dialog = await manage();
    const field = within(dialog).getByLabelText<HTMLInputElement>('新增標籤');
    expect(field.getAttribute('aria-invalid')).toBeNull();
    fireEvent.click(inside(dialog, '新增'));
    expect(await within(dialog).findByText('請輸入標籤名稱。')).toBeTruthy();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(actions()).toEqual([]);
    refuseAction = () => ({
      status: 409,
      body: { error: 'label_taken', message: '已經有「舊的」，已經停用。', current: current() },
    });
    fireEvent.change(field, { target: { value: '舊的' } });
    fireEvent.click(inside(dialog, '新增'));
    expect(await within(dialog).findByText('已經有「舊的」，已經停用。')).toBeTruthy();
    expect(field.value).toBe('舊的');
  });

  test('改名：送看到的那一格與新名稱；沒改就不送；取消收起來', async () => {
    const dialog = await manage();
    await tap(() => inside(dialog, '改名 薪資'));
    const field = within(dialog).getByLabelText<HTMLInputElement>('標籤名稱');
    expect(field.value).toBe('薪資');
    expect(document.activeElement).toBe(field);
    fireEvent.click(inside(dialog, '儲存'));
    expect(within(dialog).queryByLabelText('標籤名稱')).toBeNull();
    await tap(() => inside(dialog, '改名 薪資'));
    fireEvent.click(inside(dialog, '取消'));
    expect(actions()).toEqual([]);
    await tap(() => inside(dialog, '改名 薪資'));
    fireEvent.change(within(dialog).getByLabelText('標籤名稱'), { target: { value: '薪水' } });
    fireEvent.click(inside(dialog, '儲存'));
    await waitFor(() => expect(rows(dialog)[1]![0]).toBe('薪水'));
    expect(actions()).toEqual([{ action: 'rename', topic: PAY, label: '薪水' }]);
    expect(within(dialog).queryByLabelText('標籤名稱')).toBeNull();
  });

  test('停用、恢復、解除合併、合併：送看到的那一格；焦點不會掉', async () => {
    const dialog = await manage();
    await tap(() => inside(dialog, '停用 薪資'));
    await within(dialog).findByRole('button', { name: '恢復 薪資' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await tap(() => inside(dialog, '恢復 舊的'));
    await within(dialog).findByRole('button', { name: '停用 舊的' });
    await tap(() => inside(dialog, '解除合併 病假'));
    await within(dialog).findByRole('button', { name: '停用 病假' });
    await tap(() => inside(dialog, '合併 病假'));
    const targets = within(dialog).getByRole('group', { name: '「病假」要併到哪一個？' });
    // 自己、停用的都不能選。
    expect([...targets.children].map((each) => each.textContent)).toEqual(['舊的', '請假']);
    await tap(() => within(targets).getByRole('button', { name: '舊的' }));
    await waitFor(() =>
      expect(rows(dialog)).toContainEqual(['病假', '併入「舊的」', '改名', '解除合併']),
    );
    const free = { id: 'sick', label: '病假' };
    expect(actions()).toEqual([
      { action: 'disable', topic: PAY },
      { action: 'restore', topic: OLD },
      { action: 'unmerge', topic: SICK },
      { action: 'merge', topic: free, into: { id: 'old', label: '舊的' } },
    ]);
  });

  test('再按一次收起來；展開了沒有報讀得出來；空白的新名稱當取消', async () => {
    const dialog = await manage();
    const expanded = (name: string) => inside(dialog, name).getAttribute('aria-expanded');
    expect([expanded('改名 薪資'), expanded('合併 薪資'), expanded('停用 薪資')]).toEqual([
      'false',
      'false',
      null,
    ]);
    await tap(() => inside(dialog, '改名 薪資'));
    expect([expanded('改名 薪資'), expanded('合併 薪資')]).toEqual(['true', 'false']);
    await tap(() => inside(dialog, '合併 薪資'));
    expect([expanded('改名 薪資'), expanded('合併 薪資')]).toEqual(['false', 'true']);
    expect(within(dialog).queryByLabelText('標籤名稱')).toBeNull();
    await tap(() => inside(dialog, '合併 薪資'));
    expect(within(dialog).queryByRole('group')).toBeNull();
    await tap(() => inside(dialog, '改名 薪資'));
    fireEvent.change(within(dialog).getByLabelText('標籤名稱'), { target: { value: '  ' } });
    fireEvent.click(inside(dialog, '儲存'));
    expect(within(dialog).queryByLabelText('標籤名稱')).toBeNull();
    expect(actions()).toEqual([]);
  });

  test('連按兩下只送一次；serve 沒說理由時也有一句', async () => {
    const dialog = await manage();
    let open = (): void => undefined;
    gate = new Promise((resolve) => (open = resolve));
    refuseAction = () => ({ status: 500, body: null });
    await tap(() => inside(dialog, '停用 薪資'));
    await tap(() => inside(dialog, '停用 薪資'));
    open();
    await within(dialog).findByText('沒有讀到，請稍後再試。');
    expect(actions()).toHaveLength(1);
  });

  test('停用之後別的列移上來：畫面剛換過時每一列都不收，停下來才收', async () => {
    const dialog = await manage();
    list = [...list, { id: 'trip', label: '出差' }];
    fireEvent.click(inside(dialog, '關閉'));
    press('管理標籤');
    const again = await screen.findByRole('dialog', { name: '管理標籤' });
    const off = () => inside(again, '停用 出差');
    await waitFor(() => off());
    const settle = holdSettling();
    fireEvent.click(inside(again, '停用 薪資'));
    await within(again).findByRole('button', { name: '恢復 薪資' });
    fireEvent.click(off());
    fireEvent.click(inside(again, '恢復 薪資'));
    fireEvent.click(inside(again, '合併 出差'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(actions()).toEqual([{ action: 'disable', topic: PAY }]);
    expect(within(again).queryByRole('group')).toBeNull();
    // 停下來之後照樣按得了；鈕沒有變淡，焦點也留得住。
    expect(off().disabled).toBe(false);
    settle();
    await tap(off);
    await waitFor(() => expect(actions()).toHaveLength(2));
  });

  test('取消改名、沒做成多一行字也會讓別的鈕移位：一樣先不收', async () => {
    const dialog = await manage();
    fireEvent.click(inside(dialog, '改名 薪資'));
    await waitFor(() =>
      expect(inside(dialog, '停用 薪資').getAttribute('aria-disabled')).not.toBe('true'),
    );
    let settle = holdSettling();
    fireEvent.click(inside(dialog, '取消'));
    fireEvent.click(inside(dialog, '停用 薪資'));
    expect(actions()).toEqual([]);
    settle();
    await tap(() => inside(dialog, '合併 薪資'));
    const into = () => within(within(dialog).getByRole('group')).getByRole('button');
    refuseAction = () => ({ status: 503, body: { error: 'unavailable', message: '寫不進去' } });
    await waitFor(() => expect(into().getAttribute('aria-disabled')).not.toBe('true'));
    settle = holdSettling();
    fireEvent.click(into());
    await within(dialog).findByText('寫不進去');
    fireEvent.click(into());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(actions()).toHaveLength(1);
    settle();
  });

  test('清單讀不到：說原因、可以再試；登入失效走登出', async () => {
    const onSignedOut = await open();
    broken['admin/turn-topics'] = { status: 500, body: null };
    press('管理標籤');
    const dialog = await screen.findByRole('dialog', { name: '管理標籤' });
    await within(dialog).findByText('沒有讀到，請稍後再試。');
    expect(onSignedOut).not.toHaveBeenCalled();
    broken = {};
    fireEvent.click(inside(dialog, '再試一次'));
    await within(dialog).findByRole('list', { name: '標籤清單' });
    fireEvent.click(inside(dialog, '關閉'));
    broken['admin/turn-topics'] = { status: 401, body: null };
    press('管理標籤');
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled());
  });

  test.each([
    [
      '合併',
      async (dialog: HTMLElement) => {
        await tap(() => inside(dialog, '合併 薪資'));
        await tap(() =>
          within(within(dialog).getByRole('group')).getByRole('button', { name: '請假' }),
        );
      },
    ],
    [
      '解除合併',
      async (dialog: HTMLElement) => {
        await tap(() => inside(dialog, '解除合併 病假'));
      },
    ],
  ])('%s：題目換了標籤，換回檢索時照原樣再查一次', async (_, act) => {
    await open();
    press(/^請假 5 題/u);
    await screen.findByText('4 題，在 1 段對話裡');
    tab('統計');
    await panel();
    press('管理標籤');
    const dialog = await screen.findByRole('dialog', { name: '管理標籤' });
    await within(dialog).findByRole('list', { name: '標籤清單' });
    await act(dialog);
    await waitFor(() => expect(actions()).toHaveLength(1));
    fireEvent.click(inside(dialog, '關閉'));
    expect(searches()).toHaveLength(1);
    tab('對話檢索');
    await waitFor(() => expect(searches()).toHaveLength(2));
    expect(searches()[1]!.body).toEqual(searches()[0]!.body);
  });

  test('只剩一個使用中的：沒有可以併的', async () => {
    list = [PAY, OLD];
    const dialog = await manage();
    await tap(() => inside(dialog, '合併 薪資'));
    expect(within(dialog).getByText('沒有別的使用中的標籤可以併。')).toBeTruthy();
  });

  test('同一個剛被別人改過：說這次沒有改，換成現在的內容，統計也重查', async () => {
    const dialog = await manage();
    refuseAction = () => {
      version = 4;
      list = [{ ...PAY, label: '薪水' }, LEAVE];
      return { status: 409, body: { error: 'version_conflict', current: current() } };
    };
    const before = requests('admin/usage-stats').length;
    await tap(() => inside(dialog, '停用 薪資'));
    await within(dialog).findByText('這個標籤剛被別人改過，這次沒有改。下面是現在的內容。');
    expect(rows(dialog)).toEqual([
      ['薪水', '改名', '合併', '停用'],
      ['請假', '改名', '合併', '停用'],
    ]);
    await waitFor(() => expect(requests('admin/usage-stats')).toHaveLength(before + 1));
  });

  test('做成了、但中間別人也改過別的：說清單剛被改過；沒有的時候不說', async () => {
    const dialog = await manage();
    await tap(() => inside(dialog, '停用 薪資'));
    await within(dialog).findByRole('button', { name: '恢復 薪資' });
    expect(within(dialog).queryByText(/剛被改過/u)).toBeNull();
    list = [...list, { id: 'theirs', label: '別人加的' }];
    version += 1;
    await tap(() => inside(dialog, '恢復 薪資'));
    await within(dialog).findByText('清單剛被改過，下面是現在的內容。');
    expect(rows(dialog).map(([name]) => name)).toContain('別人加的');
  });

  test('稽核寫不進去照 serve 的理由寫；登入失效走登出；讀不到可以再試', async () => {
    const onSignedOut = await open();
    refuseAction = () => ({
      status: 503,
      body: { error: 'unavailable', message: '稽核紀錄寫不進去，沒有改' },
    });
    press('管理標籤');
    const dialog = await screen.findByRole('dialog', { name: '管理標籤' });
    await within(dialog).findByRole('list', { name: '標籤清單' });
    await tap(() => inside(dialog, '停用 薪資'));
    await within(dialog).findByText('稽核紀錄寫不進去，沒有改');
    refuseAction = () => ({ status: 401, body: null });
    await tap(() => inside(dialog, '停用 薪資'));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled());
  });
});

describe('從「其他」新增', () => {
  test('點排行的「其他」看到那些題目，旁邊直接加；別的條件沒有這一欄', async () => {
    await open();
    press(/^請假 5 題/u);
    await screen.findByText('4 題，在 1 段對話裡');
    expect(screen.queryByLabelText('新增標籤')).toBeNull();
    tab('統計');
    await panel();
    press(/^其他 4 題/u);
    const field = await screen.findByLabelText('新增標籤');
    expect(screen.queryByText(/已新增/u)).toBeNull();
    const count = searches().length;
    fireEvent.change(field, { target: { value: '出差' } });
    press('新增');
    await screen.findByText('已新增「出差」。回到統計可以把貼成「其他」的重貼一次。');
    expect(actions()).toEqual([{ action: 'add', label: '出差' }]);
    refuseAction = () => ({ status: 500, body: null });
    fireEvent.change(field, { target: { value: '差旅' } });
    press('新增');
    await screen.findByText('沒有讀到，請稍後再試。');
    expect(screen.queryByText(/已新增/u)).toBeNull();
    // 只多了一個名稱，題目沒有換標籤：不重查，不多記一筆稽核。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(searches()).toHaveLength(count);
    // 條件那一排的標籤也有新的了。
    press(/^標籤：其他/u);
    expect(await screen.findByRole('button', { name: '出差' })).toBeTruthy();
  });
});

test('條件選了「其他」、還沒查：不出現新增標籤', async () => {
  await open();
  tab('對話檢索');
  press('標籤');
  fireEvent.click(await screen.findByRole('button', { name: '其他' }));
  await screen.findByRole('button', { name: '標籤：其他' });
  expect(screen.queryByLabelText('新增標籤')).toBeNull();
});

describe('補貼', () => {
  const text = async () => (await panel()).textContent;

  test('先寫要送幾次、各是什麼、哪些補不了；按下去送的就是那一段、那一刻、那個數', async () => {
    const queries: string[] = [];
    preview = (search) => {
      queries.push(search.toString());
      return PREVIEW;
    };
    await open();
    await waitFor(async () =>
      expect(await text()).toBe(
        '補貼標籤會送 12 次：未標記 8 題、重貼「其他」4 題。另外補不了的：對話已刪除 2 題、還沒收尾 1 題。補貼 12 題',
      ),
    );
    expect(queries).toEqual([`from=2026-12-23&to=2026-12-29&askedBefore=${String(AS_OF)}`]);
    expect(commands()).toEqual([]);
    expect(await axeViolations(document.body)).toEqual([]);
    await tap(() => button('補貼 12 題'));
    await screen.findByRole('button', { name: '停止補貼' });
    expect(commands()).toEqual([
      { action: 'start', from: '2026-12-23', to: '2026-12-29', askedBefore: AS_OF, expected: 12 },
    ]);
  });

  test('換日期、重新整理：次數跟著換過的那一段與那一刻，不留舊的數字', async () => {
    preview = (search) => ({
      ...PREVIEW,
      deleted: 0,
      open: 0,
      relabel: 0,
      unlabeled:
        (search.get('from') === '2026-12-29' ? 1 : 8) + (Number(search.get('askedBefore')) - AS_OF),
    });
    await open();
    await screen.findByRole('button', { name: '補貼 8 題' });
    press('今天');
    await screen.findByRole('button', { name: '補貼 1 題' });
    expect(await text()).toContain('會送 1 次：未標記 1 題。');
    stats = { ...STATS, asOf: AS_OF + 2 };
    press('重新整理');
    await screen.findByRole('button', { name: '補貼 3 題' });
    await tap(() => button('補貼 3 題'));
    await waitFor(() =>
      expect(commands()).toEqual([
        {
          action: 'start',
          from: '2026-12-29',
          to: '2026-12-29',
          askedBefore: AS_OF + 2,
          expected: 3,
        },
      ]),
    );
  });

  test('進行中：做到第幾題照 serve 的走；做完之後統計重查、次數重算，檢索換回去才照原樣再查一次', async () => {
    await open();
    press(/^其他 4 題/u);
    await screen.findByText('4 題，在 1 段對話裡');
    tab('統計');
    await screen.findByRole('button', { name: '補貼 12 題' });
    await tap(() => button('補貼 12 題'));
    await waitFor(async () => expect(await text()).toContain('補貼中：做到 0／12 題'));
    job = { ...JOB, counts: { ...NONE, labeled: 4, skipped: 1 } };
    await waitFor(
      async () => expect(await text()).toContain('補貼中：做到 5／12 題貼上 4 題、不用再貼 1 題'),
      {
        timeout: 3_000,
      },
    );
    // 換到檢索那一格也繼續問。
    tab('對話檢索');
    const before = requests('admin/usage-stats').length;
    const searched = searches().length;
    tab('統計');
    await waitFor(() => expect(requests('admin/usage-stats')).toHaveLength(before + 1));
    job = { ...JOB, state: 'done', counts: { labeled: 9, skipped: 1, failed: 1, deleted: 1 } };
    preview = () => ({ ...PREVIEW, unlabeled: 1, relabel: 0, deleted: 0, open: 0 });
    stats = { ...STATS, asOf: AS_OF + 9, unlabeledTurns: 1 };
    await screen.findByRole('button', { name: '補貼 1 題' }, { timeout: 3_000 });
    expect(await text()).toBe(
      '補貼標籤上次補貼完成：12／12 題貼上 9 題、不用再貼 1 題、失敗 1 題、對話已刪除 1 題2026/12/23–2026/12/29，buyer 開始會送 1 次：未標記 1 題。補貼 1 題',
    );
    expect(screen.getByRole('button', { name: /^未標記 1 題/u })).toBeTruthy();
    expect(searches()).toHaveLength(searched);
    tab('對話檢索');
    await waitFor(() => expect(searches()).toHaveLength(searched + 1));
    expect(searches().at(-1)!.body).toEqual(searches()[searched - 1]!.body);
  }, 15_000);

  test('停止：送那一份的 id；停了寫做了幾題，鈕換回補貼，焦點還在這一區', async () => {
    job = { ...JOB, counts: { ...NONE, labeled: 5 } };
    await open();
    const stop = await screen.findByRole('button', { name: '停止補貼' });
    expect(screen.queryByRole('button', { name: /^補貼 \d/u })).toBeNull();
    stop.focus();
    await tap(() => stop);
    await waitFor(async () => expect(await text()).toContain('已停止：做了 5／12 題貼上 5 題'));
    expect(commands()).toEqual([{ action: 'stop', id: 'j1' }]);
    await screen.findByRole('button', { name: '補貼 12 題' });
    expect((await panel()).contains(document.activeElement)).toBe(true);
  });

  test('連按兩下：不會開始又停、停了又開始', async () => {
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    let settle = holdSettling();
    press('補貼 12 題');
    await screen.findByRole('button', { name: '停止補貼' });
    press('停止補貼');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(commands()).toMatchObject([{ action: 'start' }]);
    settle();
    await waitFor(() => expect(button('停止補貼').getAttribute('aria-disabled')).not.toBe('true'));
    settle = holdSettling();
    press('停止補貼');
    await screen.findByRole('button', { name: '補貼 12 題' });
    press('補貼 12 題');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(commands()).toMatchObject([{ action: 'start' }, { action: 'stop' }]);
    settle();
  });

  test('關掉網頁再開：還在做的、命令列開的都看得到；範圍不限的寫到開始那天', async () => {
    job = { ...JOB, by: null, from: null, to: null, counts: { ...NONE, labeled: 3 } };
    await open();
    expect(await text()).toBe(
      '補貼標籤補貼中：做到 3／12 題貼上 3 題到 2026/12/29，主機上的命令列 開始停止補貼',
    );
  });

  test('標籤功能關著：鈕不能按、說明原因；沒做完的說不會前進、停得掉', async () => {
    enabled = false;
    await open();
    const start = await screen.findByRole<HTMLButtonElement>('button', { name: '補貼 12 題' });
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(commands()).toEqual([]);
    expect(await text()).toContain('標籤功能已關閉，不能補貼。要用請主機管理員打開。');
    cleanup();
    job = JOB;
    await open();
    expect(await text()).toContain('標籤功能已關閉，暫時不會前進。');
    await tap(() => button('停止補貼'));
    await waitFor(async () => expect(await text()).toContain('已停止：做了 0／12 題'));
  });

  test('沒有要送的：沒有鈕，補不了的照寫', async () => {
    preview = () => ({ ...PREVIEW, unlabeled: 0, relabel: 0, open: 0, unreadable: 3 });
    await open();
    await waitFor(async () =>
      expect(await text()).toBe(
        '補貼標籤這段期間沒有要補的題目。另外補不了的：對話已刪除 2 題、日誌讀不了 3 題。',
      ),
    );
    expect(screen.queryByRole('button', { name: /^補貼/u })).toBeNull();
  });

  test('題數變多了：沒有開始，說明、重查一次，寫新的題數', async () => {
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    refuseCommand = { status: 409, body: { error: 'changed' } };
    preview = () => ({ ...PREVIEW, unlabeled: 11 });
    stats = { ...STATS, asOf: AS_OF + 1 };
    await tap(() => button('補貼 12 題'));
    await screen.findByRole('button', { name: '補貼 15 題' });
    // 重查的進度回來之後，那句說明還在。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await text()).toContain('要送的題數變多了，還沒有開始。看過新的題數再按一次。');
  });

  test('別人剛開始了一份：看到那一份；稽核寫不進去、還在整理，各說各的', async () => {
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    for (const [error, said] of [
      ['unavailable', '稽核紀錄寫不進去，沒有開始。請通知主機管理員。'],
      ['not_ready', '對話資料還在整理，請稍後再試。'],
    ] as const) {
      refuseCommand = { status: 503, body: { error } };
      await tap(() => button('補貼 12 題'));
      await screen.findByText(said);
    }
    const theirs = { ...JOB, id: 'theirs', by: 'dev' };
    refuseCommand = { status: 409, body: { error: 'busy', status: { enabled, job: theirs } } };
    job = theirs;
    await tap(() => button('補貼 12 題'));
    await screen.findByRole('button', { name: '停止補貼' });
    expect(await text()).toContain('dev 開始');
    expect(await text()).toContain('已經有一份補貼在做。');
  });

  test('剩下的暫時打不開、稽核還沒補記：各有一句', async () => {
    job = { ...JOB, waiting: true };
    await open();
    expect(await text()).toContain('剩下的對話暫時打不開，過一會自動再試。');
    cleanup();
    job = { ...JOB, state: 'stopped', auditPending: true };
    await open();
    expect(await text()).toContain('稽核紀錄還沒寫進去，會自動補記。請通知主機管理員。');
    expect(await text()).not.toContain('暫時打不開');
  });

  test('送出去還沒回來：鈕寫正在開始、正在停止，連按只送一次', async () => {
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    for (const [name, busy, after] of [
      ['補貼 12 題', '正在開始…', '停止補貼'],
      ['停止補貼', '正在停止…', '補貼 12 題'],
    ] as const) {
      let release = (): void => undefined;
      gate = new Promise((resolve) => (release = resolve));
      const pressed = button(name);
      await tap(() => pressed);
      fireEvent.click(pressed);
      fireEvent.click(await screen.findByRole('button', { name: busy }));
      release();
      await screen.findByRole('button', { name: after });
    }
    expect(commands()).toHaveLength(2);
  });

  test('做完時焦點在別的地方：不搶', async () => {
    job = JOB;
    await open();
    const elsewhere = screen.getByRole('tab', { name: '統計' });
    elsewhere.focus();
    job = { ...JOB, state: 'done' };
    await screen.findByRole('button', { name: '補貼 12 題' }, { timeout: 3_000 });
    expect(document.activeElement).toBe(elsewhere);
  });

  test('做完的那一份不寫「不會前進」「暫時打不開」；一題都沒做不留空行；過去的範圍寫到最後一天', async () => {
    enabled = false;
    job = { ...JOB, state: 'stopped', waiting: true, from: null, to: JOB.to! - 5 * DAY };
    await open();
    expect(await text()).toMatch(/^補貼標籤已停止：做了 0／12 題到 2026\/12\/24，buyer 開始/u);
    expect(await text()).not.toMatch(/不會前進|暫時打不開/u);
    expect((await panel()).querySelector('p:empty:not([role])')).toBeNull();
    cleanup();
    job = { ...JOB, waiting: true };
    await open();
    expect(await text()).toContain('暫時不會前進');
    expect(await text()).not.toContain('暫時打不開');
    cleanup();
    enabled = true;
    job = { ...JOB, waiting: true, state: 'done' };
    await open();
    expect(await text()).not.toContain('暫時打不開');
    cleanup();
    job = JOB;
    await open();
    expect(await text()).not.toContain('暫時打不開');
  });

  test('進度讀不到：說原因；次數讀不到、這台查不了：各說各的；登入失效走登出', async () => {
    broken['admin/label-backfill'] = { status: 500, body: null };
    await open();
    expect(await text()).toBe('補貼標籤沒有讀到，請稍後再試。');
    cleanup();
    broken = { 'admin/label-backfill/preview': { status: 500, body: null } };
    await open();
    await waitFor(async () => expect(await text()).toBe('補貼標籤沒有讀到，請稍後再試。'));
    cleanup();
    broken = {};
    preview = () => ({ state: 'unavailable', reason: 'no-session-log' });
    await open();
    await waitFor(async () => expect(await text()).toBe('補貼標籤這台主機沒有保存對話，查不了。'));
    cleanup();
    broken = { 'admin/label-backfill/preview': { status: 401, body: null } };
    const out = await open();
    await waitFor(() => expect(out).toHaveBeenCalled());
    cleanup();
    broken = { 'admin/label-backfill': { status: 401, body: null } };
    const again = vi.fn();
    render(<UsagePage fetch={fetch} onSignedOut={again} />);
    await waitFor(() => expect(again).toHaveBeenCalled());
  });

  test('沒有要送的了：重查一次數字；稽核寫不進去不重查；認不得的錯也有一句', async () => {
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    const before = requests('admin/usage-stats').length;
    refuseCommand = { status: 503, body: { error: 'unavailable' } };
    await tap(() => button('補貼 12 題'));
    await screen.findByText(/沒有開始。請通知/u);
    refuseCommand = { status: 500, body: null };
    await tap(() => button('補貼 12 題'));
    await screen.findByText('沒有讀到，請稍後再試。');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests('admin/usage-stats')).toHaveLength(before);
    refuseCommand = { status: 409, body: { error: 'nothing' } };
    await tap(() => button('補貼 12 題'));
    await waitFor(() => expect(requests('admin/usage-stats')).toHaveLength(before + 1));
  });

  test('按停止時還在路上的舊進度晚到：不會變回進行中', async () => {
    job = JOB;
    await open();
    let answer = (_: Response): void => undefined;
    let late = false;
    const slow: typeof globalThis.fetch = (input, init) => {
      if (late && String(input) === 'admin/label-backfill' && init?.body === undefined) {
        late = false;
        return new Promise((resolve) => (answer = resolve));
      }
      return fetch(input, init);
    };
    cleanup();
    render(<UsagePage fetch={slow} onSignedOut={vi.fn()} />);
    await screen.findByRole('button', { name: '停止補貼' });
    late = true;
    await waitFor(() => expect(late).toBe(false), { timeout: 3_000 });
    await tap(() => button('停止補貼'));
    await screen.findByText(/^已停止/u);
    answer(Response.json({ enabled: true, job: JOB }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/^補貼中/u)).toBeNull();
  });

  test('沒有在做的時候不一直問；關掉頁面就不問了', async () => {
    const asks = () =>
      requests('admin/label-backfill').filter(({ path }) => !path.includes('preview')).length;
    await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    const idle = asks();
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(asks()).toBe(idle);
  });

  test('一天的範圍只寫那一天；預覽還在整理時過一會再問', async () => {
    let asked = 0;
    preview = () => {
      asked += 1;
      return asked === 1 ? { state: 'building', done: 1, total: 2 } : PREVIEW;
    };
    job = { ...JOB, state: 'done', from: AS_OF - 12 * 3_600_000, to: AS_OF - 12 * 3_600_000 + DAY };
    await open();
    expect(await text()).toContain('完成：0／12 題2026/12/29，buyer 開始正在算要送幾題…');
    await screen.findByRole('button', { name: '補貼 12 題' }, { timeout: 3_000 });
  });

  test('讀不到進度、登入失效：說得出來、走登出', async () => {
    refuseCommand = { status: 401, body: null };
    const onSignedOut = await open();
    await screen.findByRole('button', { name: '補貼 12 題' });
    await tap(() => button('補貼 12 題'));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
  });
});
