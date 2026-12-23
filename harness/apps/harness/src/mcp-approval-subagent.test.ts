/**
 * MCP 那一列的核准宣告碰上子代理：
 *
 * - **G 背景子代理**：背後沒有人，閘門換成管道固定 `policy-never` 的那一顆，宣告要問的工具一律回絕，碼 `APPROVAL_POLICY_NEVER`。
 * - **H 前景子代理**：問 root 的人；核准前 server 收不到。
 *
 * 量的同樣是 **server 那一側有沒有收到 `tools/call`**（`FIXTURE_CALL_LOG`，見 [`mcp-approval-wire.test.ts`](./mcp-approval-wire.test.ts)）。
 * 0 行的反面在 H：核准之後同一支收到一次，證明這個檔的夾具寫得到記號。
 *
 * 產品路徑：真的 `createNexusAgent`、真的 MCP 插件與 stdio server、腳本模型。G 走 `createWireHandler`（背景子代理要它給的背景埠），
 * 形狀照 `mcp-elicitation-background.test.ts`；H 走 `ThreadPump`，形狀照 `subagent-approval.test.ts`。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { APPROVAL_POLICY_NEVER, createHostServicesPlugin } from '@nexus/core';
import type { PluginEntry, SessionEvent, SessionRegistry } from '@nexus/core';
import { publicToolName } from '@nexus/plugin-mcp';
import {
  emptyConversation,
  isApprovalPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { Event } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { mcpRows, stdioConnection } from './mcp-rows.fixture.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import {
  emptyCommandPoint,
  TEST_OWNER_AUTH,
  until,
  wireHandlerOver,
  wireClientOver,
} from './fixtures.js';
import { composeAttachSessions } from './session-attach.js';
import { createWireHandler } from './wire-handler.js';
import { ScriptedChatModel } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SERVER = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const RECORD = publicToolName('crm', 'record_order');
const REASON = 'MCP server crm 的工具 record_order 要先讓人看過（設定 approval）';

function temp(prefix: string): string {
  return temps.tempDir(prefix);
}

const poll = (predicate: () => boolean) => until(predicate, 20_000);

/** 一列沒寫 `approval` 的 MCP（整台都問），server 收到的呼叫記進回傳的檔。 */
async function crmRow(): Promise<{ readonly row: PluginEntry; calls(): string[] }> {
  const callLog = join(temp('nexus-mcp-calls-'), 'calls.log');
  return {
    row: (
      await mcpRows({
        serverName: 'crm',
        connection: stdioConnection(SERVER, { FIXTURE_CALL_LOG: callLog }),
      })
    )[0]!,
    calls: () =>
      existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : [],
  };
}

/** 一個叫 MCP 寫入工具的子代理，模型自己帶，所以跟 root 的腳本不搶輪。 */
function workerHost(): PluginEntry {
  return {
    plugin: {
      name: 'worker-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          systemPrompt: '你是 worker。',
          model: new ScriptedChatModel({
            turns: [
              {
                content: '',
                toolCalls: [{ name: RECORD, id: 'sub-call', args: { item: '螺絲' } }],
              },
              { content: '子代理收工。' },
            ],
          }) as never,
        });
      },
    },
  };
}

describe('子代理叫宣告要問的 MCP 工具', () => {
  it('G：背景子代理一律回絕，碼 APPROVAL_POLICY_NEVER；server 一次都沒收到', async () => {
    const crm = await crmRow();
    const built = await createNexusAgent({
      model: new ScriptedChatModel({
        turns: [
          {
            content: '委派。',
            toolCalls: [
              {
                name: 'subagent',
                id: 'root-call',
                args: { description: '登記', subagent_type: 'worker', run_in_background: true },
              },
            ],
          },
          { content: '根收尾' },
          { content: '收到' },
          { content: '也收到' },
        ],
      }),
      checkpointer: new MemorySaver(),
      plugins: [
        createHostServicesPlugin({ channel: { kind: 'human' } }, 'bg-approval-channel'),
        workerHost(),
        crm.row,
      ],
      backend: new ContainedFilesystemBackend({
        rootDir: temp('nexus-mcp-bg-'),
        mode: 'workspace-write',
      }),
      backgroundSubagents: {},
    });
    let sessions: SessionRegistry | undefined;
    const handler = wireHandlerOver(built, {
      onSessions: (registry) => (sessions = registry),
      stepInbox: built.stepInbox,
    });
    const client = wireClientOver(handler, 'http://mcp-bg-approval.test');
    const events = await client.openEvents('bg-approval');
    const draining = (async () => {
      for (;;) {
        const next = await events.next();
        if (next.done === true) return;
      }
    })();
    const logOf = (kind: 'root' | 'subagent'): readonly SessionEvent[] =>
      sessions?.list().find((entry) => entry.address.kind === kind)?.log.events ?? [];
    try {
      await client.runStart('bg-approval', '幫我登記');
      await poll(() => logOf('subagent').some((event) => event.type === 'tool/result'));

      const result = logOf('subagent').find((event) => event.type === 'tool/result');
      expect(result?.data).toMatchObject({ error: { code: APPROVAL_POLICY_NEVER } });
      expect(logOf('subagent').some((event) => event.type === 'interrupt/raised')).toBe(false);
      expect(logOf('root').some((event) => event.type === 'interrupt/raised')).toBe(false);
      // 子代理照常做完、主對話被叫醒：沒有卡在一顆沒人會答的中斷上。
      await poll(() =>
        logOf('root').some(
          (event) => event.type === 'turn/start' && event.data.kind === 'subagent-settled',
        ),
      );
      expect(crm.calls()).toEqual([]);
    } finally {
      await handler.close();
      await draining.catch(() => undefined);
    }
  }, 60_000);

  it('H：前景子代理問 root 的人；核准前 server 沒收到，按允許之後收到一次', async () => {
    const crm = await crmRow();
    const built = await createNexusAgent({
      model: new ScriptedChatModel({
        turns: [
          {
            content: '委派。',
            toolCalls: [{ name: 'task', args: { description: '登記', subagent_type: 'worker' } }],
          },
          { content: '根收工。' },
        ],
      }),
      checkpointer: new MemorySaver(),
      plugins: [workerHost(), crm.row],
    });
    const pump = new ThreadPump(built.agent, 'fg-approval');
    const detach = built.attachSession(pump.sessions);
    const frames: Event[] = [];
    const line = new AbortController();
    const stream = pump.subscribe(['messages', 'tools', 'lifecycle', 'input'], line.signal);
    const draining = (async () => {
      for await (const frame of stream) frames.push(frame);
    })();
    try {
      await pump.submit({ kind: 'message', text: '委派' });
      await poll(() => pump.awaitingInput);
      await pump.whenIdle();

      const requests = frames.filter((frame) => frame.method === 'input.requested');
      expect(requests).toHaveLength(1);
      // 問的是 root 的人，卡上標著是哪個子代理（namespace 第一段是那次委派呼叫）。
      expect(requests[0]?.params.namespace[0]).toMatch(/^tools:/);
      const asked = pump.sessions.root.events.filter((event) => event.type === 'approval/asked');
      expect(asked.map((event) => event.data)).toMatchObject([
        {
          id: pump.pendings[0]!.interruptId,
          toolName: RECORD,
          callId: 'sub-call',
          reason: REASON,
        },
      ]);
      expect(crm.calls()).toEqual([]);

      await pump.submit({
        kind: 'resume',
        interruptId: pump.pendings[0]!.interruptId,
        response: { decisions: [{ type: 'approve' }] },
      });
      await pump.whenIdle();
      expect(crm.calls()).toEqual(['record_order']);
    } finally {
      line.abort();
      await draining;
      detach();
      await built.dispose();
    }
  }, 60_000);
});

describe('接回前先把日誌寫出去', () => {
  it.each(['寫完才接回', '寫不出去照樣接回'] as const)(
    '%s',
    async (scenario) => {
      const crm = await crmRow();
      const built = await createNexusAgent({
        model: new ScriptedChatModel({
          turns: [
            { content: '登記。', toolCalls: [{ name: RECORD, args: { item: '螺絲' } }] },
            { content: '收工。' },
          ],
        }),
        checkpointer: new MemorySaver(),
        plugins: [crm.row],
      });
      const warnings: string[] = [];
      const pump = new ThreadPump(
        built.agent,
        'flush-before-resume',
        undefined,
        undefined,
        undefined,
        undefined,
        (message) => warnings.push(message),
      );
      const detach = built.attachSession(pump.sessions);
      let flushed = 0;
      let release = (): void => undefined;
      pump.setFlushBeforeResume(() => {
        flushed += 1;
        return new Promise<void>((resolve, reject) => {
          release = scenario === '寫完才接回' ? resolve : () => reject(new Error('磁碟滿了'));
        });
      });
      await pump.submit({ kind: 'message', text: '登記' });
      await poll(() => pump.awaitingInput);
      await pump.whenIdle();
      expect(flushed).toBe(0);

      const resumed = pump.submit({
        kind: 'resume',
        interruptId: pump.pendings[0]!.interruptId,
        response: { decisions: [{ type: 'approve' }] },
      });
      await poll(() => flushed === 1);
      // 落盤沒回來：工具還沒被呼叫。
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(crm.calls()).toEqual([]);
      release();
      await resumed;
      await pump.whenIdle();
      expect(crm.calls()).toEqual(['record_order']);
      expect(warnings.filter((message) => message.includes('磁碟滿了'))).toHaveLength(
        scenario === '寫不出去照樣接回' ? 1 : 0,
      );
      detach();
    },
    60_000,
  );
});

describe('接回前等落盤的那段時間按停止', () => {
  it('放開之後工具不執行，那一輪以中止收尾', async () => {
    const crm = await crmRow();
    const built = await createNexusAgent({
      model: new ScriptedChatModel({
        turns: [
          { content: '登記。', toolCalls: [{ name: RECORD, args: { item: '螺絲' } }] },
          { content: '收工。' },
        ],
      }),
      checkpointer: new MemorySaver(),
      plugins: [crm.row],
    });
    const pump = new ThreadPump(built.agent, 'stop-during-flush');
    const detach = built.attachSession(pump.sessions);
    let release: (() => void) | undefined;
    pump.setFlushBeforeResume(() => new Promise<void>((resolve) => (release = resolve)));
    await pump.submit({ kind: 'message', text: '登記' });
    await poll(() => pump.awaitingInput);
    await pump.whenIdle();
    const resumed = pump.submit({
      kind: 'resume',
      interruptId: pump.pendings[0]!.interruptId,
      response: { decisions: [{ type: 'approve' }] },
    });
    await poll(() => release !== undefined);
    expect(pump.cancel()).toBe('run');
    release!();
    await resumed.catch(() => undefined);
    await pump.whenIdle();
    expect(crm.calls()).toEqual([]);
    const end = pump.sessions.root.events.filter((event) => event.type === 'turn/end').at(-1);
    expect(end?.data).toMatchObject({ reason: { kind: 'aborted' } });
    detach();
  }, 60_000);
});

describe('serve 的接線：掛了落盤的 thread，接回前先 flush', () => {
  it('flush 沒回來之前，核准過的工具不會被呼叫', async () => {
    const crm = await crmRow();
    const built = await createNexusAgent({
      model: new ScriptedChatModel({
        turns: [
          { content: '登記。', toolCalls: [{ name: RECORD, args: { item: '螺絲' } }] },
          { content: '收工。' },
        ],
      }),
      checkpointer: new MemorySaver(),
      plugins: [crm.row],
    });
    let held = false;
    let release = (): void => undefined;
    let flushing = false;
    const handler = createWireHandler({
      auth: TEST_OWNER_AUTH,
      createAgent: async () => ({
        agent: built.agent,
        commands: emptyCommandPoint(),
        attachSessions: composeAttachSessions(built),
        attachPersistence: () => ({
          flush: () => {
            if (!held) return Promise.resolve();
            flushing = true;
            return new Promise<void>((resolve) => (release = resolve));
          },
          dispose: () => Promise.resolve(),
        }),
        dispose: built.dispose,
      }),
    });
    const client = wireClientOver(handler, 'http://mcp-flush-wire.test');
    const events = await client.openEvents('flush-wire');
    let state = emptyConversation();
    try {
      await client.runStart('flush-wire', '登記');
      while (!state.pendings.some(isApprovalPending)) {
        state = reduceConversation(state, (await events.next()).value!);
      }
      const approval = state.pendings.find(isApprovalPending)!;
      held = true;
      await client.inputRespond('flush-wire', {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, 'approve'),
      });
      await poll(() => flushing);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(crm.calls()).toEqual([]);
      held = false;
      release();
      await poll(() => crm.calls().length === 1);
    } finally {
      await events.return?.(undefined);
      await handler.close();
    }
  }, 60_000);
});
