/** 跟伺服器一樣只推最新一輪細節（`TRAJECTORY_DETAIL_TURNS`）、其餘是摘要時，觀測分頁一輪只出現一次（#4637）。 */

import type { ConversationState, Event, TrajectoryTurnOutcome } from '@nexus/wire';
import { emptyConversation, reduceAll } from '@nexus/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RightSidebarToggle } from '@/app/right-sidebar/right-sidebar';
import { createTrajectoryPuller } from '@/features/trace/trajectory-pull';
import { createConversationStore } from '@/shared/connection/conversation-store';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import { LAYOUT_KEY_PREFIX } from '@/shared/right-sidebar/layout';
import { Script } from '@/test/conversation-frames';
import { registerTraceHooks, TRACE_LAYOUT, WithRightSidebar } from '@/test/right-sidebar';
import { call, decision, digest, turn, view, withTrajectory } from '@/test/trajectory-fixtures';
import { warmTracePanel } from '@/test/warm-deferred';

warmTracePanel();
registerTraceHooks();
beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
});

const reply = (n: number) => ({
  seq: n * 100 + 5,
  time: 1_700_000_000_000 + n * 1000,
  messageId: `run-m${n}`,
  textChars: 5,
  reasoningChars: 0,
  toolCalls: 0,
});
const detail = (n: number) => turn(n, { calls: [call(n * 10, { reply: reply(n) })] });

/** 重新整理後的對話：人話的 id 是 `history-<turn/start 的 seq>`。 */
function talk(script: Script, rounds: number): Event[] {
  const frames: Event[] = [];
  for (let n = 1; n <= rounds; n += 1) {
    frames.push(
      script.running(),
      ...script.human(`history-${n * 100}`, `第 ${n} 句`),
      ...script.ai(`m${n}`, { text: `第 ${n} 則回覆` }),
      script.completed(),
    );
  }
  return frames;
}

/** 推送只帶最後一輪的細節，前面都是摘要。 */
function windowed(rounds: number, first: Parameters<typeof digest>[1] = {}): ConversationState {
  const script = new Script();
  const state = reduceAll(emptyConversation(), talk(script, rounds));
  const digests = Array.from({ length: rounds - 1 }, (_, i) => digest(i + 1, i === 0 ? first : {}));
  return withTrajectory(state, script, view([detail(rounds)], { digests }));
}

/** 預設不回應的端點：看的是細節拉回來之前的畫面。 */
function silentClient(answer?: (seq: number) => TrajectoryTurnOutcome | undefined) {
  return {
    trajectoryTurn: vi.fn((_thread: string, query: { seq?: number }) => {
      const outcome = answer?.(query.seq ?? -1);
      return outcome === undefined
        ? new Promise<TrajectoryTurnOutcome>(() => {})
        : Promise.resolve(outcome);
    }),
  };
}

function Probe({ seq }: { seq: number }) {
  const api = useRightSidebar();
  return (
    <button type="button" onClick={() => api?.revealTurn(seq)}>
      看這一輪
    </button>
  );
}

function mount(state: ConversationState, client: ReturnType<typeof silentClient>, probe?: number) {
  localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(TRACE_LAYOUT));
  const store = createConversationStore(state);
  const puller = createTrajectoryPuller(client, 't');
  render(
    <WithRightSidebar sources={{ conversation: store, trajectoryPull: puller }}>
      <RightSidebarToggle />
      {probe !== undefined && <Probe seq={probe} />}
    </WithRightSidebar>,
  );
  return store;
}

const groups = () => screen.getAllByTestId('trace-turn');
const seqs = () => groups().map((group) => group.getAttribute('data-seq'));
const flush = () => act(async () => {});

describe('只推最新一輪細節時', () => {
  it('收著的失敗輪看得出輪號與失敗幾個，而且每一輪只列一次', async () => {
    mount(windowed(3, { toolErrors: 1 }), silentClient());
    await flush();
    expect(seqs()).toEqual(['300', '200', '100']);
    const first = within(groups()[2]!).getByTestId('trace-turn-head');
    expect(first.textContent).toContain('第 1 輪');
    expect(first.textContent).toContain('失敗 1');
    expect(screen.queryByTestId('trace-digests')).toBeNull();
    fireEvent.click(within(first).getByRole('button'));
    expect(groups()[2]!.textContent).toContain('第 1 則回覆');
    expect(within(groups()[2]!).getByTestId('trace-summary-only')).toBeTruthy();
  });

  it('跳到舊的輪、中間隔著沒拉的輪：最上面仍是最新一輪，沒有重複的組', async () => {
    const client = silentClient((seq) =>
      seq === 200 ? { kind: 'ok', result: { turns: [detail(2)], seq: 900 } } : undefined,
    );
    mount(windowed(8), client, 200);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await flush();
    expect(seqs()).toEqual(['800', '700', '600', '500', '400', '300', '200', '100']);
    expect(groups()[0]!.textContent).toContain('第 8 輪');
    expect(groups()[0]!.textContent).toContain('第 8 則回覆');
    // 只有摘要、但已經在「更早」的那一輪：「看這一輪」照樣拉細節。
    expect(client.trajectoryTurn).toHaveBeenCalledWith('t', { seq: 200 }, expect.anything());
    expect(within(groups()[6]!).queryByTestId('trace-summary-only')).toBeNull();
  });

  it('核准後續接、前一段滑出推送窗口、細節還沒拉回來：仍是同一輪，「等核准」還在', async () => {
    const script = new Script();
    const asked = turn(1, {
      calls: [call(10, { reply: reply(1) })],
      decisions: [decision('interrupt', 12, { id: 'i1', approval: { tool: 'write_file' } })],
    });
    const paused = withTrajectory(
      reduceAll(emptyConversation(), [
        script.running(),
        ...script.human('history-100', '第 1 句'),
        ...script.ai('m1', { text: '第 1 則回覆' }),
        script.approval('i1', 'write_file'),
      ]),
      script,
      view([asked]),
    );
    const store = mount(paused, silentClient());
    await flush();
    const approval = () =>
      document.querySelector('[data-testid="trace-timeline-span"][data-kind="approval"]');
    expect(approval()).not.toBeNull();
    const resumed = withTrajectory(
      reduceAll(paused, [script.running()]),
      script,
      view([turn(2, { kind: 'resume', logical: false, calls: [], end: undefined })], {
        digests: [digest(1)],
      }),
    );
    act(() => store.set(resumed));
    await flush();
    expect(seqs()).toEqual(['100']);
    expect(screen.getByTestId('trace-turn-title').textContent).toBe('第 1 句');
    expect(approval()).not.toBeNull();
  });

  it('沒帶位置的人話不算進前面只有摘要的輪：它屬於它後面那一則回覆的輪', async () => {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      ...talk(script, 1),
      script.running(),
      ...script.human('inbox:r2', '第 2 句'),
      ...script.ai('m2', { text: '第 2 則回覆' }),
      script.completed(),
    ]);
    mount(
      withTrajectory(state, script, view([detail(2)], { digests: [digest(1)] })),
      silentClient(),
    );
    await flush();
    expect(groups()[0]!.textContent).toContain('第 2 句');
    fireEvent.click(within(groups()[1]!).getByRole('button', { name: /第 1 輪/ }));
    expect(groups()[1]!.textContent).not.toContain('第 2 句');
  });

  it('「看這一輪」落在收著的摘要輪、細節拉失敗：畫面上講原因', async () => {
    const client = silentClient((seq) =>
      seq === 100 ? { kind: 'rejected', code: 'boom', message: '拉不到' } : undefined,
    );
    mount(windowed(8), client, 100);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '看這一輪' }));
    await flush();
    expect(screen.getByTestId('trace-reveal-notice').textContent).toContain('拉不到');
  });
});
