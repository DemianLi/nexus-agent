import type { WorkspaceChangesSummary } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChangesCard } from '@/features/changes/card';
import { DeliverablesCard } from '@/features/deliverable/card';
import { layoutOps } from '@/app/right-sidebar/tabs';
import { changesTabTitle } from '@/features/changes';
import { COST_TAB } from '@/features/cost';
import { TRACE_TAB } from '@/features/trace';
import {
  RIGHT_SIDEBAR_EMPTY_TEXT,
  RightSidebarPanel,
  RightSidebarProvider,
  RightSidebarToggle,
} from '@/app/right-sidebar/right-sidebar';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import { TRACE_EMPTY_TEXT } from '@/features/trace/panel';
import { createChangesStores } from '@/features/changes/diff';
import { createDeliverableFileStore } from '@/features/deliverable/file';
import type { LocatedFile } from '@/shared/lib/located-file';
import { LAYOUT_KEY_PREFIX, WIDTH_KEY, EMPTY_LAYOUT } from '@/shared/right-sidebar/layout';
import type { SidebarLayout } from '@/shared/right-sidebar/layout';
import { axeViolations } from '@/test/axe';
import { pageReply } from '@/test/deliverable-commands';
import { memoryStorage } from '@/test/right-sidebar';
import { stubNarrowScreen } from '@/test/narrow-screen';

const { openTab } = layoutOps;

/** 預覽捲到底才接下一段；這裡只讀第一段，觀察器什麼都不做。 */
class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('IntersectionObserver', IdleObserver);
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  vi.unstubAllGlobals();
});

/** 第 7 輪改 2 個檔、第 8 輪改 3 個：兩張卡的區塊名稱才不撞（axe `landmark-unique`）。 */
const summaryOf = (seq: number): WorkspaceChangesSummary => {
  const files = Array.from({ length: seq - 5 }, (_, at) => ({
    path: `src/${at === 0 ? 's' : 't'}${seq}${at > 1 ? `-${at}` : ''}.ts`,
    display: `src/${at === 0 ? 's' : 't'}${seq}${at > 1 ? `-${at}` : ''}.ts`,
    added: at + 1,
    deleted: at,
  }));
  return { files, total: files.length, added: 3, deleted: 1 };
};

const REPORT: LocatedFile = { path: 'out/report.md', seq: 11, index: 0 };

const diffBody = (seq: number, index: number) =>
  JSON.stringify({
    kind: 'text',
    path: `src/f${seq}-${index}.ts`,
    display: `src/f${seq}-${index}.ts`,
    before: true,
    after: true,
    coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  });

/** 摘要、比較、交付讀檔都走這一個假 fetch；記下每一個請求的路徑與參數。 */
function wire() {
  const requests: string[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://h');
    requests.push(`${url.pathname}?${url.searchParams.toString()}`);
    const seq = Number(url.searchParams.get('seq'));
    if (url.pathname.endsWith('/summary')) return new Response(JSON.stringify(summaryOf(seq)));
    // 交付檔讀取走命令通道：POST 到 `/threads/:id/commands/deliverable.read`。
    if (url.pathname.includes('/commands/deliverable.')) {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return pageReply({
        path: REPORT.path,
        version: 'v1',
        bytes: 12,
        offset: 0,
        text: '報告內容',
        lines: 1,
        eof: true,
      })(id);
    }
    return new Response(diffBody(seq, Number(url.searchParams.get('index'))));
  }) as unknown as typeof globalThis.fetch;
  const wiring = { threadId: 't', baseUrl: 'http://h', fetch };
  return {
    requests,
    sources: {
      changes: createChangesStores(wiring),
      deliverableFiles: createDeliverableFileStore(wiring),
    },
  };
}

type Sources = ReturnType<typeof wire>['sources'];

function Screen({ sources, threadId = 't' }: { sources: Sources; threadId?: string }) {
  return (
    <RightSidebarProvider threadId={threadId} sources={sources}>
      <main>
        <RightSidebarToggle />
        <ChangesCard seq={7} changes={sources.changes} />
        <ChangesCard seq={8} changes={sources.changes} />
        <DeliverablesCard files={[REPORT]} />
      </main>
      <RightSidebarPanel />
    </RightSidebarProvider>
  );
}

async function mount(threadId = 't') {
  const setup = wire();
  const view = render(<Screen sources={setup.sources} threadId={threadId} />);
  await act(async () => {});
  return { ...setup, view };
}

async function click(element: Element) {
  fireEvent.click(element);
  await act(async () => {});
}

const panel = () => screen.getByTestId('right-sidebar');
const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent);
const cardHeader = (seq: number) =>
  within(screen.getAllByTestId('changes')[seq === 7 ? 0 : 1]!).getByRole('button', {
    name: /^\d+ 個檔案/,
  });

function saved(threadId = 't'): SidebarLayout | undefined {
  const raw = localStorage.getItem(LAYOUT_KEY_PREFIX + threadId);
  return raw === null ? undefined : (JSON.parse(raw) as SidebarLayout);
}

describe('開關與空狀態', () => {
  it('一開始收著；按開關鈕展開，沒有分頁時講一句怎麼打開；收起鈕收回去', async () => {
    await mount();
    expect(panel().hidden).toBe(true);
    const toggle = screen.getByRole('button', { name: '打開右側欄' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('right-sidebar');

    await click(toggle);
    expect(panel().hidden).toBe(false);
    expect(within(panel()).getByText(RIGHT_SIDEBAR_EMPTY_TEXT)).toBeTruthy();
    expect(screen.getByRole('button', { name: '收起右側欄', expanded: true })).toBeTruthy();

    await click(within(panel()).getByRole('button', { name: '收起右側欄' }));
    expect(panel().hidden).toBe(true);
    // 面板一藏焦點就沒地方去；交回標頭的開關鈕（實機量到掉在 body）。
    expect(document.activeElement).toBe(toggle);
  });

  it('停靠時 Esc 不做事：它是頁面的一欄', async () => {
    await mount();
    await click(cardHeader(7));
    fireEvent.keyDown(screen.getByRole('tab'), { key: 'Escape' });
    await act(async () => {});
    expect(panel().hidden).toBe(false);
  });
});

describe('從卡片打開', () => {
  it('改動與交付各開一個分頁；同一個目標再點只是選回它', async () => {
    await mount();
    await click(cardHeader(7));
    await click(screen.getByRole('button', { name: '預覽：out/report.md' }));
    expect(tabNames()).toEqual(['改動 · s7.ts 等 2 個', 'report.md']);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('report.md');
    expect(await screen.findByText('報告內容')).toBeTruthy();

    await click(cardHeader(7));
    expect(tabNames()).toHaveLength(2);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('改動 · s7.ts 等 2 個');
  });

  it('收起時從卡片打開會展開', async () => {
    await mount();
    await click(cardHeader(7));
    await click(within(panel()).getByRole('button', { name: '收起右側欄' }));
    await click(cardHeader(8));
    expect(panel().hidden).toBe(false);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('改動 · s8.ts 等 3 個');
  });

  it('切到別的分頁再回來，分頁裡的切換鈕留著', async () => {
    await mount();
    await click(cardHeader(7));
    await click(within(panel()).getByRole('button', { name: '左右對照' }));
    await click(cardHeader(8));
    await click(screen.getByRole('tab', { name: '改動 · s7.ts 等 2 個' }));
    const visible = screen.getByRole('tabpanel');
    expect(
      within(visible).getByRole('button', { name: '左右對照' }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('改動分頁的標題：一個檔不寫「等」；滑鼠移上去只列路徑，沒列出的數量不在這裡講', () => {
    expect(changesTabTitle(undefined)).toEqual({ label: '改動', detail: undefined });
    expect(changesTabTitle({ files: [{ display: 'a/b.ts' }], total: 1 })).toEqual({
      label: '改動 · b.ts',
      detail: 'a/b.ts',
    });
    expect(
      changesTabTitle({ files: [{ display: 'a/b.ts' }, { display: 'c.ts' }], total: 5 }).detail,
    ).toBe('a/b.ts\nc.ts');
  });
});

describe('關分頁與鍵盤', () => {
  it('× 關掉；最後一個關掉之後是空狀態', async () => {
    await mount();
    await click(cardHeader(7));
    await click(screen.getByTestId('right-sidebar-tab-close'));
    expect(screen.queryByRole('tab')).toBeNull();
    expect(within(panel()).getByText(RIGHT_SIDEBAR_EMPTY_TEXT)).toBeTruthy();
    expect(panel().hidden).toBe(false);
  });

  it('左右鍵換分頁、焦點跟著走；Delete 關掉，焦點到下一個；都關掉了到收起鈕', async () => {
    await mount();
    await click(cardHeader(7));
    await click(cardHeader(8));
    const second = screen.getByRole('tab', { selected: true });
    expect(second.getAttribute('aria-keyshortcuts')).toBe('Delete');
    fireEvent.keyDown(second, { key: 'ArrowLeft' });
    await act(async () => {});
    const first = screen.getByRole('tab', { selected: true });
    expect(first.textContent).toBe('改動 · s7.ts 等 2 個');
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: 'Delete' });
    await act(async () => {});
    expect(tabNames()).toEqual(['改動 · s8.ts 等 3 個']);
    expect(document.activeElement).toBe(screen.getByRole('tab'));

    fireEvent.keyDown(screen.getByRole('tab'), { key: 'Delete' });
    await act(async () => {});
    expect(document.activeElement).toBe(
      within(panel()).getByRole('button', { name: '收起右側欄' }),
    );
  });

  it('只有選中的分頁在 Tab 順序裡', async () => {
    await mount();
    await click(cardHeader(7));
    await click(cardHeader(8));
    expect(screen.getAllByRole('tab').map((tab) => tab.tabIndex)).toEqual([-1, 0]);
  });
});

describe('記住版面', () => {
  it('打開看一眼不寫；人動過才寫', async () => {
    await mount();
    expect(saved()).toBeUndefined();
    await click(cardHeader(7));
    expect(saved()?.tabs).toEqual([{ kind: 'changes', seq: 7, index: 0 }]);
  });

  it('重新整理後恢復分頁；只掛選中的那一個，沒選過的不讀', async () => {
    const layout = [8, 7].reduce(
      (current, seq) => openTab(current, { kind: 'changes', seq, index: 1 }),
      openTab(EMPTY_LAYOUT, { kind: 'deliverable', file: REPORT }),
    );
    localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(layout));
    const { requests } = await mount();
    expect(panel().hidden).toBe(false);
    expect(tabNames()).toEqual(['report.md', '改動 · s8.ts 等 3 個', '改動 · s7.ts 等 2 個']);
    expect(screen.getAllByRole('tabpanel', { hidden: true })).toHaveLength(1);
    // 比較只讀了選中那一輪的那個檔；交付檔一段都沒讀。
    const diffs = requests.filter((url) => !url.includes('/summary'));
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toContain('index=1');
    expect(requests.some((url) => url.includes('/commands/deliverable.'))).toBe(false);
  });

  it('每條會話各一套：換一條就是那條自己的', async () => {
    localStorage.setItem(
      LAYOUT_KEY_PREFIX + 'other',
      JSON.stringify(openTab(EMPTY_LAYOUT, { kind: 'changes', seq: 8, index: 0 })),
    );
    await mount('t');
    await click(cardHeader(7));
    cleanup();
    await mount('other');
    expect(tabNames()).toEqual(['改動 · s8.ts 等 3 個']);
    cleanup();
    await mount('t');
    expect(tabNames()).toEqual(['改動 · s7.ts 等 2 個']);
  });

  it('存的東西壞了：當成沒有，照常能用', async () => {
    localStorage.setItem(
      LAYOUT_KEY_PREFIX + 't',
      JSON.stringify({ open: true, tabs: [{ kind: '?' }] }),
    );
    await mount();
    expect(panel().hidden).toBe(true);
    await click(cardHeader(7));
    expect(tabNames()).toHaveLength(1);
  });
});

describe('拖寬的把手', () => {
  it('鍵盤：左鍵變寬、右鍵變窄、Home 到最窄；寬度記下來', async () => {
    await mount();
    await click(cardHeader(7));
    const handle = screen.getByRole('separator', { name: '調整右側欄寬度' });
    expect(handle.getAttribute('aria-valuenow')).toBe('560');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle.getAttribute('aria-valuenow')).toBe('576');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle.getAttribute('aria-valuenow')).toBe('544');
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle.getAttribute('aria-valuenow')).toBe('320');
    expect(localStorage.getItem(WIDTH_KEY)).toBe('320');
  });

  /** jsdom 沒有 `PointerEvent`（`button`、`clientX` 帶不進事件）也沒有 `setPointerCapture`，兩個都補上。 */
  async function mountHandle() {
    vi.stubGlobal(
      'PointerEvent',
      class extends MouseEvent {
        readonly pointerId = 1;
      },
    );
    await mount();
    await click(cardHeader(7));
    const handle = screen.getByRole('separator', { name: '調整右側欄寬度' });
    handle.setPointerCapture = () => {};
    return handle;
  }

  it('只有主鍵開始拖：右鍵、中鍵按下再移動，寬度與整頁選字都不動', async () => {
    const handle = await mountHandle();
    for (const button of [2, 1]) {
      fireEvent.pointerDown(handle, { button, clientX: 500 });
      fireEvent.pointerMove(handle, { clientX: 540 });
      expect(handle.getAttribute('aria-valuenow')).toBe('560');
      expect(document.body.style.userSelect).toBe('');
      expect(document.body.style.webkitUserSelect ?? '').toBe('');
    }
    fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
    expect(document.body.style.userSelect).toBe('none');
    fireEvent.pointerMove(handle, { clientX: 540 });
    expect(handle.getAttribute('aria-valuenow')).toBe('520');
    fireEvent.pointerUp(handle);
  });

  it('失去 pointer capture 就收尾：還原選字、記下寬度，之後移動不再改寬', async () => {
    const handle = await mountHandle();
    fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
    fireEvent.pointerMove(handle, { clientX: 540 });
    fireEvent.lostPointerCapture(handle);
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.webkitUserSelect).toBe('');
    expect(localStorage.getItem(WIDTH_KEY)).toBe('520');
    fireEvent.pointerMove(handle, { clientX: 600 });
    expect(handle.getAttribute('aria-valuenow')).toBe('520');
  });
});

describe('窄螢幕：全螢幕覆蓋', () => {
  beforeEach(() => {
    stubNarrowScreen();
  });

  it('打開是一個對話框；Esc 關掉等同收起，分頁留著', async () => {
    await mount();
    expect(screen.queryByRole('dialog')).toBeNull();
    await click(cardHeader(7));
    const dialog = screen.getByRole('dialog', { name: '右側欄' });
    expect(within(dialog).getByRole('tab').textContent).toBe('改動 · s7.ts 等 2 個');
    // 窄螢幕沒有停靠的那一欄，開關鈕不指向它。
    expect(
      screen.getByRole('button', { name: '收起右側欄' }).getAttribute('aria-controls'),
    ).toBeNull();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(saved()?.open).toBe(false);

    await click(screen.getByRole('button', { name: '打開右側欄' }));
    expect(within(screen.getByRole('dialog')).getByRole('tab').textContent).toBe(
      '改動 · s7.ts 等 2 個',
    );
  });

  it('寬度是整面、不設上限：SG 的 `w-3/4`、`sm:max-w-sm` 被同前綴的呼叫端蓋掉（#1583 PM 決定第 4 點）', async () => {
    await mount();
    await click(cardHeader(7));
    const classes = screen.getByTestId('right-sidebar').className.split(/\s+/);
    // jsdom 不算版面，這裡釘 cn 合併後留下的 class；真瀏覽器的寬度由 `guard/` 對同一種寫法（手機側欄）量。
    expect(classes).toEqual(
      expect.arrayContaining(['data-[side=right]:w-full', 'data-[side=right]:sm:max-w-none']),
    );
    expect(classes).not.toContain('data-[side=right]:w-3/4');
    expect(classes).not.toContain('data-[side=right]:sm:max-w-sm');
  });

  it('載入時一律從收起開始，不照存下來的「開著」蓋住對話', async () => {
    localStorage.setItem(
      LAYOUT_KEY_PREFIX + 't',
      JSON.stringify(openTab(EMPTY_LAYOUT, { kind: 'changes', seq: 7, index: 0 })),
    );
    await mount();
    expect(screen.queryByRole('dialog')).toBeNull();
    await click(screen.getByRole('button', { name: '打開右側欄' }));
    expect(within(screen.getByRole('dialog')).getByRole('tab')).toBeTruthy();
  });

  it('axe：覆蓋模式', async () => {
    await mount();
    await click(cardHeader(7));
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

it('axe：停靠、兩種分頁、亮與暗', async () => {
  await mount();
  await click(cardHeader(7));
  await click(screen.getByRole('button', { name: '預覽：out/report.md' }));
  await screen.findByText('報告內容');
  expect(await axeViolations(document.body)).toEqual([]);
  document.documentElement.classList.add('dark');
  expect(await axeViolations(document.body)).toEqual([]);
});

describe('單例面板：觀測與成本（#1031）', () => {
  const PanelOpeners = () => {
    const api = useRightSidebar();
    return (
      <>
        <button type="button" onClick={() => api?.openPanel('trace')}>
          開觀測
        </button>
        <button type="button" onClick={() => api?.openPanel('cost')}>
          開成本
        </button>
      </>
    );
  };
  const mountPanels = async (stored?: SidebarLayout) => {
    if (stored !== undefined) localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(stored));
    const view = render(
      <RightSidebarProvider threadId="t" sources={{}}>
        <RightSidebarToggle />
        <PanelOpeners />
        <RightSidebarPanel />
      </RightSidebarProvider>,
    );
    await act(async () => {});
    return view;
  };
  const stored = (tabs: SidebarLayout['tabs'], active: string): SidebarLayout => ({
    open: true,
    tabs,
    active,
  });

  it('空狀態：一句話加兩顆入口鈕，鈕在分頁列外面；按下去打開那個分頁、焦點進分頁', async () => {
    await mountPanels();
    await click(screen.getByRole('button', { name: '打開右側欄' }));
    expect(screen.getByText(RIGHT_SIDEBAR_EMPTY_TEXT)).toBeTruthy();
    const trace = screen.getByRole('button', { name: '觀測' });
    expect(screen.getByRole('button', { name: '成本' })).toBeTruthy();
    expect(trace.closest('[role="tablist"]')).toBeNull();

    await click(trace);
    const tab = screen.getByRole('tab', { name: '觀測' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab);
    expect(screen.getByTestId('right-sidebar-panel-trace').textContent).toBe(TRACE_EMPTY_TEXT);
    // 有分頁之後空狀態讓位。
    expect(screen.queryByText(RIGHT_SIDEBAR_EMPTY_TEXT)).toBeNull();
    expect(saved()?.tabs).toEqual([{ kind: 'trace' }]);
  });

  it('單例：重複打開只是選中，不多一個分頁', async () => {
    await mountPanels();
    await click(screen.getByRole('button', { name: '開觀測' }));
    await click(screen.getByRole('button', { name: '開成本' }));
    expect(tabNames()).toEqual(['觀測', '成本']);
    await click(screen.getByRole('button', { name: '開觀測' }));
    expect(tabNames()).toEqual(['觀測', '成本']);
    expect(screen.getByRole('tab', { name: '觀測' }).getAttribute('aria-selected')).toBe('true');
  });

  it('沒選中過的分頁不掛上；選中才掛；Delete 關得掉', async () => {
    await mountPanels(stored([{ kind: 'trace' }, { kind: 'cost' }], 'trace'));
    expect(screen.getByTestId('right-sidebar-panel-trace')).toBeTruthy();
    expect(screen.queryByTestId('right-sidebar-panel-cost')).toBeNull();

    await click(screen.getByRole('tab', { name: '成本' }));
    expect(screen.getByTestId('right-sidebar-panel-cost')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('tab', { name: '成本' }), { key: 'Delete' });
    await act(async () => {});
    expect(tabNames()).toEqual(['觀測']);
  });

  it('串流中的重畫不連累面板：父層無關地重畫多次，已掛上的分頁（含藏起來的）都不重畫', async () => {
    // 數兩個面板內容各畫了幾次：它們沒有 `memo`，面板外殼一旦被重畫就會跟著重畫。
    const renders = { trace: 0, cost: 0 };
    const tabs = { trace: TRACE_TAB, cost: COST_TAB };
    const real = { trace: TRACE_TAB.Body, cost: COST_TAB.Body };
    for (const kind of ['trace', 'cost'] as const) {
      (tabs[kind] as unknown as { Body: () => null }).Body = () => {
        renders[kind] += 1;
        return null;
      };
    }
    try {
      let bump: () => void = () => {};
      // 身分要穩（`App` 用 `useMemo`）：每次 render 都換一個新的，面板就跟著每格重畫。
      const sources = {};
      function App() {
        const [, set] = useState(0);
        bump = () => set((n) => n + 1);
        // 面板跟會話一起在這一層畫，同 `app/App.tsx`：每一格串流都會讓這個元件重畫。
        return (
          <RightSidebarProvider threadId="t" sources={sources}>
            <RightSidebarPanel />
          </RightSidebarProvider>
        );
      }
      localStorage.setItem(
        LAYOUT_KEY_PREFIX + 't',
        JSON.stringify(stored([{ kind: 'trace' }, { kind: 'cost' }], 'cost')),
      );
      render(<App />);
      await act(async () => {});
      // 兩個都選中過（掛上了），現在選中的是觀測、成本藏起來。
      await click(screen.getByRole('tab', { name: '觀測' }));
      expect(renders.trace).toBeGreaterThan(0);
      expect(renders.cost).toBeGreaterThan(0);
      const before = { ...renders };
      for (let i = 0; i < 5; i += 1) await act(async () => bump());
      expect(renders).toEqual(before);

      // 對照：版面真的變了，面板照樣重畫，量具沒壞。
      await click(screen.getByRole('tab', { name: '成本' }));
      expect(renders.cost).toBeGreaterThan(before.cost);
    } finally {
      (TRACE_TAB as unknown as { Body: unknown }).Body = real.trace;
      (COST_TAB as unknown as { Body: unknown }).Body = real.cost;
    }
  });

  it('axe：觀測（窄螢幕覆蓋、暗）與成本（停靠、亮）', async () => {
    const { unmount } = await mountPanels(stored([{ kind: 'trace' }], 'trace'));
    expect(await axeViolations(document.body)).toEqual([]);
    unmount();
    cleanup();
    stubNarrowScreen();
    document.documentElement.classList.add('dark');
    await mountPanels(stored([{ kind: 'cost' }], 'cost'));
    await click(screen.getByRole('button', { name: '打開右側欄' }));
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
