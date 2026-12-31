/** `Transcript` 的 `reveal`：停在指定的那一則，而且不搶走底下那個對話區的定位。真的捲到哪由 `e2e/conversation-search.e2e.ts` 量。 */

import { emptyConversation } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { locateTranscriptItem, Transcript, turnEntryId } from '@/features/transcript';
import { registerRunExpander, registerTranscriptScroller } from '@/features/transcript/locate';

afterEach(cleanup);

const said = (...seqs: number[]): ConversationState => ({
  ...emptyConversation(),
  entries: seqs.map((seq) => ({
    kind: 'human',
    id: turnEntryId(seq),
    text: `第 ${String(seq)} 句`,
    startedAt: 0,
  })) as unknown as ConversationState['entries'],
});

const marked = (testId: string) =>
  [...screen.getByTestId(testId).querySelectorAll('[data-located]')].map(
    (item) => item.textContent,
  );

test('只標示自己裡面那一則；底下同一條對話的定位照樣找得到自己的', () => {
  const never = () => false;
  const page = (viewer: boolean) => (
    <>
      <div data-testid="chat">
        <Transcript state={said(0, 5)} isFresh={never} />
      </div>
      {viewer && (
        <div data-testid="viewer">
          <Transcript state={said(0, 5, 9)} isFresh={never} reveal={turnEntryId(5)} />
        </div>
      )}
    </>
  );
  const { rerender } = render(page(true));
  expect(marked('viewer')).toEqual(['第 5 句']);
  expect(marked('chat')).toEqual([]);

  expect(locateTranscriptItem(turnEntryId(0))?.textContent).toBe('第 0 句');
  expect(marked('chat')).toEqual(['第 0 句']);
  rerender(page(false));
  expect(within(screen.getByTestId('chat')).getByText('第 5 句')).toBeTruthy();
  expect(locateTranscriptItem(turnEntryId(5))?.textContent).toBe('第 5 句');
});

test('指定的那一則不在：照畫，不標示', () => {
  render(
    <div data-testid="viewer">
      <Transcript state={said(0)} isFresh={() => false} reveal={turnEntryId(7)} />
    </div>,
  );
  expect(screen.getByText('第 0 句')).toBeTruthy();
  expect(marked('viewer')).toEqual([]);
});

test('不登記定位：捲動與展開都還是先登記的那一份', () => {
  const scrollTo = vi.fn(() => true);
  const expand = vi.fn(() => false);
  const undo = [registerTranscriptScroller(scrollTo), registerRunExpander(expand)];
  render(<Transcript state={said(0)} isFresh={() => false} reveal={turnEntryId(0)} />);
  locateTranscriptItem(turnEntryId(0));
  expect(scrollTo).toHaveBeenCalledWith(turnEntryId(0));
  locateTranscriptItem('tool-x');
  expect(expand).toHaveBeenCalledWith('tool-x');
  undo.forEach((each) => each());
});

describe('那一則晚一點才接上來', () => {
  const page = (...seqs: number[]) => (
    <div data-testid="viewer">
      <Transcript state={said(...seqs)} isFresh={() => false} reveal={turnEntryId(5)} />
    </div>
  );
  const scroller = () => document.querySelector('[data-slot="message-scroller"]')!;
  const viewport = () => screen.getByRole('region', { name: '對話訊息' });

  test('第一次出現時標示一次，之後不再動', () => {
    const { rerender } = render(page(9));
    expect(marked('viewer')).toEqual([]);
    fireEvent.pointerDown(screen.getByText('第 9 句'));
    rerender(page(5, 9));
    expect(marked('viewer')).toEqual(['第 5 句']);
    document.querySelector('[data-located]')!.removeAttribute('data-located');
    rerender(page(0, 9));
    rerender(page(0, 5, 9));
    expect(marked('viewer')).toEqual([]);
  });

  test.each<[string, () => void]>([
    ['滾輪', () => fireEvent.wheel(screen.getByText('第 9 句'), { deltaY: -10 })],
    ['手指', () => fireEvent.touchMove(screen.getByText('第 9 句'))],
    ['鍵盤', () => fireEvent.keyDown(viewport(), { key: 'PageUp' })],
    ['捲軸', () => fireEvent.pointerDown(viewport())],
    ['拖曳把手', () => fireEvent.pointerDown(scroller())],
  ])('那之前人自己捲過（%s）：照畫，不捲也不標示', (_, scroll) => {
    const { rerender } = render(page(9));
    scroll();
    rerender(page(5, 9));
    expect(screen.getByText('第 5 句')).toBeTruthy();
    expect(marked('viewer')).toEqual([]);
  });

  test('按不會捲動的鍵不算', () => {
    const { rerender } = render(page(9));
    fireEvent.keyDown(viewport(), { key: 'Tab' });
    rerender(page(5, 9));
    expect(marked('viewer')).toEqual(['第 5 句']);
  });
});
