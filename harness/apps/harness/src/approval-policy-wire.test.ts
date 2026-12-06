/**
 * **核准政策這顆旋鈕的兩條組裝層行為**（`never` 回絕、執行中切換、起始值與切換寫日誌由 `@nexus/core` 的
 * `approval.test.ts`、`approval-policy.test.ts` 與 `native-loop/no-human-input.test.ts` 量，這裡不重複）。
 *
 * 真的 `createNexusAgent`＋`createWireHandler`＋JSONL 落盤；旋鈕由組裝點的 `ApprovalPolicyController` 提供。量：
 *
 * 1. **`ask` 對照**：要核准的工具停在核准點，核准之後才跑。
 * 2. **拆旗標**：`never` 只管核准，`ask_user_question` 照常發中斷；「入口沒有人在」（`approvals.enabled: false`）仍讓提問拒絕。
 *
 * 突變：提問讀政策來源 → 2 紅。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import {
  ApprovalPolicyController,
  approvalGatePlugin,
  attachSessionPersistence,
  createHostServicesPlugin,
} from '@nexus/core';
import type { ApprovalPolicyValue, PluginEntry, SessionEvent, SessionRegistry } from '@nexus/core';
import { ASK_USER_QUESTION_TOOL_NAME } from '@nexus/plugin-ask-user';
import { createAskUserPlugin } from './ask-user.fixture.js';
import { appendDecision, createWireClient, emptyConversation, uniformDecisions } from '@nexus/wire';
import type { ConversationState, Event, WireClient } from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import {
  approvalAt,
  emptyCommandPoint,
  humanChannelPlugin,
  loopbackRequest,
  TEST_BROWSER_AUTH,
  pullUntil,
  settled,
} from './fixtures.js';
import { createJsonlSessionStore } from './jsonl-session-store.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { composeAttachSessions } from './session-attach.js';
import { createWireHandler } from './wire-handler.js';
import type { WireHandler } from './wire-handler.js';

const GATED = 'alpha';
const BASE_URL = 'http://approval-policy.test';

let dir: string;
let ran: string[] = [];
const opened: WireHandler[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nexus-approval-policy-'));
  ran = [];
});
afterEach(async () => {
  for (const handler of opened.splice(0)) await handler.close();
  await rm(dir, { recursive: true, force: true });
});

/** 一個會記下自己有沒有被執行的工具，加一條「要人看過」的閘門規則。 */
const gatedToolPlugin: PluginEntry = {
  plugin: {
    name: 'gated-tool',
    apply(registry) {
      registry.tools.register(
        tool(
          () => {
            ran.push(GATED);
            return `${GATED} 跑過了`;
          },
          { name: GATED, description: `間諜 ${GATED}`, schema: z.object({}) },
        ),
      );
      registry.approvals.gate((exec, next) =>
        exec.name === GATED ? { kind: 'ask', reason: `${GATED} 要人看過` } : next(),
      );
    },
  },
};

interface Session {
  readonly client: WireClient;
  readonly events: AsyncGenerator<Event, void, undefined>;
  readonly frames: Event[];
  readonly sessions: () => SessionRegistry;
  readonly threadId: string;
  state: ConversationState;
}

async function open(
  threadId: string,
  turns: readonly ScriptedTurn[],
  options: {
    readonly policy?: ApprovalPolicyValue;
    readonly approvalsEnabled?: boolean;
    readonly plugins?: readonly PluginEntry[];
  } = {},
): Promise<Session> {
  const store = createJsonlSessionStore({ rootDir: join(dir, 'logs') });
  const controller = new ApprovalPolicyController(options.policy);
  const built = await createNexusAgent({
    model: new ScriptedChatModel({ turns }),
    checkpointer: new MemorySaver(),
    plugins: [
      // 組裝點的協作者排最前面；`approval-gate` 那一列在產品路徑是出貨清單上的一列。
      createHostServicesPlugin({ approvalPolicy: controller }),
      { plugin: approvalGatePlugin },
      gatedToolPlugin,
      ...(options.plugins ?? []),
    ],
    approvals: {
      ...(options.approvalsEnabled === undefined ? {} : { enabled: options.approvalsEnabled }),
      policy: controller.source,
    },
  });
  let registry: SessionRegistry | undefined;
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    createAgent: async () => ({
      agent: built.agent,
      commands: emptyCommandPoint(),
      projections: built.projections,
      dispose: () => built.dispose(),
      attachSessions: composeAttachSessions(built),
      attachPersistence: (sessions) => {
        registry = sessions;
        return attachSessionPersistence(sessions, store);
      },
    }),
  });
  opened.push(handler);
  const client = createWireClient({
    baseUrl: BASE_URL,
    fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
  });
  const events = await client.openEvents(threadId);
  const session: Session = {
    client,
    events,
    frames: [],
    sessions: () => {
      if (registry === undefined) throw new Error('日誌還沒接上');
      return registry;
    },
    threadId,
    state: emptyConversation(),
  };
  await client.runStart(threadId, '動手');
  return session;
}

const requested = (session: Session): boolean =>
  session.frames.some((frame) => frame.method === 'input.requested');

async function approve(session: Session): Promise<void> {
  const pending = approvalAt(session.state.pendings);
  await session.client.inputRespond(session.threadId, {
    namespace: [...pending.namespace],
    interrupt_id: pending.interruptId,
    response: uniformDecisions(pending, 'approve'),
  });
  session.state = appendDecision(session.state, pending.interruptId, 'approve');
}

/** root 日誌的事件，只留 `types` 這幾種，照 seq 排。 */
function rootEvents(session: Session, types: readonly string[]): SessionEvent[] {
  const root = session
    .sessions()
    .list()
    .find((each) => each.address.kind === 'root');
  if (root === undefined) throw new Error('沒有 root 日誌');
  return root.log.events.filter((event) => types.includes(event.type));
}

const CALL_ALPHA = (id: string): ScriptedTurn => ({
  content: `動 ${GATED}。`,
  toolCalls: [{ name: GATED, id, args: {} }],
});

describe('政策 ask：要核准的工具停在核准點', () => {
  it('對照：政策 ask → 同一個工具停在核准點，核准之後才跑', async () => {
    const session = await open('n2', [CALL_ALPHA('call-n2'), { content: '收工。' }], {
      policy: 'ask',
    });
    await pullUntil(session, requested);
    expect(ran).toEqual([]);
    await approve(session);
    await pullUntil(session, (s) => settled(2)(s.state));
    expect(ran).toEqual([GATED]);
  });
});

describe('拆旗標：never 只管核准，提問照常；入口沒有人在才讓提問拒絕', () => {
  const ASK: ScriptedTurn = {
    content: '我先問。',
    toolCalls: [
      {
        name: ASK_USER_QUESTION_TOOL_NAME,
        id: 'ask-1',
        args: { questions: [{ id: 'day', question: '哪一天？', options: [{ label: '週一' }] }] },
      },
    ],
  };

  it('政策 never、有人在：ask_user_question 照常發中斷', async () => {
    const session = await open('q1', [ASK, { content: '收工。' }], {
      policy: 'never',
      plugins: [humanChannelPlugin(), createAskUserPlugin()],
    });
    await pullUntil(session, requested);
    expect(rootEvents(session, ['interrupt/raised'])).toHaveLength(1);
    // 是問答的中斷，不是核准：沒有核准事件。
    expect(rootEvents(session, ['approval/asked', 'approval/decided'])).toEqual([]);
  });

  it('反例：入口沒有人在（approvals.enabled: false）、政策 ask：ask_user_question 拒絕，不發中斷', async () => {
    const session = await open('q2', [ASK, { content: '收工。' }], {
      policy: 'ask',
      approvalsEnabled: false,
      plugins: [createAskUserPlugin()],
    });
    await pullUntil(session, (s) => settled(2)(s.state));
    expect(requested(session)).toBe(false);
    expect(rootEvents(session, ['interrupt/raised'])).toEqual([]);
  });
});
