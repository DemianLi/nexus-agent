import type { PendingQuestion } from '@nexus/wire';
import { cleanup, render } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, describe, expect, it } from 'vitest';

import { PlanReviewPanel } from '@/features/plan/review';
import { planReviewOf } from '@/features/plan/review-view';
import { TurnHeader } from '@/features/trace/turn-head';
import { MarkdownText } from '@/shared/markdown/text';

/**
 * 頁面標題層級（`docs/development/web-ui.md` §8「標題層級」）：頁面標題是 h1，面板的標題 h2，面板底下的 markdown 再往下。
 * axe 的 heading-order 對掃描範圍裡的第一個標題一律判過，所以這裡一次畫出 h1、會下降的面板標題與兩處 markdown，
 * 讓 h1 → h3 這種跳級掃得到。
 */

const PENDING = {
  kind: 'question',
  interruptId: 'int-1',
  namespace: ['tools:a'],
  questions: [
    {
      id: 'plan-review',
      question: '同意這份計劃並離開計劃模式？',
      detail: '# 計劃\n\n## 步驟',
      options: [{ label: '同意' }, { label: '繼續規劃' }],
      intent: { kind: 'plan-review', approve: '同意', callId: 'call_1' },
    },
  ],
} as unknown as PendingQuestion;
const REVIEW = planReviewOf(PENDING.questions)!;

afterEach(cleanup);

function Page() {
  return (
    <main>
      <h1>會話標題</h1>
      {/* 面板緊接在 h1 之後：它們的標題若是 h3 就是 h1 → h3。 */}
      <PlanReviewPanel
        pending={PENDING}
        review={REVIEW}
        busy={false}
        onApprove={() => undefined}
        onRevise={() => undefined}
      />
      <TurnHeader
        head={{
          number: 3,
          kind: 'message',
          time: 0,
          durationMs: 10,
          callCount: 1,
          toolCount: 0,
          toolErrors: 0,
          subagentCount: 0,
          retryCount: 0,
          inputTokens: 1,
          outputTokens: 1,
        }}
      />
      <MarkdownText headingBase={2} text={'# 觀測裡的大標'} />
      <MarkdownText headingBase={1} text={'# 回覆的大標\n\n## 回覆的小標'} />
    </main>
  );
}

describe('頁面標題層級', () => {
  it('同一頁畫出 h1、面板標題與 markdown：只有一個 h1，層級不跳', () => {
    const { container } = render(<Page />);
    const levels = [...container.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((el) =>
      Number(el.tagName.slice(1)),
    );
    expect(levels.filter((level) => level === 1)).toHaveLength(1);
    const jumps = levels.filter((level, index) => index > 0 && level - levels[index - 1]! > 1);
    expect(jumps).toEqual([]);
  });

  it('axe 的 heading-order 不報', async () => {
    const { container } = render(<Page />);
    const result = await axe.run(container, {
      runOnly: { type: 'rule', values: ['heading-order', 'page-has-heading-one'] },
    });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  });
});
