/**
 * **軌跡投影展開子代理**——[#1070](https://github.com/DemianLi/nexus-agent/issues/1070) 的驗收。
 *
 * 真的 `createNexusAgent`＋`createWireHandler`＋JSONL 落盤，掛 `@nexus/plugin-trajectory`；前景（`task`、`subagent` 帶
 * `run_in_background: false`）與背景子代理各跑一輪。量三件事：
 *
 * 1. **即時 = 歷史 = 重開之後**：root 的 `projections` 與每個子代理的 `subagentProjections[runId]`（軌跡與請求快照兩個單元），
 *    三處折出來是同一份。
 * 2. **子代理在自己那一格、連得回去**：前景子代理的日誌沒有 `turn/start`，軌跡從第一次模型呼叫開一輪 `run`（沒有 `end`）；
 *    背景的有，是一般的一輪。root 的軌跡上，派它的那顆工具帶 `subagent` 連結指到 `runId`。
 * 3. **快照跟著子代理折**：子代理每次呼叫上記的 `system`／`header` 在它自己的 `request-snapshots` 裡找得到。
 */

import { join } from 'node:path';
import { attachSessionPersistence } from '@nexus/core';
import type { SessionRegistry } from '@nexus/core';
import {
  createWireClient,
  emptyConversation,
  reduceAll,
  REQUEST_SNAPSHOTS_PROJECTION,
  TRAJECTORY_PROJECTION,
} from '@nexus/wire';
import type { ConversationState, Event, RequestSnapshotsView, TrajectoryView } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { readSessionLogs } from './eval/session-scan.js';
import { readStoredSubagentSession } from './session-list.js';
import { emptyCommandPoint, loopbackRequest, TEST_BROWSER_AUTH } from './fixtures.js';
import { createJsonlSessionStore } from './jsonl-session-store.js';
import { composeAttachSessions } from './session-attach.js';
import { CASES, childDone, until, useSubagentWire } from './subagent-wire.fixture.js';
import { createWireHandler } from './wire-handler.js';
import { createTrajectoryPlugin } from './trajectory.fixture.js';

const wire = useSubagentWire({
  prefix: 'nexus-trajectory-sub-',
  plugins: () => [createTrajectoryPlugin()],
});
const { opened, build } = wire;

const trajectoryOf = (state: ConversationState): TrajectoryView | undefined =>
  state.projections[TRAJECTORY_PROJECTION]?.view as TrajectoryView | undefined;
const childTrajectoryOf = (state: ConversationState, runId: string): TrajectoryView | undefined =>
  state.subagentProjections[runId]?.[TRAJECTORY_PROJECTION]?.view as TrajectoryView | undefined;
/** 推送的投影裡這一份軌跡最新的一輪：前景子代理的 `run` 輪只有摘要（#1083），背景的有完整結構。 */
const latestOf = (view: TrajectoryView | undefined) => view?.turns.at(-1) ?? view?.digests.at(-1);
const childSnapshotsOf = (
  state: ConversationState,
  runId: string,
): RequestSnapshotsView | undefined =>
  state.subagentProjections[runId]?.[REQUEST_SNAPSHOTS_PROJECTION]?.view as
    RequestSnapshotsView | undefined;

describe.each(CASES)('$label：軌跡投影', (entry) => {
  it('子代理有自己的軌跡與快照、連得回去；即時 = 歷史 = 重開之後', async () => {
    const store = createJsonlSessionStore({ rootDir: join(wire.dir, 'logs') });
    const built = await build(entry);
    let sessions: SessionRegistry | undefined;
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      warn: (message) => wire.reported.push(message),
      createAgent: async () => ({
        agent: built.agent,
        commands: emptyCommandPoint(),
        projections: built.projections,
        dispose: () => built.dispose(),
        attachSessions: composeAttachSessions(built),
        attachPersistence: (registry) => {
          sessions = registry;
          return attachSessionPersistence(registry, store);
        },
      }),
    });
    opened.push(handler);
    const client = createWireClient({
      baseUrl: 'http://trajectory.test',
      fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
    });

    const frames: Event[] = [];
    const line = new AbortController();
    const stream = await client.openEvents('t1', { signal: line.signal });
    const draining = (async () => {
      try {
        for await (const frame of stream) frames.push(frame);
      } catch {
        // 中止收線。
      }
    })();
    await client.runStart('t1', '委派');
    await until(() => sessions !== undefined && childDone(sessions));
    const address = sessions!.list().find((each) => each.address.kind === 'subagent')?.address;
    if (address?.kind !== 'subagent') throw new Error('沒有子代理');
    const runId = address.runId;
    const history = async () => {
      const page = await client.threadHistory('t1');
      if (page.kind !== 'ok') throw new Error(page.message);
      return reduceAll(emptyConversation(), page.result.events);
    };
    // 背景那條在結算之後還會排一輪續行：等到 root 的最後一輪收尾、而且子代理的三次呼叫都進了。
    const settled = (state: ConversationState) =>
      trajectoryOf(state)?.turns.at(-1)?.end !== undefined &&
      latestOf(childTrajectoryOf(state, runId))?.callCount === 3;
    await until(() => settled(reduceAll(emptyConversation(), frames)));
    let refreshed = await history();
    for (let tries = 0; tries < 200; tries += 1) {
      const live = reduceAll(emptyConversation(), frames);
      if (
        JSON.stringify(live.projections) === JSON.stringify(refreshed.projections) &&
        JSON.stringify(live.subagentProjections) === JSON.stringify(refreshed.subagentProjections)
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      refreshed = await history();
    }
    line.abort();
    await draining;
    const live = reduceAll(emptyConversation(), frames);

    // 1. 即時 = 歷史（root 與每個子代理，軌跡與快照兩個單元）。
    expect(live.projections).toEqual(refreshed.projections);
    expect(live.subagentProjections).toEqual(refreshed.subagentProjections);

    // 2. 子代理在自己那一格：三次呼叫、兩個 noop。前景的日誌沒有 `turn/start`，開的是 `run`，沒有 `end`；背景的有。
    // 推送的只有骨架（前景 run 輪只出摘要，#1083），逐呼叫結構按需拉，兩邊的計數必須一致。
    const child = childTrajectoryOf(live, runId)!;
    const pushed = latestOf(child)!;
    const pulledChild = await client.trajectoryTurn('t1', { runId });
    if (pulledChild.kind !== 'ok') throw new Error(pulledChild.message);
    expect(pulledChild.result.turns).toHaveLength(1);
    const turn = pulledChild.result.turns[0]!;
    expect(turn).toMatchObject({ callCount: 3, toolCount: 2, toolErrors: 0, unattributed: 0 });
    expect(turn).toMatchObject({
      index: pushed.index,
      seq: pushed.seq,
      callCount: pushed.callCount,
      toolCount: pushed.toolCount,
      inputTokens: pushed.inputTokens,
      outputTokens: pushed.outputTokens,
    });
    if (entry.mode === 'one-shot') {
      expect(turn).toMatchObject({ kind: 'run', logical: true });
      expect(turn).not.toHaveProperty('end');
      // 前景 run 輪永不收尾，推送的只有摘要。
      expect(child.turns).toEqual([]);
      expect(pushed).not.toHaveProperty('calls');
    } else {
      expect(turn.kind).not.toBe('run');
      expect(turn.end).toBe('completed');
      expect(child.turns.at(-1)).toEqual(turn);
    }
    expect(turn.calls.flatMap((each) => each.tools.map((tool) => tool.name))).toEqual([
      'noop',
      'noop',
    ]);
    // root 自己的軌跡不含子代理的呼叫（各折各的），而且派它的那顆工具帶連結指到這個 runId。
    const root = trajectoryOf(live)!;
    expect(root.turns.every((each) => each.kind !== 'run')).toBe(true);
    // 派它的那一輪可能已經退成摘要（#1083），連結在拉到的細節裡。
    const firstTurn = (root.digests[0] ?? root.turns[0])!;
    const pulledRoot = await client.trajectoryTurn('t1', { seq: firstTurn.seq });
    if (pulledRoot.kind !== 'ok') throw new Error(pulledRoot.message);
    const links = pulledRoot.result.turns
      .flatMap((each) => each.calls)
      .flatMap((each) => each.tools)
      .flatMap((tool) => (tool.subagent === undefined ? [] : [tool.subagent]));
    expect(links.map((link) => [link.runId, link.mode])).toEqual([[runId, entry.mode]]);
    expect(links.map((link) => link.childId)).toEqual([`t1/${runId}`]);

    // 3. 快照跟著子代理折：子代理每次呼叫上記的 `system`／`header` 在它自己的快照裡。
    const snapshots = childSnapshotsOf(live, runId)!;
    expect(snapshots.system.length).toBeGreaterThanOrEqual(1);
    for (const each of turn.calls) {
      expect(snapshots.system.map((snapshot) => snapshot.seq)).toContain(each.system);
      expect(snapshots.header.map((snapshot) => snapshot.seq)).toContain(each.header);
    }

    // 4. 重開：只剩磁碟上那一份；root 的 seed 與子日誌的冷讀經 #1073 的通道，折出同一份。
    opened.splice(opened.indexOf(handler), 1);
    await handler.close();
    const { logs } = await readSessionLogs([store.directory]);
    const rootSeed = logs.find((log) => log.header.id === 't1')?.events;
    const rebuilt = await build(entry);
    const reopened = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      warn: (message) => wire.reported.push(message),
      readSubagentSession: (thread, each) => readStoredSubagentSession(store, thread, each),
      createAgent: async () => ({
        agent: rebuilt.agent,
        commands: emptyCommandPoint(),
        projections: rebuilt.projections,
        dispose: () => rebuilt.dispose(),
        attachSessions: composeAttachSessions(rebuilt),
        rootSeed: rootSeed ?? [],
      }),
    });
    opened.push(reopened);
    const again = createWireClient({
      baseUrl: 'http://trajectory.test',
      fetch: async (input, init) => reopened.handle(loopbackRequest(input as string, init)),
    });
    const replayed = await again.threadHistory('t1');
    if (replayed.kind !== 'ok') throw new Error(replayed.message);
    const reread = reduceAll(emptyConversation(), replayed.result.events);
    expect(reread.projections).toEqual(refreshed.projections);
    expect(reread.subagentProjections).toEqual(refreshed.subagentProjections);
    expect(wire.reported).toEqual([]);
  }, 30000);
});
