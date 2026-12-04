/**
 * 兩條進入點（CLI、serve）真的跑一輪，寫出來的日誌合乎事件之間的關係（[#3537](https://github.com/DemianLi/nexus-agent/issues/3537)）。
 *
 * 沒有執行期檢查：寫方寫壞只有到下次讀盤（`session-log-validation.ts`）才會拒開，所以在這裡就擋。
 *
 * **零憑證、零外部連線**：模型是 `ScriptedChatModel`（[#31](https://github.com/DemianLi/nexus-agent/issues/31)）。
 *
 * @see [#101](https://github.com/DemianLi/nexus-agent/issues/101)
 */

import { createSessionRelationshipChecker } from '@nexus/core';
import type { SessionEvent, SessionRegistry } from '@nexus/core';
import type { Event } from '@nexus/wire';
import { createWireClient } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { runTurn } from './cli.js';
import { TEST_BROWSER_AUTH, loopbackRequest, shippedPlugins } from './fixtures.js';
import { createWireHandler } from './wire-handler.js';

const shipped = await shippedPlugins();

const BASE_URL = 'http://relationships.test';
const silent = { log: () => undefined, error: () => undefined };

function violationsOf(events: readonly SessionEvent[]): string[] {
  const checker = createSessionRelationshipChecker();
  return events.flatMap((event) => checker.accept(event).map((violation) => violation.message));
}

const turnEdges = (events: readonly SessionEvent[]): string[] =>
  events.map((event) => event.type).filter((type) => type === 'turn/start' || type === 'turn/end');

/**
 * 抽下行抽到 root 走完一輪為止。
 *
 * **刻意用 `next()` 而不是 `for await` ＋ `break`**：`break` 會替你呼叫
 * `iterator.return()` 把整條下行關掉。
 */
async function drainUntilRootCompleted(
  events: AsyncGenerator<Event, void, undefined>,
): Promise<void> {
  for (;;) {
    const next = await events.next();
    if (next.done === true) return;
    const frame = next.value;
    if (frame.method !== 'lifecycle') continue;
    const data = frame.params.data as { event?: string; graph_name?: string };
    if (data.event === 'completed' && data.graph_name === 'root') return;
  }
}

describe('寫方寫出的日誌合乎事件之間的關係', () => {
  it('CLI 那條路', async () => {
    const { agent, dispose, sessions, sessionLog, attachSession } = await createCliAgent(
      { live: false },
      shipped,
    );
    const detach = attachSession(sessions);
    try {
      await runTurn(agent, '嗨', silent, sessionLog);
    } finally {
      detach();
      await dispose();
    }

    // 防空轉：真的跑完了一輪。
    expect(turnEdges(sessionLog.events)).toEqual(['turn/start', 'turn/end']);
    expect(violationsOf(sessionLog.events)).toEqual([]);
  });

  it('web 那條路：pump 自己那份日誌', async () => {
    const built = await createCliAgent({ live: false }, shipped);
    let attached: SessionRegistry | undefined;
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      createAgent: async () => ({
        agent: built.agent,
        commands: built.commands,
        dispose: built.dispose,
        attachSessions: (sessions, backgroundPort) => {
          attached = sessions;
          return built.attachSessions(sessions, backgroundPort);
        },
      }),
    });
    const fetchImpl: typeof globalThis.fetch = async (input, init) =>
      handler.handle(loopbackRequest(input as string, init));
    const client = createWireClient({ baseUrl: BASE_URL, fetch: fetchImpl });

    try {
      const events = await client.openEvents('web-relationships');
      await client.runStart('web-relationships', '嗨');
      await drainUntilRootCompleted(events);
    } finally {
      await handler.close();
    }

    const logged = attached!.root.events;
    expect(turnEdges(logged)).toEqual(['turn/start', 'turn/end']);
    expect(violationsOf(logged)).toEqual([]);
  });
});
