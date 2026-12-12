import type { ThreadSummary } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SidebarProvider } from '@/components/ui/sidebar';
import { AppSidebar } from '@/features/threads/app-sidebar';
import { ThreadList } from '@/features/threads/list';
import type { ThreadDirectory } from '@/features/threads/use-directory';
import { axeViolations } from '@/test/axe';
import { fakeDirectory, fakeManagement } from '@/test/thread-fixtures';

const NOW = Date.now();
function thread(threadId: string, title: string): ThreadSummary {
  return { threadId, updatedAt: NOW, running: false, blank: false, title };
}
const ITEMS = [thread('a', '幫我改登入頁'), thread('b', '讀規格'), thread('c', '整理部署腳本')];
const MANY = Array.from({ length: 12 }, (_, index) => thread(`t${index + 1}`, `會話 ${index + 1}`));

afterEach(cleanup);

type Result = string | undefined;
interface Seed {
  readonly items?: readonly ThreadSummary[];
  readonly pinned?: readonly string[];
  readonly archived?: readonly string[];
  readonly gate?: Promise<unknown>;
  readonly failure?: string;
  readonly needsStop?: boolean;
  readonly current?: string;
  readonly directory?: Partial<ThreadDirectory>;
}

function Harness({
  items = ITEMS,
  pinned: initialPinned = [],
  archived: initialArchived = [],
  gate,
  failure,
  needsStop = false,
  current = 'now',
  directory,
}: Seed) {
  const [pinned, setPinned] = useState(initialPinned);
  const [archived, setArchived] = useState<ReadonlySet<string>>(new Set(initialArchived));
  const act = async (apply: () => void): Promise<Result> => {
    await gate;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (failure !== undefined) return failure;
    apply();
    return undefined;
  };
  const management = fakeManagement({
    pinnedIds: pinned,
    archivedIds: archived,
    onPin: (id) => act(() => setPinned((ids) => [id, ...ids])),
    onUnpin: (id) => act(() => setPinned((ids) => ids.filter((other) => other !== id))),
    onArchive: async (id, options) => {
      if (needsStop && options?.stopActivity !== true) return { needsStop: ['turn'] };
      return act(() => setArchived((ids) => new Set([...ids, id])));
    },
    onUnarchive: (id) =>
      act(() => setArchived((ids) => new Set([...ids].filter((other) => other !== id)))),
  });
  return (
    <SidebarProvider>
      <nav aria-label="以前的會話">
        <ThreadList
          directory={fakeDirectory(items, directory)}
          currentThreadId={current}
          currentTitle={null}
          onPick={() => undefined}
          management={management}
        />
      </nav>
    </SidebarProvider>
  );
}

const trigger = (title: string) => screen.getByRole('button', { name: `「${title}」的選項` });
function choose(title: string, item: string) {
  trigger(title).focus();
  fireEvent.click(trigger(title));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}
const expectFocusOn = (title: string, section?: string) =>
  waitFor(() => {
    expect(document.activeElement).toBe(trigger(title));
    if (section !== undefined)
      expect(screen.getByTestId(section).contains(document.activeElement)).toBe(true);
  });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

describe('清單語意', () => {
  it('已釘選、空白、時間組、已封存四處清單都明寫 role=list', async () => {
    const blank = { ...thread('n', ''), blank: true };
    render(<Harness items={[blank, ...ITEMS]} current="n" pinned={['b']} archived={['c']} />);
    fireEvent.click(screen.getByRole('button', { name: /已封存/ }));
    await waitFor(() => expect(trigger('整理部署腳本')).toBeTruthy());
    const menus = Array.from(document.querySelectorAll('[data-slot="sidebar-menu"]'));
    expect(menus).toHaveLength(4);
    expect(menus.map((menu) => menu.getAttribute('role'))).toEqual(Array(4).fill('list'));
  });
});

describe('換區之後焦點跟著那一列', () => {
  it('釘選：焦點落在「已釘選」裡那一列的「⋯」', async () => {
    render(<Harness />);
    choose('讀規格', '釘選');
    await expectFocusOn('讀規格', 'thread-pinned');
  });

  it('取消釘選：焦點落在時間組裡那一列的「⋯」', async () => {
    render(<Harness pinned={['b']} />);
    choose('讀規格', '取消釘選');
    await expectFocusOn('讀規格', 'thread-bucket');
  });

  it('取消釘選回到組內第 10 條之後：那一列照樣畫出來、焦點落上去', async () => {
    render(<Harness items={MANY} pinned={['t12']} />);
    choose('會話 12', '取消釘選');
    await expectFocusOn('會話 12', 'thread-bucket');
  });

  it('移過去的那一列在組內第 50 條之後、畫不出來：焦點落在搜尋框', async () => {
    const items = Array.from({ length: 60 }, (_, index) =>
      thread(`t${index + 1}`, `會話 ${index + 1}`),
    );
    render(<Harness items={items} pinned={['t60']} />);
    choose('會話 60', '取消釘選');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('searchbox', { name: '搜尋以前的會話' }),
      ),
    );
  });

  it('封存：「已封存」展開，焦點落在裡面那一列的「⋯」', async () => {
    render(<Harness />);
    choose('讀規格', '封存');
    await expectFocusOn('讀規格', 'thread-archived');
  });

  it('封存還在跑的會話、經過確認框：焦點一樣跟過去', async () => {
    render(<Harness needsStop />);
    choose('讀規格', '封存');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '停掉並封存' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await expectFocusOn('讀規格', 'thread-archived');
  });

  it('取消封存：焦點落在時間組裡那一列的「⋯」', async () => {
    render(<Harness archived={['b']} />);
    fireEvent.click(screen.getByRole('button', { name: '已封存（1）' }));
    choose('讀規格', '取消封存');
    await expectFocusOn('讀規格', 'thread-bucket');
  });

  it('回覆到的時候焦點還在收掉中的確認框裡：照樣接手', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    render(<Harness gate={gate} />);
    choose('讀規格', '釘選');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // jsdom 沒有關閉動畫：手動放一個還在 DOM 裡的確認框。
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'alertdialog');
    const button = dialog.appendChild(document.createElement('button'));
    button.focus();
    release();
    await expectFocusOn('讀規格', 'thread-pinned');
    dialog.remove();
  });

  it('server 還沒回、人已經去打搜尋：不搶焦點', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    render(<Harness gate={gate} />);
    choose('讀規格', '釘選');
    const box = screen.getByRole('searchbox', { name: '搜尋以前的會話' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    box.focus();
    release();
    await screen.findByTestId('thread-pinned');
    await settle();
    expect(document.activeElement).toBe(box);
  });

  it('動作失敗：焦點留在原本那顆「⋯」', async () => {
    render(<Harness failure="伺服器說不行" />);
    choose('讀規格', '釘選');
    await settle();
    expect(screen.queryByTestId('thread-pinned')).toBeNull();
    expect(document.activeElement).toBe(trigger('讀規格'));
  });

  it('封存失敗：收著的「已封存」不展開', async () => {
    render(<Harness archived={['c']} failure="伺服器說不行" />);
    choose('讀規格', '封存');
    await settle();
    expect(screen.getByRole('button', { name: '已封存（1）' }).getAttribute('aria-expanded')).toBe(
      'false',
    );
  });
});

describe('目前會話、搜尋、載入更多', () => {
  it('目前這條標 aria-current、按得到焦點；別條不標', () => {
    render(<Harness current="b" />);
    const current = screen.getByRole('button', { name: /^讀規格/ }) as HTMLButtonElement;
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(current.disabled).toBe(false);
    current.focus();
    expect(document.activeElement).toBe(current);
    expect(
      screen.getByRole('button', { name: /^幫我改登入頁/ }).getAttribute('aria-current'),
    ).toBeNull();
  });

  it('搜尋框在 search 地標裡，過 axe', async () => {
    render(<Harness />);
    const search = screen.getByRole('search');
    expect(within(search).getByRole('searchbox', { name: '搜尋以前的會話' })).toBeTruthy();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('載入更多讀取中：aria-disabled、焦點留著、再按不送；讀完照常可按', () => {
    const loadMore = vi.fn();
    const listing = {
      kind: 'ok',
      result: { items: ITEMS, unreadable: 0, nextCursor: 'n' },
    } as const;
    const view = (loadingMore: boolean) => (
      <Harness directory={{ listing, loadMore, loadingMore }} />
    );
    const { rerender } = render(view(false));
    const button = screen.getByTestId('thread-load-more') as HTMLButtonElement;
    button.focus();
    fireEvent.click(button);
    expect(loadMore).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-disabled')).toBe('false');

    rerender(view(true));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(loadMore).toHaveBeenCalledTimes(1);

    rerender(view(false));
    fireEvent.click(button);
    expect(loadMore).toHaveBeenCalledTimes(2);
  });
});

describe('側欄按列', () => {
  it('按目前這條不換會話，按別條才換', () => {
    const onPick = vi.fn();
    render(
      <SidebarProvider>
        <AppSidebar
          directory={fakeDirectory(ITEMS)}
          currentThreadId="b"
          currentTitle={null}
          onNewConversation={() => undefined}
          onPick={onPick}
        />
      </SidebarProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^讀規格/ }));
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^幫我改登入頁/ }));
    expect(onPick.mock.calls).toEqual([['a']]);
  });
});
