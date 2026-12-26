/**
 * 組合模式的 goal 續行排程器：真的組合行程加真的對話行程，不帶 `--no-goal-driver`。
 *
 * 模型是本機假端點（`--live` 指過去、假金鑰）：`update_goal` 要的 `goal_id` 是執行期產生的，固定腳本抄不到，
 * 假端點看得到請求內容，從 `get_goal` 的結果抄。
 */

import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { SessionEvent } from '@nexus/core';
import {
  GOAL_CREATE_TOOL_NAME,
  GOAL_GET_TOOL_NAME,
  GOAL_UPDATE_TOOL_NAME,
} from '@nexus/plugin-goal';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import { LIVE_API_KEY_ENV } from './live-model.js';
import { fakeEndpoint, isMainCall, liveModelPatch } from './log-derived-history.fixture.js';
import type { Body, Reply } from './log-derived-history.fixture.js';
import { settledSessionEvents } from './session-files.fixture.js';

const GUARD = { timeout: 120_000 };
/** 一輪收工到排程器送出下一輪之間只有一次落盤檢查點；靜這麼久沒有新輪次就當它不排了。 */
const QUIET_MS = 1_500;

const opened: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const one of opened.splice(0).reverse()) await one.close().catch(() => undefined);
});

/** 從請求裡最後一則工具結果（`get_goal` 的）抄出目標的 ref。 */
function goalRefFrom(body: Body): { goal_id: string; revision: number } {
  const result = body.messages.filter((message) => message.role === 'tool').at(-1);
  const { goal } = JSON.parse(String(result?.content)) as {
    goal: { id: string; revision: number };
  };
  return { goal_id: goal.id, revision: goal.revision };
}

/** 主呼叫的第 `k` 次回什麼。超出的照常回覆，讓多開的一輪正常收尾。 */
function reply(k: number, body: Body): Reply {
  const call = (name: string, args: unknown): Reply => ({
    tools: [{ id: `call-${k}`, name, args }],
  });
  switch (k) {
    case 0:
      return call(GOAL_CREATE_TOOL_NAME, { objective: '組合模式的長期目標' });
    case 1:
      return { content: '建好了。' };
    case 2:
      return { content: '第一輪續行：還沒做完。' };
    case 3:
      return call(GOAL_GET_TOOL_NAME, {});
    case 4:
      return call(GOAL_UPDATE_TOOL_NAME, { ...goalRefFrom(body), action: 'complete' });
    case 5:
      return { content: '達成了。' };
    default:
      return { content: '多出來的呼叫。' };
  }
}

const turnEnds = (events: readonly SessionEvent[]): number =>
  events.filter((event) => event.type === 'turn/end').length;

const completed = (events: readonly SessionEvent[]): boolean =>
  events.some((event) => event.type === 'goal/change' && event.data.operation === 'complete');

describe.skipIf(BIN === undefined)('組合模式的 goal 續行排程器', GUARD, () => {
  it('說一句話：排程器自己續行到模型標達成，之後不再開輪', async () => {
    let mainCalls = 0;
    const upstream = await fakeEndpoint(
      (_index, body) => (isMainCall(body) ? reply(mainCalls++, body) : { content: '【輔助呼叫】' }),
      true,
    );
    opened.push({ close: () => upstream.close({ closeAllConnections: true }) });
    const paired = await startPaired({
      turns: [{ content: '沒有用到的腳本。' }],
      extraRows: liveModelPatch(upstream.baseURL, '- id: goal\n  disabled: false\n'),
      serveArgs: ['--live'],
      env: { [LIVE_API_KEY_ENV]: 'nvapi-fake-for-composition-goal-driver' },
      compositionLogRoot: 'same-as-leaf',
    });
    opened.push(paired);
    const logs = join(paired.dir, 'logs');

    expect((await paired.client.runStart(paired.thread, '幫我定一個長期目標')).type).toBe(
      'success',
    );
    await settledSessionEvents(logs, (events) => completed(events) && turnEnds(events) >= 3);
    await sleep(QUIET_MS);
    const events = await settledSessionEvents(logs, () => true);

    const turns = events.filter(
      (event) =>
        event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'turn/failed',
    );
    expect(turns.map((event) => event.type)).toEqual([
      'turn/start',
      'turn/end',
      'turn/start',
      'turn/end',
      'turn/start',
      'turn/end',
    ]);
    const starts = turns.filter((event) => event.type === 'turn/start');
    expect(starts.map((event) => event.data.kind === 'goal')).toEqual([false, true, true]);

    const changes = events.flatMap((event, at) =>
      event.type === 'goal/change' && event.data.operation !== 'clear'
        ? [{ at, operation: event.data.operation, id: event.data.goal.id }]
        : [],
    );
    expect(changes.map((change) => change.operation)).toEqual(['create', 'complete']);
    const [create, complete] = changes;
    expect(complete?.id).toBe(create?.id);
    // create 落在使用者那一輪裡，complete 落在最後一個續行輪裡。
    const boundary = turns.map((event) => events.indexOf(event));
    expect(create?.at).toBeGreaterThan(boundary[0]!);
    expect(create?.at).toBeLessThan(boundary[1]!);
    expect(complete?.at).toBeGreaterThan(boundary[4]!);
    expect(complete?.at).toBeLessThan(boundary[5]!);

    // 排程器排一輪是先預約進送出佇列，pump 開跑前還會再驗一次。只看 `turn/start` 分不出「沒排」與
    // 「排了又被丟掉」，所以預約本身也數：兩輪各一份，達成之後沒有第三份。
    const reserved = events.flatMap((event) =>
      event.type === 'inbox/spliced'
        ? event.data.inserted.flatMap((item) =>
            item.source.kind === 'goal' ? [item.source.round] : [],
          )
        : [],
    );
    expect(reserved).toEqual([1, 2]);

    expect(upstream.bodies.filter(isMainCall)).toHaveLength(6);
  });
});
