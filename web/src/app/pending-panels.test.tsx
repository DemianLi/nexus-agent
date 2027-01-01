import { emptyConversation, reduceAll } from '@nexus/wire';
import type { ConversationState, PendingInput } from '@nexus/wire';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';

import { renderPendingPanel } from '@/app/pending-panels';
import { PlanReviewPanel } from '@/features/plan';
import { QuestionPanel } from '@/features/question';
import { Script } from '@/test/conversation-frames';

/** `renderPendingPanel` 接給每一種面板的那幾格；面板自己的行為在各自的測試。 */

const common = { interruptId: 'i', namespace: [] as string[] };

const approval: PendingInput = {
  ...common,
  kind: 'approval',
  actions: [{ name: 'alpha' }],
  allowedDecisions: ['approve'],
};
const question: PendingInput = {
  ...common,
  kind: 'question',
  questions: [{ id: 'x', question: '？' }],
};
const plan: PendingInput = {
  ...common,
  kind: 'question',
  questions: [
    {
      id: 'plan-review',
      question: '同意嗎？',
      detail: '# 計劃',
      options: [{ label: '同意' }, { label: '再想' }],
      intent: { kind: 'plan-review', approve: '同意' },
    },
  ],
};
const unknown: PendingInput = {
  ...common,
  kind: 'unknown_outcome',
  question: 'q',
  current: { log: 'r', seq: 1, callId: 'c', tool: 't', arguments: '' },
  items: [{ log: 's', seq: 0, unreadable: true }],
};

function render(pending: PendingInput, connected: boolean, state = emptyConversation()) {
  const conversation = { connected, state } as unknown as Parameters<typeof renderPendingPanel>[0];
  return renderPendingPanel(conversation, pending) as ReactElement<Record<string, unknown>>;
}

describe('renderPendingPanel', () => {
  it.each([
    ['核准', approval],
    ['提問', question],
    ['計劃審核', plan],
    ['結果不明', unknown],
  ])('%s：斷線時 busy，連著時不是', (_name, pending) => {
    expect(render(pending, false).props['busy']).toBe(true);
    expect(render(pending, true).props['busy']).toBe(false);
  });

  it('計劃審核走審核面板，一般提問走提問面板', () => {
    expect(render(plan, true).type).toBe(PlanReviewPanel);
    expect(render(question, true).type).toBe(QuestionPanel);
  });

  it('前景子代理要核准：帶誰在問；root 自己問的沒有這一格', () => {
    const script = new Script();
    const running = script.running();
    const started = script.started('c1', 'task', { subagent_type: 'explore', description: '整理' });
    const state: ConversationState = reduceAll(emptyConversation(), [
      running,
      { ...started, params: { ...started.params, namespace: ['tools:u1'] } } as typeof started,
    ]);
    const asked = { ...approval, namespace: ['tools:u1'] };
    expect(render(asked, true, state).props['asker']).toEqual({
      label: '子代理「explore」',
      description: '整理',
    });
    expect('asker' in render(approval, true, state).props).toBe(false);
  });
});
