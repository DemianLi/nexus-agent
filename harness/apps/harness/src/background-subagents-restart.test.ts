/**
 * 對背景子代理說了話、它還沒領走，這時 serve 關掉再起：那句話不在了，也不會跑（[#4085](https://github.com/DemianLi/nexus-agent/issues/4085)）。
 *
 * **這裡斷言的是現況，不是保證。** 排著的輪次與插話只放在記憶體，領走的那一刻才寫進子代理的日誌。選了修法（存下來、
 * 或只告知）就跟著改這支。
 *
 * 全走產品組裝（夾具 `background-cold.fixture.ts`：假模型、真的 JSONL 會話日誌），`langgraph` 與 `native` 都跑。
 * 子代理用 `hold` 工具停在一輪中間，話就在這時送進去。每一種另有不重啟的對照：同一句話會送進模型。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ROOT,
  boot,
  conversation,
  openStore,
  setupWorld,
  teardownWorld,
  until,
} from './background-cold.fixture.js';
import type { Booted } from './background-cold.fixture.js';
import type { ScriptedTurn } from './scripted-model.js';

beforeEach(setupWorld);
afterEach(teardownWorld);

const SAID = '重啟前說的話';
const LATER = '之後說的話';

type Scenario = 'interject' | 'stopped' | 'send_message';

/** 起一個子代理停在 `hold` 裡的行程。 */
async function startHeld(agentLoop: 'langgraph' | 'native') {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  // 子代理的編號派出之後才知道，腳本先放空的，用的時候才填。
  const sendArgs = { agent_id: '', message: SAID };
  const rootTurns: ScriptedTurn[] = [
    {
      content: '委派。',
      toolCalls: [
        {
          name: 'subagent',
          id: 'call-a',
          args: {
            description: '請 worker-a 幹活',
            subagent_type: 'worker-a',
            run_in_background: true,
          },
        },
      ],
    },
    { content: '根收尾' },
    { content: '', toolCalls: [{ name: 'send_message', id: 'say-call', args: sendArgs }] },
    { content: '根再收尾' },
  ];
  const process = await boot({
    rootTurns,
    turnsFor: () => [
      { content: '', toolCalls: [{ name: 'hold', id: 'hold-call', args: {} }] },
      { content: 'a 第一次答覆' },
      { content: 'a 第二次答覆' },
      { content: 'a 第三次答覆' },
    ],
    hold,
    agentLoop,
  });
  await process.pump.submit({ kind: 'message', text: '委派' });
  await process.pump.whenIdle();
  await until(() => process.statuses.at(-1)?.[0]?.status === 'running');
  const runId = process.statuses.at(-1)![0]!.runId;
  sendArgs.agent_id = runId;
  const childLog = () => process.pump.sessions.get({ kind: 'subagent', runId })!.events;
  await until(() => childLog().some((event) => event.type === 'tool/call'));
  return { process, runId, release, childLog };
}

/** 照情形把 `SAID` 送進去，回來時它已受理、還沒被領走。 */
async function say(scenario: Scenario, held: Awaited<ReturnType<typeof startHeld>>) {
  const { process, runId, release, childLog } = held;
  const background = process.detach.background!;
  if (scenario === 'send_message') {
    await process.pump.submit({ kind: 'message', text: '傳話' });
    await process.pump.whenIdle();
    expect(JSON.stringify(process.pump.sessions.root.events)).toContain(
      `message delivered to agent ${runId}`,
    );
  } else {
    await background.sendFromUser(runId, SAID);
  }
  if (scenario === 'stopped') {
    expect(background.interrupt(runId)).toBe(true);
    release();
    await until(() => process.statuses.at(-1)?.[0]?.status === 'idle');
    expect(process.statuses.at(-1)).toEqual([{ runId, status: 'idle', pending: 1 }]);
  }
  expect(process.models['worker-a'].prompts).toHaveLength(1);
  expect(JSON.stringify(childLog())).not.toContain(SAID);
}

/**
 * 照 serve 的順序收：先拆會話接線（中止進行中的輪、等它收完），再收落盤。中止在呼叫 `detach` 的當下就舉起了，
 * 所以這之後才放行 `hold`——早一步放行，插話會在還沒中止的那一輪裡被領走。
 */
async function stopProcess(process: Booted, release: () => void) {
  const detached = process.detach();
  release();
  await detached;
  await process.shutdown();
}

async function storedLog(sessionId: string): Promise<string> {
  const stored = await openStore().open(sessionId, 'read');
  return JSON.stringify(await stored.read());
}

describe.each(['langgraph', 'native'] as const)(
  '背景子代理還沒領走的話，serve 重啟後的現況（%s）',
  (agentLoop) => {
    it.each([
      ['使用者插話', 'interject'],
      ['按停後使用者的話排著', 'stopped'],
      ['主對話的模型用 send_message 傳話', 'send_message'],
    ] as const)(
      '%s：重啟後不在、也不會跑',
      async (_name, scenario) => {
        const held = await startHeld(agentLoop);
        const { runId, release } = held;
        try {
          await say(scenario, held);
        } finally {
          await stopProcess(held.process, release);
        }

        const childOnDisk = await storedLog(`${ROOT}/${runId}`);
        const rootOnDisk = await storedLog(ROOT);
        // 讀到的是這個子代理的日誌，不是空的。
        expect(childOnDisk).toContain('請 worker-a 幹活');
        expect(childOnDisk).not.toContain(SAID);
        // `send_message` 的話留在主對話那次工具呼叫的參數裡，使用者的話哪裡都沒有。
        if (scenario === 'send_message') expect(rootOnDisk).toContain(SAID);
        else expect(rootOnDisk).not.toContain(SAID);

        const second = await boot({
          rootTurns: [{ content: '根' }],
          turnsFor: () => [{ content: 'a 醒來答覆' }],
          resume: true,
          agentLoop,
        });
        try {
          const background = second.detach.background!;
          await until(() => second.statuses.length > 0);
          expect(second.statuses[0]).toEqual([{ runId, status: 'idle' }]);
          expect(background.quiescent()).toBe(true);
          expect(second.models['worker-a'].prompts).toEqual([]);

          await background.sendFromUser(runId, LATER);
          await until(() => background.quiescent() && second.models['worker-a'].prompts.length > 0);
          expect(second.models['worker-a'].prompts).toHaveLength(1);
          const prompt = conversation(second.models['worker-a'].lastPrompt);
          expect(prompt.at(-1)).toEqual({ type: 'human', content: LATER });
          expect(JSON.stringify(prompt)).not.toContain(SAID);
        } finally {
          await second.shutdown();
        }
      },
      30000,
    );

    it.each([
      ['使用者插話', 'interject'],
      ['按停後使用者的話排著', 'stopped'],
      ['主對話的模型用 send_message 傳話', 'send_message'],
    ] as const)(
      '對照，%s：不重啟就送進模型',
      async (_name, scenario) => {
        const held = await startHeld(agentLoop);
        const { process, runId, release } = held;
        try {
          await say(scenario, held);
          const background = process.detach.background!;
          release();
          // 按停後排著的，要下一次送話才跑，排在新的那句前面。
          if (scenario === 'stopped') await background.sendFromUser(runId, LATER);
          await until(() => background.quiescent());
          // 第二次叫模型就帶著這句。
          expect(JSON.stringify(conversation(process.models['worker-a'].prompts[1]!))).toContain(
            SAID,
          );
        } finally {
          await stopProcess(process, release);
        }
      },
      30000,
    );
  },
);
