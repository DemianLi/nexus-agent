import type { Event } from '@nexus/wire';
import { emptyConversation, INBOX, reduceAll } from '@nexus/wire';
import type { ToolEntry } from '@nexus/wire';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReasoningDisplayContext } from '@/features/transcript/reasoning-display';
import { Transcript } from '@/features/transcript/transcript';
import { MAX_TOKENS_NOTICE } from '@/features/tool/max-tokens-view';
import { STOPPED_FOOTER_TEXT, TIMED_OUT_FOOTER_TEXT } from '@/shared/lib/stop-cause';
import {
  SETTLED_NOTICE_TEXT,
  SETTLED_NOTICE_TIMED_OUT_TEXT,
  SETTLED_NOTICE_UNKNOWN_TEXT,
} from '@/features/queue/view';
import { frame } from '@/test/frame';

/**
 * 推理列與正文空的回覆（[#527](https://github.com/DemianLi/nexus-agent/issues/527)、#565）。只想、只呼叫工具的
 * 那幾步會留下一則 `text: ''`、帶著推理的 AI entry；#562 之後重新整理也會有。狀態從真的 frame 用 `reduceAll` 折出來。
 */

afterEach(cleanup);

const ROOT = ['model_request:1'];

const running = () => frame('lifecycle', [], { event: 'running', graph_name: 'root' });
const start = (id: string) =>
  frame('messages', ROOT, { event: 'message-start', id: `run-${id}`, run_id: id });
const delta = (id: string, value: Record<string, unknown>) =>
  frame('messages', ROOT, { event: 'content-block-delta', index: 0, delta: value, run_id: id });
const finish = (id: string) =>
  frame('messages', ROOT, { event: 'message-finish', reason: 'stop', run_id: id });

/**
 * 人問的那一句：伺服器領走開跑時推的 `inbox`（`claimed`）。**不帶 `seq`**：各測試的 frame 在呼叫 {@link show} 之前就
 * 取好了 `seq`，這一顆若另取一個比它們大的，後面那些會被當成重複丟掉；沒有 `seq` 的 frame 不推進 `lastSeq`。
 */
const asked = (text: string): Event =>
  ({
    type: 'event',
    event_id: 't:asked',
    method: 'custom',
    params: {
      namespace: [],
      timestamp: 0,
      data: { name: INBOX, payload: { items: [], claimed: { id: 'q', text } } },
    },
  }) as Event;

function show(events: Event[]) {
  const state = reduceAll(emptyConversation(), [asked('問'), ...events]);
  render(<Transcript state={state} isFresh={() => false} />);
  return state;
}

const think = (id: string, reasoning: string) => delta(id, { type: 'reasoning-delta', reasoning });
const say = (id: string, text: string) => delta(id, { type: 'text-delta', text });
const bubbleIn = (entry: HTMLElement) => entry.querySelector('[data-slot=bubble]');
const rowIn = (entry: HTMLElement) => within(entry).queryByTestId('reasoning-row');
/**
 * 推理列是原生 `<details>`／`<summary>`，jsdom 認不出 summary 的角色：直接找元素。真實的角色與 expanded 由 guard 讀
 * Chromium 的 AX 樹。
 */
const summaryIn = (scope: HTMLElement) =>
  scope.querySelector<HTMLElement>('[data-testid=reasoning-row] summary')!;
const detailsIn = (scope: HTMLElement) =>
  scope.querySelector<HTMLDetailsElement>('[data-testid=reasoning-row] details')!;
/** summary 的名稱取自內容、跳過 `aria-hidden`（摘要與「·」、箭頭）：這裡只有純文字，照這條算就等於 accname。 */
function nameOf(summary: HTMLElement): string {
  const copy = summary.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"], [aria-hidden=""]'))
    hidden.remove();
  return copy.textContent?.trim() ?? '';
}

describe('正文空的回覆', () => {
  it('只有推理、講完了的那一步只畫推理列、不畫泡泡；有正文的那則照畫泡泡', () => {
    const state = show([
      running(),
      start('a'),
      think('a', '先想一下'),
      finish('a'),
      start('b'),
      say('b', '好了'),
      finish('b'),
    ]);
    // 前提：折疊器真的長出了那一則空的，而且帶著推理。
    expect(state.entries).toMatchObject([
      { kind: 'human' },
      { kind: 'ai', text: '', reasoning: '先想一下', streaming: false },
      { kind: 'ai', text: '好了' },
    ]);
    const [thought, reply] = screen.getAllByTestId('ai-entry');
    expect(rowIn(thought!)).not.toBeNull();
    expect(bubbleIn(thought!)).toBeNull();
    expect(rowIn(reply!)).toBeNull();
    expect(bubbleIn(reply!)?.textContent).toContain('好了');
  });

  it('不是模型回覆的新種類項目不畫、也不炸：整格不佔列表的間距', () => {
    // 線上的項目種類以後還會長，web 還不認得的那一格走到收尾分支會讀 `entry.text`。
    // 這裡用一則改成編出來的 `kind` 的回覆頂替（壓縮格 #896 有了真的畫法之後，不能再拿它當替身，#944）。
    const folded = reduceAll(emptyConversation(), [
      asked('問'),
      running(),
      start('a'),
      say('a', '你好'),
      finish('a'),
    ]);
    const entries = folded.entries.map((entry) =>
      entry.kind === 'ai' ? ({ ...entry, kind: 'not-yet-invented' } as never) : entry,
    );
    render(<Transcript state={{ ...folded, entries }} isFresh={() => false} />);
    expect(screen.queryByTestId('ai-entry')).toBeNull();
    expect(screen.queryByText('你好')).toBeNull();
    expect(screen.getByText('問')).toBeTruthy();
  });

  it('沒推理、講完了的空回覆整則不畫', () => {
    show([running(), start('a'), finish('a'), start('b'), say('b', '好了'), finish('b')]);
    expect(screen.getAllByTestId('ai-entry')).toHaveLength(1);
  });

  it('推理只有空白的，當作沒有推理', () => {
    show([running(), start('a'), think('a', '\n  \n'), finish('a')]);
    expect(screen.queryAllByTestId('ai-entry')).toHaveLength(0);
    expect(screen.queryByTestId('reasoning-row')).toBeNull();
  });

  it('正文只有空白的也算空：有推理只畫推理列，沒推理整則不畫', () => {
    show([
      running(),
      start('a'),
      think('a', '先想'),
      say('a', '\n\n'),
      finish('a'),
      start('b'),
      say('b', '\n'),
      finish('b'),
    ]);
    const entries = screen.getAllByTestId('ai-entry');
    expect(entries).toHaveLength(1);
    expect(rowIn(entries[0]!)).not.toBeNull();
    expect(bubbleIn(entries[0]!)).toBeNull();
  });

  it('推理之後先吐了空白：仍然是「思考中」', () => {
    show([running(), start('a'), think('a', '想'), say('a', '\n\n')]);
    const entry = screen.getByTestId('ai-entry');
    expect(nameOf(summaryIn(entry))).toBe('思考中');
  });

  it('還在吐字、沒推理的空回覆照畫帶游標的泡泡', () => {
    show([running(), start('a')]);
    const entry = screen.getByTestId('ai-entry');
    expect(bubbleIn(entry)?.querySelector('.stream-caret')).not.toBeNull();
  });

  it('還在吐字、有推理的空回覆只畫「思考中」的推理列，不疊帶游標的空泡泡', () => {
    show([running(), start('a'), think('a', '想')]);
    const entry = screen.getByTestId('ai-entry');
    expect(bubbleIn(entry)).toBeNull();
    expect(nameOf(summaryIn(entry))).toBe('思考中');
  });

  it('正文一開始吐字，推理就算講完了；泡泡帶游標', () => {
    show([running(), start('a'), think('a', '想'), say('a', '答')]);
    const entry = screen.getByTestId('ai-entry');
    expect(nameOf(summaryIn(entry))).toBe('思考過程');
    expect(bubbleIn(entry)?.querySelector('.stream-caret')).not.toBeNull();
  });

  it('被按了停止的空回覆照畫，底下講「已停止」', () => {
    show([
      running(),
      start('a'),
      frame('lifecycle', [], {
        event: 'failed',
        graph_name: 'root',
        error: '這一輪被中止了',
        aborted: true,
      }),
    ]);
    expect(screen.getByTestId('ai-entry').textContent).toContain('（已停止）');
  });

  it.each([
    ['時鐘到點', { kind: 'hook', reason: 'turn-timeout' }, TIMED_OUT_FOOTER_TEXT],
    ['人按了停止', { kind: 'user' }, STOPPED_FOOTER_TEXT],
    ['舊 server 沒帶原因', undefined, STOPPED_FOOTER_TEXT],
  ] as const)('講到一半停下（#1631）：%s，底下講對的那一句、不用紅字', (_name, cause, text) => {
    show([
      running(),
      start('a'),
      say('a', '寫到一半'),
      frame('lifecycle', [], {
        event: 'failed',
        graph_name: 'root',
        aborted: true,
        ...(cause === undefined ? {} : { cause }),
      }),
    ]);
    const entry = screen.getByTestId('ai-entry');
    const footer = within(entry).getByText(text);
    expect(footer.className).not.toContain('text-destructive');
    expect(entry.textContent).not.toContain(
      text === TIMED_OUT_FOOTER_TEXT ? STOPPED_FOOTER_TEXT : TIMED_OUT_FOOTER_TEXT,
    );
  });

  it('想到一半被按了停止：推理列講「思考過程」，不再是思考中', () => {
    show([
      running(),
      start('a'),
      think('a', '想到一半'),
      frame('lifecycle', [], {
        event: 'failed',
        graph_name: 'root',
        error: '這一輪被中止了',
        aborted: true,
      }),
    ]);
    const entry = screen.getByTestId('ai-entry');
    expect(nameOf(summaryIn(entry))).toBe('思考過程');
    expect(entry.textContent).toContain('（已停止）');
  });

  describe('撞到輸出上限（#608）', () => {
    const cut = () =>
      frame('lifecycle', [], { event: 'completed', graph_name: 'root', maxTokens: true });

    it('有字的那則照畫泡泡，底下多一行提示', () => {
      show([running(), start('a'), say('a', '寫到一半'), finish('a'), cut()]);
      const entry = screen.getByTestId('ai-entry');
      expect(bubbleIn(entry)?.textContent).toContain('寫到一半');
      expect(entry.textContent).toContain(MAX_TOKENS_NOTICE);
    });

    it('一個字都沒吐（只在寫工具參數時被切斷）：照畫提示，不畫空泡泡', () => {
      show([running(), start('a'), finish('a'), cut()]);
      const entry = screen.getByTestId('ai-entry');
      expect(entry.textContent).toBe(MAX_TOKENS_NOTICE);
      expect(bubbleIn(entry)).toBeNull();
    });

    it('只有推理：推理列加提示，不畫空泡泡', () => {
      show([running(), start('a'), think('a', '想'), finish('a'), cut()]);
      const entry = screen.getByTestId('ai-entry');
      expect(rowIn(entry)).not.toBeNull();
      expect(entry.textContent).toContain(MAX_TOKENS_NOTICE);
      expect(bubbleIn(entry)).toBeNull();
    });

    it('對照：沒撞到上限的沒有提示，沒字的那則照舊整則不畫', () => {
      show([
        running(),
        start('a'),
        say('a', '寫完了'),
        finish('a'),
        start('b'),
        finish('b'),
        frame('lifecycle', [], { event: 'completed', graph_name: 'root' }),
      ]);
      expect(screen.getAllByTestId('ai-entry')).toHaveLength(1);
      expect(document.body.textContent).not.toContain(MAX_TOKENS_NOTICE);
    });
  });

  it('出錯的空回覆照畫錯誤', () => {
    show([
      running(),
      start('a'),
      frame('messages', ROOT, { event: 'error', message: '供應商回 503', run_id: 'a' }),
    ]);
    expect(screen.getByTestId('ai-entry').textContent).toContain('供應商回 503');
  });
});

describe('推理列', () => {
  const long = '\n**First** we list the files.\nThen we read a.txt.\nNow read b.txt.\n';

  it('預設收合；收合那一列只有標題，不摘要思考內容（#3020）', () => {
    show([running(), start('a'), think('a', long), finish('a')]);
    expect(summaryIn(document.body).textContent).toBe('思考過程');
    expect(detailsIn(document.body).open).toBe(false);
  });

  it('串流中的標題是「思考中」，不帶推理的字', () => {
    show([running(), start('a'), think('a', long)]);
    expect(summaryIn(document.body).textContent).toBe('思考中');
  });

  it('展開後畫出推理全文（markdown）', () => {
    show([running(), start('a'), think('a', long), finish('a')]);
    fireEvent.click(summaryIn(document.body));
    expect(detailsIn(document.body).open).toBe(true);
    const row = screen.getByTestId('reasoning-row');
    expect(row.querySelector('strong')?.textContent).toBe('First');
    expect(row.textContent).toContain('Now read b.txt.');
  });

  it('子代理的回覆也畫推理列', () => {
    const SUB = ['tools:call-1', 'model_request:1'];
    show([
      running(),
      frame('messages', SUB, { event: 'message-start', id: 'run-s', run_id: 's' }),
      frame('messages', SUB, {
        event: 'content-block-delta',
        index: 0,
        delta: { type: 'reasoning-delta', reasoning: 'sub thinking' },
        run_id: 's',
      }),
      frame('messages', SUB, { event: 'message-finish', reason: 'stop', run_id: 's' }),
    ]);
    expect(screen.getByTestId('reasoning-row').textContent).toContain('sub thinking');
  });
});

describe('背景子代理結算通知（#851）', () => {
  const inbox = (payload: unknown): Event =>
    ({
      type: 'event',
      event_id: 't:inbox',
      method: 'custom',
      params: { namespace: [], timestamp: 0, data: { name: INBOX, payload } },
    }) as Event;
  const settled = {
    id: 'n',
    text: 'Background subagent finished.',
    source: { kind: 'subagent-settled' },
  };

  it('排在插話那一條時只畫一行小字，不畫成人的泡泡，給模型的英文也不出現', () => {
    const state = reduceAll(emptyConversation(), [
      running(),
      inbox({ items: [], nextStep: [settled] }),
    ]);
    render(<Transcript state={state} isFresh={() => false} />);
    expect(screen.getByText(`${SETTLED_NOTICE_UNKNOWN_TEXT}・下一步`)).toBeTruthy();
    expect(document.querySelector('[data-pending-settled]')).not.toBeNull();
    expect(document.querySelector('[data-pending-steer]')).toBeNull();
    expect(screen.queryByText(/Background subagent/)).toBeNull();
  });

  it('被領走之後折疊器長出 notice：同一格換成通知那一句，不留人的泡泡，也不畫英文', () => {
    const pending = reduceAll(emptyConversation(), [
      running(),
      inbox({ items: [], nextStep: [settled] }),
    ]);
    const { rerender } = render(<Transcript state={pending} isFresh={() => false} />);
    const slot = screen
      .getByText(`${SETTLED_NOTICE_UNKNOWN_TEXT}・下一步`)
      .closest('[data-slot="message-scroller-item"]');
    expect(slot).not.toBeNull();

    const claimed = reduceAll(pending, [
      inbox({
        items: [],
        nextStep: [],
        claimedNextStep: [{ id: 'n', text: settled.text, source: { kind: 'subagent-settled' } }],
      }),
    ]);
    expect(claimed.entries).toContainEqual(expect.objectContaining({ kind: 'notice' }));
    rerender(<Transcript state={claimed} isFresh={() => false} />);

    const notice = screen.getByText(SETTLED_NOTICE_UNKNOWN_TEXT);
    expect(notice.closest('[data-settled-notice]')).not.toBeNull();
    expect(document.querySelector('[data-pending-settled]')).toBeNull();
    expect(notice.closest('[data-slot="message-scroller-item"]')).toBe(slot);
    expect(screen.queryByText(/Background subagent/)).toBeNull();
    expect(document.querySelector('[data-pending-steer]')).toBeNull();
  });

  it('歷史重播長出的 notice（沒有 inboxId）畫成同一個樣子', () => {
    const state = {
      ...emptyConversation(),
      entries: [{ kind: 'notice', id: 'history-7', source: 'subagent-settled' }],
    } as ReturnType<typeof emptyConversation>;
    render(<Transcript state={state} isFresh={() => false} />);
    expect(
      screen.getByText(SETTLED_NOTICE_UNKNOWN_TEXT).closest('[data-settled-notice]'),
    ).not.toBeNull();
    expect(screen.queryByText(SETTLED_NOTICE_TEXT.completed)).toBeNull();
  });

  it.each([
    ['completed', '背景子代理已完成'],
    ['aborted', '背景子代理已被停止'],
    ['max-tokens', '背景子代理已達輸出上限，沒寫完'],
    ['error', '背景子代理失敗了'],
  ] as const)('歷史重播帶原因 %s 的 notice：畫成那一句（#884）', (reason, text) => {
    const state = {
      ...emptyConversation(),
      entries: [{ kind: 'notice', id: 'history-7', source: 'subagent-settled', reason }],
    } as ReturnType<typeof emptyConversation>;
    render(<Transcript state={state} isFresh={() => false} />);
    expect(screen.getByText(text).closest('[data-settled-notice]')).not.toBeNull();
  });

  it('歷史重播的 notice 帶時鐘到點的原因（#1847）：講超過時間上限', () => {
    const stopCause = { kind: 'hook', reason: 'turn-timeout' } as const;
    const state: ReturnType<typeof emptyConversation> = {
      ...emptyConversation(),
      entries: [
        {
          kind: 'notice',
          id: 'history-7',
          source: 'subagent-settled',
          reason: 'aborted',
          stopCause,
        },
      ],
    };
    render(<Transcript state={state} isFresh={() => false} />);
    expect(screen.getByText(SETTLED_NOTICE_TIMED_OUT_TEXT)).toBeTruthy();
  });

  it('即時：排著時說「被停止」，領走後同一格換成同一句，原因沒有在換格時丟掉（#884）', () => {
    const stopped = { ...settled, source: { kind: 'subagent-settled', reason: 'aborted' } };
    const pending = reduceAll(emptyConversation(), [
      running(),
      inbox({ items: [], nextStep: [stopped] }),
    ]);
    const { rerender } = render(<Transcript state={pending} isFresh={() => false} />);
    const slot = screen
      .getByText('背景子代理已被停止・下一步')
      .closest('[data-slot="message-scroller-item"]');
    expect(slot).not.toBeNull();

    const claimed = reduceAll(pending, [
      inbox({
        items: [],
        nextStep: [],
        claimedNextStep: [{ id: 'n', text: stopped.text, source: stopped.source }],
      }),
    ]);
    rerender(<Transcript state={claimed} isFresh={() => false} />);
    const notice = screen.getByText('背景子代理已被停止');
    expect(notice.closest('[data-settled-notice]')).not.toBeNull();
    expect(notice.closest('[data-slot="message-scroller-item"]')).toBe(slot);
    expect(screen.queryByText(SETTLED_NOTICE_TEXT.completed)).toBeNull();
  });
});

describe('背景子代理寄來的話與 send_message 卡（#861）', () => {
  const delegation: ToolEntry = {
    kind: 'tool',
    id: 'tool-d',
    callId: 'call-d',
    name: 'subagent',
    input: '{}',
    status: 'done',
    attribution: { kind: 'root' },
    meta: { kind: 'background-subagent', runId: 'bg-1', subagentType: 'researcher' },
  };
  const claimedRelay = (runId: string): Event =>
    ({
      type: 'event',
      event_id: 't:relay',
      method: 'custom',
      params: {
        namespace: [],
        timestamp: 0,
        data: {
          name: INBOX,
          payload: {
            items: [],
            claimed: {
              id: 'm',
              text: '三個檔案看過了',
              source: { kind: 'agent-message', senderSessionId: `root/${runId}`, runId },
            },
          },
        },
      },
    }) as Event;

  it('折疊器長出的來信畫成「某某 說」加上它寫的話：不是人的泡泡，名字從委派卡對回來', () => {
    const folded = reduceAll(emptyConversation(), [claimedRelay('bg-1')]);
    const state = { ...folded, entries: [delegation, ...folded.entries] };
    render(<Transcript state={state} isFresh={() => false} />);
    const card = document.querySelector('[data-agent-message]');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText('researcher 說')).toBeTruthy();
    expect(within(card as HTMLElement).getByText('三個檔案看過了')).toBeTruthy();
    expect(document.querySelector('[data-pending-steer]')).toBeNull();
  });

  it('重新整理後委派卡不在了：說背景子代理，不猜名字', () => {
    const state = reduceAll(emptyConversation(), [claimedRelay('bg-1')]);
    render(<Transcript state={state} isFresh={() => false} />);
    const card = document.querySelector('[data-agent-message]') as HTMLElement;
    expect(within(card).getByText('背景子代理 說')).toBeTruthy();
  });

  it('send_message 卡：標題與摘要說傳給誰，名字從委派卡對回來', () => {
    const send: ToolEntry = {
      ...delegation,
      id: 'tool-s',
      callId: 'call-s',
      name: 'send_message',
      input: '{"agent_id":"bg-1","message":"先看 A"}',
      meta: undefined,
    };
    const state = { ...emptyConversation(), entries: [delegation, send] };
    render(<Transcript state={state} isFresh={() => false} />);
    fireEvent.click(screen.getByRole('button', { name: '傳送了 1 則訊息' }));
    expect(screen.getByRole('button', { name: /已傳給 researcher：先看 A/ })).toBeTruthy();
  });
});

describe('reasoning="indicator"（#3568）', () => {
  function indicator(events: Event[]) {
    const state = reduceAll(emptyConversation(), [asked('問'), ...events]);
    return render(
      <ReasoningDisplayContext.Provider value="indicator">
        <Transcript state={state} isFresh={() => false} />
      </ReasoningDisplayContext.Provider>,
    );
  }

  it('想的時候只畫「思考中」：沒有摘要、沒有可展開的內容', () => {
    indicator([running(), start('a'), think('a', '先想一下')]);
    expect(screen.getByTestId('reasoning-indicator').textContent).toBe('思考中');
    expect(screen.queryByTestId('reasoning-row')).toBeNull();
    expect(screen.queryByText(/先想一下/u)).toBeNull();
  });

  it('想完：只想的那一步整則不畫，有正文的那則只畫正文', () => {
    indicator([
      running(),
      start('a'),
      think('a', '先想一下'),
      finish('a'),
      start('b'),
      think('b', '再想一下'),
      say('b', '好了'),
      finish('b'),
    ]);
    expect(screen.queryByTestId('reasoning-indicator')).toBeNull();
    expect(screen.queryByText(/想一下/u)).toBeNull();
    expect(screen.getAllByTestId('ai-entry')).toHaveLength(1);
    expect(screen.getByText('好了')).toBeTruthy();
  });
});

describe('捲到最新的訊息鈕（#3931）', () => {
  function userScrollsUp(viewport: HTMLElement) {
    for (const top of [500, 0]) {
      Object.defineProperty(viewport, 'scrollTop', {
        configurable: true,
        writable: true,
        value: top,
      });
      fireEvent.scroll(viewport);
    }
  }

  async function scrolledUp() {
    show([]);
    const viewport = screen.getByRole('region', { name: '對話訊息' });
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 200 });
    viewport.scrollTo = () => {};
    // 內容高度從每一則的框算（`bottom` 減 viewport 的 `top`）。
    const item = viewport.querySelector('[data-message-id]')!;
    item.getBoundingClientRect = () => ({ top: 0, bottom: 1000, left: 0, right: 0 }) as DOMRect;
    userScrollsUp(viewport);
    const button = screen.getByRole('button', { name: '捲到最新的訊息', hidden: true });
    await waitFor(() => expect(button.getAttribute('data-active')).toBe('true'));
    return { viewport, button };
  }

  it('焦點在鈕上按下，交給對話的捲動區', async () => {
    const { viewport, button } = await scrolledUp();
    button.focus();
    const focus = vi.spyOn(viewport, 'focus');
    fireEvent.click(button);
    expect(document.activeElement).toBe(viewport);
    // jsdom 不捲動，只能看傳進去的參數。
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('焦點已經在 body（按下沒讓鈕取得焦點），也交給捲動區', async () => {
    const { viewport, button } = await scrolledUp();
    fireEvent.click(button);
    expect(document.activeElement).toBe(viewport);
  });

  it('焦點在別處就不搶', async () => {
    const { button } = await scrolledUp();
    const elsewhere = document.body.appendChild(document.createElement('textarea'));
    elsewhere.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it('1024 以下是 44px 的觸控目標，以上維持原本大小', async () => {
    const { button } = await scrolledUp();
    expect([...button.classList]).toEqual(expect.arrayContaining(['size-11', 'lg:size-7']));
    expect(button.classList).not.toContain('size-7');
  });
});
