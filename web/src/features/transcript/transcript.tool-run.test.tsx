import type { Event } from '@nexus/wire';
import { emptyConversation, reduceAll } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Transcript } from '@/features/transcript/transcript';
import { locateTranscriptItem, findTranscriptItem } from '@/features/transcript/locate';
import { axeViolations } from '@/test/axe';
import { Script } from '@/test/conversation-frames';

afterEach(cleanup);

/** 一輪：`steps` 步「思考、讀檔」，可選最後一顆還在跑，再加一句回覆。 */
function turn({
  steps,
  running = false,
  reply = true,
}: {
  steps: number;
  running?: boolean;
  reply?: boolean;
}) {
  const script = new Script();
  const events: Event[] = [script.running(), ...script.human('h1', '盤點各系統的筆記')];
  for (let n = 1; n <= steps; n += 1) {
    events.push(...script.ai(`r${n}`, { reasoning: `第 ${n} 步` }));
    events.push(
      script.started(`c${n}`, n === steps ? 'write_file' : 'read_file', {
        file_path: `/kb/${n}.md`,
      }),
    );
    events.push(script.finished(`c${n}`, 'ok'));
  }
  if (running) {
    events.push(...script.ai('rx', { reasoning: '再看一個' }));
    events.push(script.started('cx', 'read_file', { file_path: '/kb/x.md' }));
  }
  if (reply) events.push(...script.ai('rz', { reasoning: '收尾', text: '人事最久沒更新。' }));
  return reduceAll(emptyConversation(), events);
}

const show = (state: ReturnType<typeof turn>) =>
  render(<Transcript state={state} isFresh={() => false} />);
const runButton = () => screen.getByRole('button', { name: /個檔案/ });
const rows = (within_: HTMLElement = document.body) =>
  within(within_)
    .queryAllByTestId('tool-entry')
    .map((card) => card.querySelector('button')!);

describe('連續完成的工具呼叫收成一列（#1309）', () => {
  it('預設收合：一顆按鈕講幾顆、哪些工具，帶 aria-expanded；工具卡與思考都不在畫面上，回覆照畫', () => {
    show(turn({ steps: 4 }));
    const button = runButton();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toBe('讀取了 3 個檔案、寫入了 1 個檔案');
    expect(screen.queryAllByTestId('tool-entry')).toHaveLength(0);
    expect(screen.queryAllByTestId('reasoning-row')).toHaveLength(1); // 只剩回覆那一則自己的
    expect(screen.getByText('人事最久沒更新。')).toBeTruthy();
    // 不開 live region：段長大時列上的數字會變，不唸。
    expect(button.closest('[role=status]')).toBeNull();
    expect(screen.getByTestId('tool-run').querySelector('[role=status]')).toBeNull();
  });

  it('點開：原本的工具卡與思考照順序畫在裡面，每一則還是一格可定位的 item', () => {
    show(turn({ steps: 4 }));
    fireEvent.click(runButton());
    expect(runButton().getAttribute('aria-expanded')).toBe('true');
    const run = screen.getByTestId('tool-run');
    const cards = within(run).getAllByTestId('tool-entry');
    expect(cards).toHaveLength(4);
    expect(within(run).getAllByTestId('reasoning-row')).toHaveLength(4);
    expect(
      cards[0]!.closest('[data-slot=message-scroller-item]')?.getAttribute('data-message-id'),
    ).toBe('tool-c1');
    fireEvent.click(runButton());
    expect(runButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('每一顆一列過去式，不掛狀態 Badge；再點那一列才是參數與結果', () => {
    show(turn({ steps: 2 }));
    fireEvent.click(runButton());
    expect(rows().map((row) => row.textContent)).toEqual(['已讀取 /kb/1.md', '已寫入 /kb/2.md']);
    const first = rows()[0]!;
    expect(first.getAttribute('aria-expanded')).toBe('false');
    const card = screen.getAllByTestId('tool-entry')[0]!;
    expect(card.querySelector('pre')).toBeNull();
    fireEvent.click(first);
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(card.querySelector('pre')).not.toBeNull();
  });

  it('只有一顆也收成一列，打開是那一顆的一列，不是直接攤成工具卡', () => {
    show(turn({ steps: 1 }));
    const button = runButton();
    expect(button.textContent).toBe('寫入了 1 個檔案');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByTestId('tool-entry')).toHaveLength(0);
    fireEvent.click(button);
    const run = screen.getByTestId('tool-run');
    expect(rows(run).map((row) => row.textContent)).toEqual(['已寫入 /kb/1.md']);
    expect(within(run).getAllByTestId('reasoning-row')).toHaveLength(1);
    expect(run.querySelector('[data-slot="step-list"]')).not.toBeNull();
  });

  it('還在跑的那顆在段外，是一列現在式；前面完成的照收', () => {
    show(turn({ steps: 3, running: true, reply: false }));
    expect(runButton().textContent).toBe('讀取了 2 個檔案、寫入了 1 個檔案');
    const cards = screen.getAllByTestId('tool-entry');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute('data-status')).toBe('running');
    expect(rows()[0]!.textContent).toBe('正在讀取 /kb/x.md…');
  });

  it('不認得的工具（MCP）那一列寫「使用」，列尾補原始工具名', () => {
    const script = new Script();
    show(
      reduceAll(emptyConversation(), [
        script.running(),
        script.started('c1', 'mcp__crm__lookup', { query: '王小明' }),
      ]),
    );
    expect(rows()[0]!.textContent).toBe('正在使用工具 王小明…mcp__crm__lookup');
  });

  it('失敗的卡照舊：標題加錯誤、帶狀態字，不寫成一句', () => {
    const script = new Script();
    show(
      reduceAll(emptyConversation(), [
        script.running(),
        script.started('c1', 'read_file', { file_path: '/kb/1.md' }),
        script.failed('c1', '找不到檔案'),
      ]),
    );
    expect(screen.queryByTestId('tool-run')).toBeNull();
    expect(rows()[0]!.textContent).toContain('讀取 找不到檔案');
    expect(rows()[0]!.textContent).toContain('失敗');
  });

  it('從觀測分頁定位到收起來的卡：先展開那一段，再找得到那一格', () => {
    show(turn({ steps: 4 }));
    expect(findTranscriptItem('tool-c3')).toBeUndefined();
    let item: HTMLElement | undefined;
    act(() => {
      item = locateTranscriptItem('tool-c3');
    });
    expect(item?.getAttribute('data-message-id')).toBe('tool-c3');
    expect(item?.querySelector('[data-testid=tool-entry]')).not.toBeNull();
    expect(runButton().getAttribute('aria-expanded')).toBe('true');
    expect(item?.closest('[data-slot="step-list"]')).not.toBeNull();
    // 不在任何一段裡、也不在畫面上的：照舊找不到。
    expect(locateTranscriptItem('tool-nope')).toBeUndefined();
  });

  it('使用者收起那一段之後再定位一次，照樣打開、找得到（開關狀態在呼叫端，patch 0017）', () => {
    show(turn({ steps: 4 }));
    act(() => {
      locateTranscriptItem('tool-c2');
    });
    expect(runButton().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(runButton());
    expect(runButton().getAttribute('aria-expanded')).toBe('false');
    expect(findTranscriptItem('tool-c2')).toBeUndefined();
    let item: HTMLElement | undefined;
    act(() => {
      item = locateTranscriptItem('tool-c2');
    });
    expect(runButton().getAttribute('aria-expanded')).toBe('true');
    expect(item?.getAttribute('data-message-id')).toBe('tool-c2');
  });

  it('段裡的思考列照原本的順序夾在工具卡之間', () => {
    show(turn({ steps: 3 }));
    fireEvent.click(runButton());
    const run = screen.getByTestId('tool-run');
    const order = [...run.querySelectorAll('[data-message-id]')].map((el) =>
      el.querySelector('[data-testid=tool-entry]') !== null ? 'tool' : 'reasoning',
    );
    expect(order).toEqual(['reasoning', 'tool', 'reasoning', 'tool', 'reasoning', 'tool']);
  });

  it('收合與展開都沒有 axe 違規', async () => {
    const { container } = show(turn({ steps: 4 }));
    expect(await axeViolations(container)).toEqual([]);
    fireEvent.click(runButton());
    expect(await axeViolations(container)).toEqual([]);
    fireEvent.click(rows()[0]!);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('只想沒說話的那一步寫「思考了 N 秒」，有正文的回覆不寫秒數（#3020）', () => {
    const state = turn({ steps: 1 });
    const timed = {
      ...state,
      entries: state.entries.map((entry) =>
        entry.kind === 'ai' ? { ...entry, startedAt: 1_000, settledAt: 4_200 } : entry,
      ),
    };
    show(timed);
    fireEvent.click(runButton());
    const titles = screen
      .getAllByTestId('reasoning-row')
      .map((row) => row.querySelector('summary')!.textContent);
    expect(titles).toEqual(['思考了 3 秒', '思考過程']);
  });
});

describe('執行與活動用時（#3926）', () => {
  /** 兩步：思考 1000–1400、讀檔 1500–2000；思考 2100–2300、寫檔 2300 開始、2800 核准、3300 收尾。 */
  const TIMES: Record<string, { startedAt: number; settledAt: number; approvedAt?: number }> = {
    r1: { startedAt: 1000, settledAt: 1400 },
    'tool-c1': { startedAt: 1500, settledAt: 2000 },
    r2: { startedAt: 2100, settledAt: 2300 },
    'tool-c2': { startedAt: 2300, settledAt: 3300, approvedAt: 2800 },
  };
  const timed = (state: ReturnType<typeof turn>) => ({
    ...state,
    entries: state.entries.map((entry) => {
      const times = TIMES[entry.id];
      return times === undefined || (entry.kind !== 'ai' && entry.kind !== 'tool')
        ? entry
        : { ...entry, ...times };
    }),
  });

  it('收合列的名稱就是畫面上的字：計數句接「活動用時」，核准等待與空檔不算', () => {
    const state = timed(turn({ steps: 2 }));
    expect(state.entries.some((entry) => entry.id === 'tool-c2')).toBe(true);
    show(state);
    // 400 + 500 + 200 + 500 = 1600 ms
    const button = runButton();
    expect(button.textContent).toBe('讀取了 1 個檔案、寫入了 1 個檔案，活動用時 1 秒');
    expect(screen.getByRole('button', { name: /活動用時 1 秒/ })).toBe(button);
    expect(screen.getByTestId('tool-run').querySelector('[aria-live],[role=status]')).toBeNull();
  });

  it('點開：每顆「已…」列尾寫「執行」，算進按鈕名稱；核准前等的那段不算', () => {
    show(timed(turn({ steps: 2 })));
    fireEvent.click(runButton());
    const [read, write] = rows();
    expect(read!.textContent).toContain('執行 500 ms');
    expect(write!.textContent).toContain('執行 500 ms');
    expect(screen.getAllByRole('button', { name: /^已.*，執行 500 ms$/ })).toHaveLength(2);
  });

  it('只有一顆的段（StepRow 那條路）一樣接活動用時', () => {
    show(timed(turn({ steps: 1, reply: false })));
    expect(screen.getByRole('button', { name: /個檔案，活動用時/ }).textContent).toBe(
      '寫入了 1 個檔案，活動用時 900 ms',
    );
  });

  it('沒帶時刻（frame 的時刻都一樣）：兩種時間都不畫', () => {
    show(turn({ steps: 2 }));
    expect(runButton().textContent).not.toContain('活動用時');
    fireEvent.click(runButton());
    expect(screen.queryAllByTestId('tool-exec-time')).toHaveLength(0);
  });
});
