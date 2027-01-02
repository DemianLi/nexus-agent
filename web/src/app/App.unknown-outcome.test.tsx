/** `App` 的畫面測試：「上一次的結果不明」的面板（#4801）。後端還不會送這一種，frame 是手餵的。 */
import { parseUnknownOutcomeParams } from '@nexus/wire';
import type { Event, WireClient } from '@nexus/wire';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import {
  approvalFrame,
  fakeClient,
  findPanel,
  frame,
  PANEL_WAIT,
  questionFrame,
  questionPanel,
} from '@/test/app-harness.fixture';

const LABEL = '上一次的結果不明';

const OLD = {
  log: 'root',
  seq: 4,
  callId: 'c-4',
  tool: 'mcp__mail__send',
  arguments: '{"to":"old@example.com"}',
  time: Date.UTC(2026, 11, 31, 12),
};

function unknownFrame(
  items: readonly object[] = [OLD],
  { interruptId = 'int-u', question = 'q-1', tool = 'mcp__mail__send' } = {},
): Event {
  return frame('input.requested', [], {
    interrupt_id: interruptId,
    payload: {
      kind: 'unknown_outcome',
      question,
      current: { log: 'root', seq: 9, callId: 'c-9', tool, arguments: '{"to":"new@example.com"}' },
      items,
    },
  });
}

const THREE = [
  OLD,
  { ...OLD, seq: 5, tool: 'mcp__db__insert', code: 'MCP_TIMEOUT', argumentsTruncated: true },
  { log: 'sub-1', seq: 0, agent: '研究員', unreadable: true },
];

type Reply = Awaited<ReturnType<WireClient['inputRespond']>>;

const OK = { type: 'success', id: 1, result: { ok: true, value: { accepted: true } } } as const;

const elsewhere = (choices: readonly string[]) =>
  ({
    type: 'error',
    id: 1,
    error: 'interrupt_already_answered',
    message: '已經有人答了',
    choices,
  }) as unknown as Reply;

interface Sent {
  readonly interrupt_id: string;
  readonly response: unknown;
}

async function open(
  events: readonly Event[],
  reply: (call: number) => Reply | Promise<Reply> = () => OK,
) {
  const made = fakeClient(events);
  const calls: Sent[] = [];
  const client: WireClient = {
    ...made.client,
    inputRespond: async (_threadId, params) => {
      calls.push(params);
      return reply(calls.length - 1);
    },
  };
  render(<App client={client} />);
  const panel = await findPanel(LABEL);
  return { panel, calls, downlink: made.downlink, opened: made.opened };
}

/** 給一幀就結束的下行：畫得出卡，接著就是斷線。 */
async function* never(event: Event) {
  yield event;
}

const button = (panel: HTMLElement, name: string | RegExp) =>
  within(panel).getByRole('button', { name });

const answersOf = (call: Sent) =>
  (call.response as { answers: { choice: string }[] }).answers.map((answer) => answer.choice);

const gone = () =>
  waitFor(() => expect(screen.queryByRole('region', { name: LABEL })).toBeNull(), PANEL_WAIT);

describe('「上一次的結果不明」的面板', () => {
  // 要排第一：React 同一個元件的缺 key 警告整個行程只印一次。
  it('好幾筆畫出來時 React 沒有缺 key 的警告', async () => {
    const errors = vi.spyOn(console, 'error');
    await open([unknownFrame(THREE)]);
    expect(errors.mock.calls.filter((call) => String(call[0]).includes('key'))).toEqual([]);
  });

  it('同一個工具：卡上有兩筆的工具名與參數、為什麼不明，後果照同工具寫', async () => {
    const { panel } = await open([unknownFrame()]);
    const old = within(panel).getByTestId('unknown-item');
    expect(old.textContent).toContain('mcp__mail__send');
    expect(old.textContent).toContain('old@example.com');
    expect(old.textContent).toContain('沒有收到結果');
    const current = within(panel).getByTestId('unknown-current');
    expect(current.textContent).toContain('mcp__mail__send');
    expect(current.textContent).toContain('new@example.com');
    expect(panel.textContent).toContain('已經完成：眼前這次不會執行。');
    expect(panel.textContent).toContain('再做一次：執行眼前這次，用眼前的參數。');
    expect(panel.textContent).toContain('停在這裡：不執行，這一輪結束，下次還會再問。');
    expect(within(panel).queryByTestId('approval-card')).toBeNull();
    expect(
      within(panel)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['已經完成，繼續', '再做一次', '停在這裡']);
    for (const each of within(panel).getAllByRole('button')) {
      expect(each.getAttribute('aria-pressed')).toBe('false');
    }
  });

  it('主對話那一筆的時間那一行不以「・」結尾', async () => {
    const { panel } = await open([unknownFrame()]);
    const line = within(panel).getByTestId('unknown-item').querySelector('p')!;
    expect(line.textContent).toMatch(/・沒有收到結果$/u);
  });

  it('別的工具：後果的字不同', async () => {
    const { panel } = await open([unknownFrame([OLD], { tool: 'mcp__db__insert' })]);
    expect(panel.textContent).toContain('眼前這次照一般規則走，需要時會再請你核准');
    expect(panel.textContent).toContain('先重做舊的，眼前這次先不執行');
    expect(panel.textContent).not.toContain('眼前這次不會執行');
  });

  it.each([
    ['已經完成，繼續', 'done'],
    ['再做一次', 'redo'],
    ['停在這裡', 'stop'],
  ])('按「%s」送出 %s，連點兩下只送一次，收下才收卡', async (label, choice) => {
    let accept: (reply: Reply) => void = () => {};
    const { panel, calls } = await open(
      [unknownFrame()],
      () => new Promise<Reply>((resolve) => (accept = resolve)),
    );
    const pressed = button(panel, label);
    // 同一個 act 裡兩下：第二下比重畫早到。
    act(() => {
      pressed.click();
      pressed.click();
    });
    await waitFor(() => expect(pressed.getAttribute('aria-disabled')).toBe('true'));
    expect(calls).toEqual([
      {
        namespace: [],
        interrupt_id: 'int-u',
        response: {
          kind: 'unknown_outcome',
          question: 'q-1',
          answers: [{ log: 'root', seq: 4, choice }],
        },
      },
    ]);
    expect(screen.getByRole('region', { name: LABEL })).not.toBeNull();
    await act(async () => accept(OK));
    await gone();
  });

  it('三筆：選完前兩筆不送、可以改，選完第三筆送三個；讀不到的沒有「再做一次」，截短有寫', async () => {
    const { panel, calls } = await open([unknownFrame(THREE)]);
    const items = within(panel).getAllByTestId('unknown-item');
    expect(items[1]!.textContent).toContain('參數太長');
    expect(items[1]!.textContent).toContain('送出之後逾時了');
    expect(items[0]!.textContent).not.toContain('參數太長');
    expect(items[2]!.textContent).toContain('這個子代理的紀錄讀不到，不知道它做過什麼');
    expect(items[2]!.textContent).toContain('研究員');
    expect(within(items[2]!).queryByRole('button', { name: /再做一次/ })).toBeNull();
    expect(within(items[2]!).getAllByRole('button')).toHaveLength(2);

    const first = button(panel, '已經完成，繼續（第 1 筆：mcp__mail__send）');
    fireEvent.click(first);
    fireEvent.click(button(panel, '再做一次（第 2 筆：mcp__db__insert）'));
    expect(first.getAttribute('aria-pressed')).toBe('true');
    const changed = button(panel, '再做一次（第 1 筆：mcp__mail__send）');
    fireEvent.click(changed);
    expect(first.getAttribute('aria-pressed')).toBe('false');
    expect(changed.getAttribute('aria-pressed')).toBe('true');
    expect(calls).toEqual([]);
    await act(async () => {
      fireEvent.click(button(panel, '已經完成，繼續（第 3 筆：讀不到的紀錄）'));
    });
    expect(calls).toHaveLength(1);
    expect(answersOf(calls[0]!)).toEqual(['redo', 'redo', 'done']);
    await gone();
  });

  it('任何一筆選「停在這裡」立刻送出，沒選的填停、選過的保留', async () => {
    const { panel, calls } = await open([unknownFrame(THREE)]);
    fireEvent.click(button(panel, '再做一次（第 1 筆：mcp__mail__send）'));
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 2 筆：mcp__db__insert）'));
    });
    expect(answersOf(calls[0]!)).toEqual(['redo', 'stop', 'stop']);
  });

  it('送出失敗：卡還在、選過的還在、寫原因，再按一次送得出去', async () => {
    const { panel, calls } = await open([unknownFrame()], (call) => {
      if (call === 0) throw new Error('連線斷了');
      return OK;
    });
    const pressed = button(panel, '再做一次');
    await act(async () => {
      fireEvent.click(pressed);
    });
    expect(within(panel).getByRole('alert').textContent).toContain('連線斷了');
    expect(pressed.getAttribute('aria-pressed')).toBe('true');
    expect(pressed.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => {
      fireEvent.click(pressed);
    });
    expect(calls).toHaveLength(2);
    await gone();
  });

  it('伺服器回錯誤封包：同樣留著卡', async () => {
    const { panel } = await open([unknownFrame()], () => ({
      type: 'error',
      id: 1,
      error: 'unknown_error',
      message: '請重試',
    }));
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(within(panel).getByRole('alert').textContent).toBe('沒送出去：請重試');
  });

  it('別人答過：用帶回來的選擇重送一次，並說明', async () => {
    const { panel, calls } = await open([unknownFrame()], (call) =>
      call === 0 ? elsewhere(['done']) : OK,
    );
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(calls.map(answersOf)).toEqual([['redo'], ['done']]);
    await gone();
    const said = '已經有人答了，對方選的是「已經完成，繼續」';
    expect((await screen.findAllByText(said)).length).toBeGreaterThan(0);
  });

  it('別人答過而重送又被擋：不再送第三次，卡留著並說明', async () => {
    // 第三次起收下：重送沒有上限的話，次數斷言會紅，而不是卡住。
    const { panel, calls } = await open([unknownFrame()], (call) =>
      call < 3 ? elsewhere(['done']) : OK,
    );
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(calls).toHaveLength(2);
    expect(within(panel).getByRole('alert').textContent).toBe('這次的選擇沒有被收下。');
    expect(panel.textContent).toContain('對方選的是「已經完成，繼續」');
  });

  it('別人答過而卡已經收掉：不重送', async () => {
    let answer: (reply: Reply) => void = () => {};
    const { panel, calls, downlink, opened } = await open(
      [unknownFrame()],
      () => new Promise<Reply>((resolve) => (answer = resolve)),
    );
    fireEvent.click(button(panel, '再做一次'));
    await act(async () => {
      downlink.push(opened[0]!, [frame('lifecycle', [], { event: 'running', graph_name: 'root' })]);
    });
    await gone();
    await act(async () => answer(elsewhere(['done'])));
    expect(calls).toHaveLength(1);
  });

  it('回應回來之前同一個中斷 id 換了下一題：新的那張不收掉', async () => {
    let accept: (reply: Reply) => void = () => {};
    const { panel, downlink, opened } = await open(
      [unknownFrame()],
      () => new Promise<Reply>((resolve) => (accept = resolve)),
    );
    fireEvent.click(button(panel, '再做一次'));
    await act(async () => {
      downlink.push(opened[0]!, [unknownFrame([OLD], { question: 'q-2' })]);
    });
    await act(async () => accept(OK));
    await waitFor(
      () => expect(screen.getByRole('region', { name: LABEL })).not.toBe(panel),
      PANEL_WAIT,
    );
    const next = screen.getByRole('region', { name: LABEL });
    await waitFor(() => expect(document.activeElement).toBe(next), PANEL_WAIT);
    expect(button(next, '再做一次').getAttribute('aria-pressed')).toBe('false');
    expect(button(next, '再做一次').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('同一個中斷 id 換成核准卡：畫面換掉，焦點落在新面板上', async () => {
    const { panel, downlink, opened } = await open([unknownFrame()]);
    button(panel, '再做一次').focus();
    await act(async () => {
      downlink.push(opened[0]!, [
        approvalFrame([{ name: 'edit_file', allowed: ['approve'] }], 'int-u'),
      ]);
    });
    const approval = await findPanel('等待核准：edit_file');
    await waitFor(() => expect(document.activeElement).toBe(approval), PANEL_WAIT);
  });

  it('輸入框藏起來、草稿留著；Esc 不做事', async () => {
    const made = fakeClient([]);
    render(<App client={made.client} />);
    const composer = await screen.findByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(composer, { target: { value: '打到一半' } });
    await waitFor(() => expect(made.opened).toHaveLength(1));
    await act(async () => {
      made.downlink.push(made.opened[0]!, [{ ...unknownFrame(), seq: 1_000_000 } as Event]);
    });
    const panel = await findPanel(LABEL);
    expect(composer.closest('[inert]')).not.toBeNull();
    fireEvent.keyDown(button(panel, '再做一次'), { key: 'Escape' });
    expect(screen.getByRole('region', { name: LABEL })).not.toBeNull();
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    await gone();
    expect(composer.value).toBe('打到一半');
    expect(composer.closest('[inert]')).toBeNull();
  });

  it('子代理、時間、錯誤碼與眼前那筆的截短都寫出來；主對話那筆不寫子代理', async () => {
    const { panel } = await open([
      unknownFrame([
        OLD,
        { ...OLD, seq: 5, agent: '研究員', code: 'MCP_INTERRUPTED' },
        { ...OLD, seq: 6, code: 'X_OTHER' },
      ]),
    ]);
    const items = within(panel).getAllByTestId('unknown-item');
    expect(items[0]!.textContent).not.toContain('子代理');
    expect(items[0]!.textContent).toContain('2026/12/31');
    expect(items[0]!.textContent).toContain('第 1 筆');
    expect(items[1]!.textContent).toContain('子代理「研究員」做的');
    expect(items[1]!.textContent).toContain('送出之後斷線了');
    expect(items[2]!.textContent).toContain('中斷了（X_OTHER）');
  });

  it('眼前那筆截短要寫；讀不到那筆的後果不提「再做一次」', async () => {
    const event = unknownFrame([THREE[2]!]);
    const data = (event.params as { data: { payload: { current: object } } }).data;
    data.payload.current = { ...data.payload.current, argumentsTruncated: true };
    const { panel } = await open([event]);
    expect(within(panel).getByTestId('unknown-current').textContent).toContain('參數太長');
    expect(within(panel).getByTestId('consequences').textContent).not.toContain('再做一次');
  });

  it.each([
    ['不是陣列', 'done'],
    ['筆數不對', ['done', 'done']],
    ['不認得的值', ['yes']],
    ['沒有帶', undefined],
  ])('別人答過但帶回來的選擇%s：不重送，卡留著', async (_name, choices) => {
    const { panel, calls } = await open(
      [unknownFrame()],
      () => ({ ...elsewhere([]), choices }) as unknown as Reply,
    );
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(calls).toHaveLength(1);
    expect(within(panel).getByRole('alert').textContent).toBe('這次的選擇沒有被收下。');
    expect(within(panel).getByText('已經有人答了')).not.toBeNull();
    expect(panel.textContent).not.toContain('對方選的是');
    expect(button(panel, '再做一次').getAttribute('aria-pressed')).toBe('true');
  });

  it('重送還在路上時卡上寫「已經有人答了」與「送出中」', async () => {
    const { panel } = await open([unknownFrame()], (call) =>
      call === 0 ? elsewhere(['done']) : new Promise<Reply>(() => {}),
    );
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(panel.textContent).toContain('已經有人答了');
    expect(panel.textContent).toContain('送出中');
  });

  it('回答送回那顆中斷自己的 namespace', async () => {
    const event = unknownFrame();
    (event.params as unknown as { namespace: string[] }).namespace = ['tools:a'];
    const { panel, calls } = await open([event]);
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect((calls[0] as Sent & { namespace: string[] }).namespace).toEqual(['tools:a']);
  });

  it('收下之後同一題又掛上來：按得動，不卡在送出中', async () => {
    const { panel, downlink, opened } = await open([unknownFrame()]);
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    await act(async () => {
      downlink.push(opened[0]!, [unknownFrame()]);
    });
    const again = await findPanel(LABEL);
    await waitFor(() => {
      expect(button(again, '再做一次').getAttribute('aria-disabled')).not.toBe('true');
      expect(again.textContent).not.toContain('送出中');
    }, PANEL_WAIT);
  });

  it('換成下一題結果不明：焦點落在新面板上', async () => {
    const { panel, downlink, opened } = await open([unknownFrame()]);
    button(panel, '再做一次').focus();
    await act(async () => {
      downlink.push(opened[0]!, [unknownFrame([OLD], { question: 'q-2' })]);
    });
    await waitFor(() => {
      const next = screen.getByRole('region', { name: LABEL });
      expect(next).not.toBe(panel);
      expect(document.activeElement).toBe(next);
    }, PANEL_WAIT);
  });

  const SAME = [OLD, { ...OLD, seq: 5 }, { ...OLD, seq: 6 }];

  it('三筆、別人答過：帶回來的選擇逐筆對應，打勾跟著換', async () => {
    const { panel, calls } = await open([unknownFrame(SAME)], (call) =>
      call === 0 ? elsewhere(['done', 'redo', 'stop']) : new Promise<Reply>(() => {}),
    );
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 1 筆：mcp__mail__send）'));
    });
    expect((calls[1]!.response as { answers: unknown }).answers).toEqual([
      { log: 'root', seq: 4, choice: 'done' },
      { log: 'root', seq: 5, choice: 'redo' },
      { log: 'root', seq: 6, choice: 'stop' },
    ]);
    for (const name of [
      '已經完成，繼續（第 1 筆：mcp__mail__send）',
      '再做一次（第 2 筆：mcp__mail__send）',
      '停在這裡（第 3 筆：mcp__mail__send）',
    ]) {
      expect(button(panel, name).getAttribute('aria-pressed')).toBe('true');
    }
  });

  it('重送之前同一個中斷 id 換了下一題：不重送', async () => {
    let answer: (reply: Reply) => void = () => {};
    const { panel, calls, downlink, opened } = await open(
      [unknownFrame()],
      () => new Promise<Reply>((resolve) => (answer = resolve)),
    );
    fireEvent.click(button(panel, '已經完成，繼續'));
    await act(async () => {
      downlink.push(opened[0]!, [unknownFrame([OLD], { question: 'q-2' })]);
    });
    await act(async () => answer(elsewhere(['redo'])));
    expect(calls).toHaveLength(1);
  });

  it('三筆全選過又送出失敗：提示改任何一筆就送出；還沒全選的不提示', async () => {
    const { panel } = await open([unknownFrame(SAME)], () => {
      throw new Error('斷了');
    });
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 1 筆：mcp__mail__send）'));
    });
    expect(panel.textContent).not.toContain('改任何一筆');
    fireEvent.click(button(panel, '再做一次（第 2 筆：mcp__mail__send）'));
    await act(async () => {
      fireEvent.click(button(panel, '再做一次（第 3 筆：mcp__mail__send）'));
    });
    expect(panel.textContent).toContain('改任何一筆');
  });

  it('斷線時 App 把按鈕鎖住', async () => {
    const made = fakeClient([]);
    const client: WireClient = { ...made.client, openEvents: async () => never(unknownFrame()) };
    render(<App client={client} />);
    const panel = await findPanel(LABEL);
    await waitFor(
      () => expect(button(panel, '再做一次').getAttribute('aria-disabled')).toBe('true'),
      PANEL_WAIT,
    );
  });

  it('同一個中斷 id 從提問換成核准：換一張卡', async () => {
    const made = fakeClient([questionFrame('same')]);
    render(<App client={made.client} />);
    await questionPanel();
    await act(async () => {
      made.downlink.push(made.opened[0]!, [
        { ...approvalFrame([{ name: 'edit_file', allowed: ['approve'] }], 'same'), seq: 2_000_000 },
      ]);
    });
    const approval = await findPanel('等待核准：edit_file');
    await waitFor(() => expect(document.activeElement).toBe(approval), PANEL_WAIT);
  });

  it('可捲的那一區進得了 Tab 順序', async () => {
    const { panel } = await open([unknownFrame()]);
    const region = within(panel).getByRole('group', { name: '上一次與眼前的動作' });
    expect(region.getAttribute('tabindex')).toBe('0');
  });
  it('no_such_interrupt（別人答了或對話已刪除）：兩種都講、指出路，不說這一題不存在，也不重送', async () => {
    const { panel, calls } = await open([unknownFrame()], () => ({
      type: 'error',
      id: 1,
      error: 'no_such_interrupt',
      message: '那顆中斷已經不在了',
    }));
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(within(panel).getByRole('alert').textContent).toBe(
      '可能已經有人答了，或這條對話已經刪除。重新整理可以看到目前的狀態。',
    );
    expect(panel.textContent).not.toContain('不在了');
    expect(calls).toHaveLength(1);
  });

  it('三筆別人答過：逐筆寫出對方選了什麼', async () => {
    const { panel } = await open([unknownFrame(SAME)], (call) =>
      call === 0 ? elsewhere(['done', 'redo', 'stop']) : new Promise<Reply>(() => {}),
    );
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 1 筆：mcp__mail__send）'));
    });
    expect(panel.textContent).toContain(
      '第 1 筆「已經完成，繼續」、第 2 筆「再做一次」、第 3 筆「停在這裡」',
    );
  });

  it('卡被收掉、同一題掛在另一顆中斷上：原本那次不重送', async () => {
    let answer: (reply: Reply) => void = () => {};
    const { panel, calls, downlink, opened } = await open(
      [unknownFrame()],
      () => new Promise<Reply>((resolve) => (answer = resolve)),
    );
    fireEvent.click(button(panel, '再做一次'));
    await act(async () => {
      downlink.push(opened[0]!, [
        frame('lifecycle', [], { event: 'running', graph_name: 'root' }),
        unknownFrame([OLD], { interruptId: 'int-other' }),
      ]);
    });
    await act(async () => answer(elsewhere(['done'])));
    expect(calls).toHaveLength(1);
  });

  it('兩份日誌同一個 seq：只按第一筆的再做一次，不送、第二筆不打勾', async () => {
    const items = [OLD, { ...OLD, log: 'sub-1', agent: '研究員' }];
    const { panel, calls } = await open([unknownFrame(items)]);
    await act(async () => {
      fireEvent.click(button(panel, '再做一次（第 1 筆：mcp__mail__send）'));
    });
    expect(calls.map(answersOf)).toEqual([]);
    expect(button(panel, '再做一次（第 2 筆：mcp__mail__send）').getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('全選過、還在送出中：不寫重送提示', async () => {
    const { panel } = await open([unknownFrame(SAME)], () => new Promise<Reply>(() => {}));
    for (const n of [1, 2, 3]) {
      await act(async () => {
        fireEvent.click(button(panel, `再做一次（第 ${n} 筆：mcp__mail__send）`));
      });
    }
    expect(panel.textContent).toContain('送出中');
    expect(panel.textContent).not.toContain('改任何一筆');
  });

  it('只有一筆送出失敗：不寫重送提示', async () => {
    const { panel } = await open([unknownFrame()], () => {
      throw new Error('斷了');
    });
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(panel.textContent).toContain('沒送出去');
    expect(panel.textContent).not.toContain('改任何一筆');
  });

  it('再按一次：上一次的錯誤與「已經有人答了」都清掉', async () => {
    const { panel } = await open([unknownFrame()], (call) =>
      call < 2 ? elsewhere(['done']) : new Promise<Reply>(() => {}),
    );
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(panel.textContent).toContain('已經有人答了');
    expect(within(panel).getByRole('alert')).not.toBeNull();
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(panel.textContent).not.toContain('已經有人答了');
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(panel.textContent).toContain('送出中');
  });

  it('一筆的標題不帶序號；打勾只畫在選過的那一顆', async () => {
    const { panel } = await open([unknownFrame()], () => new Promise<Reply>(() => {}));
    expect(panel.textContent).toContain('上一次：結果不明');
    expect(within(panel).queryByTestId('unknown-status')).toBeNull();
    fireEvent.click(button(panel, '再做一次'));
    expect(button(panel, '再做一次').querySelector('svg')).not.toBeNull();
    expect(button(panel, '停在這裡').querySelector('svg')).toBeNull();
    const status = within(panel).getByTestId('unknown-status');
    expect([...status.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['送出中…']);
  });

  it('送出失敗時狀態區只有那一句，不留空段落', async () => {
    const { panel } = await open([unknownFrame()], () => {
      throw new Error('斷了');
    });
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    const status = within(panel).getByTestId('unknown-status');
    expect([...status.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['沒送出去：斷了']);
  });

  it('拋出的不是 Error 也照寫原因', async () => {
    const { panel } = await open([unknownFrame()], () => {
      throw '代理斷線';
    });
    await act(async () => {
      fireEvent.click(button(panel, '再做一次'));
    });
    expect(within(panel).getByRole('alert').textContent).toBe('沒送出去：代理斷線');
  });

  it('讀不到、又沒有子代理名的那一筆：只有固定那一句與後果，沒有空的一行', async () => {
    const { panel } = await open([unknownFrame([{ log: 's', seq: 0, unreadable: true }])]);
    const item = within(panel).getByTestId('unknown-item');
    expect([...item.children].map((child) => child.tagName)).toEqual(['H3', 'P']);
  });

  it.each([
    ['核准', 'int-a', 'int-b'],
    ['結果不明（同一題、另一顆中斷）', 'int-a', 'int-b'],
  ])('%s換成另一顆中斷：換一張卡', async (name, first, second) => {
    const make = (id: string): Event =>
      name === '核准'
        ? approvalFrame([{ name: 'edit_file', allowed: ['approve'] }], id)
        : unknownFrame([OLD], { interruptId: id });
    const label = name === '核准' ? '等待核准：edit_file' : LABEL;
    const made = fakeClient([make(first)]);
    render(<App client={made.client} />);
    const panel = await findPanel(label);
    await act(async () => {
      made.downlink.push(made.opened[0]!, [
        frame('lifecycle', [], { event: 'running', graph_name: 'root' }),
        { ...make(second), seq: 2_000_000 } as Event,
      ]);
    });
    await waitFor(() => {
      expect(screen.getByRole('region', { name: label })).not.toBe(panel);
    }, PANEL_WAIT);
  });

  it('送出的整份過得了伺服器那一側的嚴格解析', async () => {
    const question = '0123456789abcdef0123456789abcdef';
    const { panel, calls } = await open([unknownFrame(THREE, { question })]);
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 1 筆：mcp__mail__send）'));
    });
    const parsed = parseUnknownOutcomeParams(calls[0]);
    expect(parsed?.response.answers).toEqual([
      { log: 'root', seq: 4, choice: 'stop' },
      { log: 'root', seq: 5, choice: 'stop' },
      { log: 'sub-1', seq: 0, choice: 'stop' },
    ]);
  });
});

describe('「上一次的結果不明」的面板：邊界', () => {
  it('兩筆、別人先答：逐筆寫出第 N 筆', async () => {
    const { panel } = await open([unknownFrame([OLD, { ...OLD, seq: 5 }])], (call) =>
      call === 0 ? elsewhere(['done', 'redo']) : new Promise<Reply>(() => {}),
    );
    await act(async () => {
      fireEvent.click(button(panel, '停在這裡（第 1 筆：mcp__mail__send）'));
    });
    expect(panel.textContent).toContain('第 1 筆「已經完成，繼續」、第 2 筆「再做一次」');
  });

  it('`argumentsTruncated: false`：兩筆都不寫截短', async () => {
    const event = unknownFrame([{ ...OLD, argumentsTruncated: false }]);
    const data = (event.params as unknown as { data: { payload: { current: object } } }).data;
    data.payload.current = { ...data.payload.current, argumentsTruncated: false };
    const { panel } = await open([event]);
    expect(panel.textContent).not.toContain('參數太長');
  });
});
