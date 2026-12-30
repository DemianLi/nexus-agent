/** `Transcript` 的 `reveal`：停在指定的那一則，而且不搶走底下那個對話區的定位。真的捲到哪由 `e2e/conversation-search.e2e.ts` 量。 */

import { emptyConversation } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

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
