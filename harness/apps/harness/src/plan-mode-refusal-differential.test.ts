/**
 * **差分測試**：
 * plan-mode 的 `exit_plan_mode` 模式外拒絕，在不同組裝形狀下模型看到的字。
 *
 * 模式外拒絕只由工具本體回，核准 listener 先於本體。標 `CHANGED` 的兩格：掛了問人的閘門時模型先看到核准的措辭；
 * 沒接日誌時本體先回「還沒接上」。期望值是寫死的字面值，不從實作裡算。
 *
 * 每個案例都比兩樣東西：模型下一輪收到的 `ToolMessage`（文字與狀態），以及日誌上那顆 `tool/result` 的判定（不含本文）。
 * 案例選的是 `active()` 與本體的每一個分岔——本體問的是 `sessions.forCall` 的四種結果：
 *
 * - `ok`：接了一份日誌，模式開或關。
 * - `not-attached`：組裝點沒接 `attachSession`。
 * - `ambiguous`：接了兩份，挑不出來。
 * - 還有「掛一顆什麼都要問的核准閘門」：核准 listener 先於本體，模型先看到核准的措辭（CHANGED）。
 *
 * 子代理那一格（root 開著計劃模式、子代理叫 `exit_plan_mode`）已由 `delegated-subagent.test.ts` 逐字釘住
 * （`${TOOL_ERROR_PREFIX}${NOT_IN_PLAN_MODE_MESSAGE}`），這裡不重做一遍真的委派。
 */

import type { BaseMessage } from '@langchain/core/messages';
import { createHostServicesPlugin, SessionRegistry } from '@nexus/core';
import type { PluginEntry, SessionEvent } from '@nexus/core';
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  NOT_IN_PLAN_MODE_MESSAGE,
  PLAN_NO_REVIEWER_MESSAGE,
  PLAN_NOT_ATTACHED_TOOL_MESSAGE,
} from '@nexus/plugin-plan-mode';
import { describe, expect, it } from 'vitest';
import { createNexusAgent, HEADLESS_APPROVALS } from './agent-factory.js';
import { testPlanModePlugin } from './fixtures.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';

/** 腳本：叫一次 `exit_plan_mode` 再收工。 */
const SCRIPT = [
  {
    content: '我先規劃。',
    toolCalls: [{ name: EXIT_PLAN_MODE_TOOL_NAME, args: { plan: '# 計劃\n\n先看再改。' } }],
  },
  { content: '開始動手。' },
];

/** 一顆什麼工具都要人看過的核准閘門（`approval.patch.yml` 那一類組裝）。 */
const askEverything: PluginEntry = {
  plugin: {
    name: 'probe-ask-everything',
    apply(registry) {
      registry.approvals.gate(() => ({ kind: 'ask', reason: '探針：每個工具都要人看過' }));
    },
  },
};

interface Scenario {
  readonly startActive: boolean;
  /** 接幾份會話註冊表：0 ＝ `not-attached`，1 ＝ `ok`，2 ＝ `ambiguous`。 */
  readonly attached: 0 | 1 | 2;
  /** 有人可以回答計劃審核嗎（`policy-never` ＝ 沒有人）。模式開著的案例靠它走完本體而不卡在 `interrupt()`。 */
  readonly gate?: boolean;
}

interface Fingerprint {
  readonly toolMessages: readonly { readonly text: string; readonly status: string | undefined }[];
  readonly verdicts: readonly unknown[];
}

/** 日誌上 `exit_plan_mode` 那幾顆 `tool/result` 的判定，不含訊息本文。 */
function exitVerdicts(events: readonly SessionEvent[]): unknown[] {
  const exitCalls = new Set(
    events.flatMap((event) =>
      event.type === 'tool/call' && event.data.name === EXIT_PLAN_MODE_TOOL_NAME
        ? [event.data.callId]
        : [],
    ),
  );
  return events.flatMap((event) => {
    if (event.type !== 'tool/result' || !exitCalls.has(event.data.callId)) return [];
    const { message: _message, callId: _callId, ...verdict } = event.data;
    return [verdict];
  });
}

async function run(scenario: Scenario): Promise<Fingerprint> {
  const model = new ScriptedChatModel({ turns: SCRIPT });
  const { agent, attachSession, dispose } = await createNexusAgent({
    historySource: 'state',
    model,
    plugins: [
      createHostServicesPlugin({ channel: { kind: 'policy-never' } }),
      ...(scenario.gate === true ? [askEverything] : []),
      testPlanModePlugin({ startActive: scenario.startActive }),
    ],
    approvals: HEADLESS_APPROVALS,
  });
  const sessions = new SessionRegistry('plan');
  const second = new SessionRegistry('plan-2');
  const detaches: (() => void)[] = [];
  if (scenario.attached >= 1) detaches.push(attachSession(sessions));
  if (scenario.attached >= 2) detaches.push(attachSession(second));

  try {
    const result = await agent.invoke(toAgentInvocation('幫我改一下。'), {
      configurable: { thread_id: 'differential' },
    });
    const toolMessages = (result.messages as BaseMessage[])
      .filter((message) => message.getType() === 'tool')
      .map((message) => ({
        text: message.text,
        status: (message as { status?: string }).status,
      }));
    return { toolMessages, verdicts: exitVerdicts(sessions.root.events) };
  } finally {
    for (const detach of detaches.reverse()) detach();
    await dispose();
  }
}

const REFUSED = {
  text: `Error: ${NOT_IN_PLAN_MODE_MESSAGE}`,
  status: 'error',
};

describe('plan-mode 模式外拒絕：本體回的字，兩格有意改變（#1276）', () => {
  it('接了一份日誌、模式關著 → 拒絕，日誌記錯誤、不帶碼', async () => {
    const seen = await run({ startActive: false, attached: 1 });
    expect(seen.toolMessages).toEqual([REFUSED]);
    expect(seen.verdicts).toEqual([{ isError: true }]);
  });

  it('接了一份日誌、模式開著 → 放行，走到工具本體（沒有人可以回答）', async () => {
    const seen = await run({ startActive: true, attached: 1 });
    expect(seen.toolMessages).toEqual([
      { text: `Error: ${PLAN_NO_REVIEWER_MESSAGE}`, status: 'error' },
    ]);
    expect(seen.verdicts).toEqual([{ isError: true }]);
  });

  /**
   * CHANGED：核准 listener 先於本體，
   * headless 底下拿到核准的措辭，判定帶 `APPROVAL_POLICY_NEVER`。
   */
  it('掛一顆什麼都要問的閘門、模式關著 → 先看到核准的措辭（CHANGED）', async () => {
    const seen = await run({ startActive: false, attached: 1, gate: true });
    expect(seen.toolMessages).toEqual([
      {
        text: 'Error: 探針：每個工具都要人看過，但這個 session 關掉了人工核准，所以沒有執行。這不是有人拒絕了它——是沒有人被問到。',
        status: 'error',
      },
    ]);
    expect(seen.verdicts).toEqual([
      { isError: true, error: expect.objectContaining({ code: 'APPROVAL_POLICY_NEVER' }) },
    ]);
  });

  /** CHANGED：只有本體擋，它先問「接了日誌沒有」。 */
  it('沒接日誌（not-attached）、startActive 關著 → 本體說「還沒接上」（CHANGED）', async () => {
    const seen = await run({ startActive: false, attached: 0 });
    expect(seen.toolMessages).toEqual([
      { text: `Error: ${PLAN_NOT_ATTACHED_TOOL_MESSAGE}`, status: 'error' },
    ]);
  });

  it('沒接日誌（not-attached）：退回 startActive——開 → 放行，本體回「還沒接上」', async () => {
    const seen = await run({ startActive: true, attached: 0 });
    expect(seen.toolMessages).toEqual([
      { text: `Error: ${PLAN_NOT_ATTACHED_TOOL_MESSAGE}`, status: 'error' },
    ]);
  });

  it('接了兩份（ambiguous）：不猜，退回 startActive——關 → 拒絕', async () => {
    const seen = await run({ startActive: false, attached: 2 });
    expect(seen.toolMessages).toEqual([REFUSED]);
  });

  it('接了兩份（ambiguous）：不猜，退回 startActive——開 → 放行，本體回 not-root（同一句「不在計劃模式」）', async () => {
    const seen = await run({ startActive: true, attached: 2 });
    expect(seen.toolMessages).toEqual([REFUSED]);
  });
});
