/**
 * 會話總覽（#3944）：六項各取自哪一份投影，拿不到的那幾項缺席、不補 0。
 */

import {
  STATS_LEDGER_PROJECTION,
  STATS_LEDGER_VERSION,
  TOKEN_METER_PROJECTION,
  TOKEN_METER_VERSION,
  emptyConversation,
  reduceAll,
} from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { Script } from '@/test/conversation-frames';
import { meterTurn, meterView, withMeter } from '@/test/token-meter-fixtures';
import { projectionFrame } from '@/test/trajectory-fixtures';

import { sameOverview, sessionOverviewOf } from './overview';

const stats = { turns: 3, steps: 11, llmMs: 48_200, toolMs: 7_300 };

function withStats(state: ConversationState, script: Script, value: unknown = stats) {
  return reduceAll(state, [
    projectionFrame(script, STATS_LEDGER_PROJECTION, STATS_LEDGER_VERSION, value),
  ]);
}

describe('sessionOverviewOf', () => {
  it('六項對得上兩份來源：前四項是 session-stats，後兩項是 token-meter 的會話總計', () => {
    const script = new Script();
    const meter = meterView({
      turns: [
        meterTurn(0, { toolCalls: 4, waitMs: 900 }),
        meterTurn(1, { toolCalls: 2, waitMs: 0 }),
      ],
    });
    const state = withMeter(withStats(emptyConversation(), script), script, meter);
    expect(sessionOverviewOf(state.projections)).toEqual({
      turns: 3,
      calls: 11,
      modelMs: 48_200,
      toolMs: 7_300,
      toolCalls: meter.session.toolCalls,
      waitMs: meter.session.waitMs,
    });
    expect(meter.session.toolCalls).toBe(6);
    expect(meter.session.waitMs).toBe(900);
  });

  it('沒有核准：核准等待是 0，照畫', () => {
    const script = new Script();
    const state = withMeter(
      withStats(emptyConversation(), script),
      script,
      meterView({ turns: [meterTurn(0, { waitMs: 0 })] }),
    );
    expect(sessionOverviewOf(state.projections)).toHaveProperty('waitMs', 0);
  });

  it('拿不到 token-meter：工具呼叫與核准等待缺席，不補 0', () => {
    const script = new Script();
    const cases: ConversationState[] = [
      withStats(emptyConversation(), script),
      withMeter(
        withStats(emptyConversation(), script),
        script,
        meterView(),
        TOKEN_METER_VERSION + 1,
      ),
      reduceAll(withStats(emptyConversation(), script), [
        projectionFrame(script, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, null, {
          failed: true,
        }),
      ]),
      withMeter(withStats(emptyConversation(), script), script, {
        ...meterView(),
        session: { ...meterView().session, toolCalls: -1 },
      }),
      withMeter(withStats(emptyConversation(), script), script, { ...meterView(), session: null }),
      withMeter(withStats(emptyConversation(), script), script, {
        ...meterView(),
        session: undefined,
      }),
      withMeter(withStats(emptyConversation(), script), script, null),
      withMeter(withStats(emptyConversation(), script), script, {
        ...meterView(),
        session: { ...meterView().session, toolCalls: 1.5 },
      }),
      withMeter(withStats(emptyConversation(), script), script, {
        ...meterView(),
        session: { ...meterView().session, waitMs: -1 },
      }),
    ];
    for (const state of cases) {
      const overview = sessionOverviewOf(state.projections)!;
      expect(overview).toEqual({ turns: 3, calls: 11, modelMs: 48_200, toolMs: 7_300 });
      expect(overview).not.toHaveProperty('toolCalls');
      expect(overview).not.toHaveProperty('waitMs');
    }
  });

  it('拿不到 session-stats：前四項缺席，後兩項照畫', () => {
    const script = new Script();
    const state = withMeter(
      emptyConversation(),
      script,
      meterView({ turns: [meterTurn(0, { toolCalls: 2, waitMs: 300 })] }),
    );
    expect(sessionOverviewOf(state.projections)).toEqual({ toolCalls: 2, waitMs: 300 });
  });

  it('兩份都拿不到：沒有總覽', () => {
    expect(sessionOverviewOf(emptyConversation().projections)).toBeUndefined();
  });
});

describe('sameOverview', () => {
  it('逐欄比；缺席與 0 不同', () => {
    expect(sameOverview({ turns: 1, waitMs: 0 }, { turns: 1, waitMs: 0 })).toBe(true);
    expect(sameOverview({ turns: 1, waitMs: 0 }, { turns: 1 })).toBe(false);
    expect(sameOverview(undefined, undefined)).toBe(true);
    expect(sameOverview(undefined, {})).toBe(false);
    expect(sameOverview({}, undefined)).toBe(false);
  });

  it.each(['turns', 'calls', 'modelMs', 'toolMs', 'toolCalls', 'waitMs'] as const)(
    '%s 不同就不同',
    (field) => {
      const all = { turns: 1, calls: 2, modelMs: 3, toolMs: 4, toolCalls: 5, waitMs: 6 };
      expect(sameOverview(all, { ...all, [field]: all[field] + 1 })).toBe(false);
    },
  );
});
