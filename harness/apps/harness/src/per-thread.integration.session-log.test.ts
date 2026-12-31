/**
 * per-thread 整合測試：native 換了對話行程後從日誌接上，與組合行程寫會話日誌。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

import {
  MAX_PERSISTENCE_WINDOW_MS,
  resumeClosingInterruptedTurn,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyOwnedError,
  TOOL_NOT_STARTED_TEXT,
  TOOL_OUTCOME_UNKNOWN_TEXT,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { PAIR_ATTACH_METHOD, PairClient } from '@nexus/host-bridge';
import {
  emptyConversation,
  isApprovalPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed, onTestFinished, vi } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { startModernHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import {
  createCompositionSessionStore,
  createSessionLogLink,
} from './composition-session-store.js';
import { approvalAt, foldTurn, wireTextOf as textOf } from './fixtures.js';
import { fakeEndpoint, isMainCall, mainOnly } from './log-derived-history.fixture.js';
import type { Body, FakeEndpoint, Reply, WireMessage } from './log-derived-history.fixture.js';
import { HARNESS_HOME_ENV, harnessSessionsDir, HARNESS_CACHE_DIR_NAME } from './harness-home.js';
import { openJsonlSessionStore, projectKey, sessionPathsIn } from './jsonl-session-store.js';
import {
  childrenRunning,
  COMPOSITION,
  exitRecord,
  liveThreadsOf,
  replies,
  settled,
  SUPERVISOR,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import type { Running } from './per-thread.fixture.js';
import { acquireSessionLease } from './session-lease.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { measureDurability } from './measure/session-log-durability.js';
import { encodeConversationCommand, frame, PROTOCOL_VERSION } from './supervisor-protocol.js';

const { temps, children, start, clientOf } = usePerThread();

/**
 * native 下對話只從日誌推（[#2360](https://github.com/DemianLi/nexus-agent/issues/2360)），per-thread 那一半：single 的在 `native-log-restore.test.ts`。
 *
 * 對話行程換了一個（pid 不同），行程內的快取就一定是空的；下一輪模型收到的請求帶著前一個行程那一輪的人話（那一輪答完了的連同回覆），就是從日誌灌回的。
 * 模型是假 OpenAI 端點（`--live`），請求在這個測試行程裡看得到。
 */
describe.skipIf(SUPERVISOR === undefined)(
  'per-thread --agent-loop native：換了對話行程，對話從日誌來',
  () => {
    const NATIVE = ['--agent-loop', 'native'];

    /** 主呼叫裡最後一則人話含 `prompt` 的那一次，回它每一則（系統以外）。 */
    function messagesFor(upstream: FakeEndpoint, prompt: string): WireMessage[] {
      const body = upstream.bodies.findLast(
        (candidate) => isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
      );
      if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
      return body.messages.filter((message) => message.role !== 'system');
    }

    /** {@link messagesFor} 的每一則寫成「角色:文字」。 */
    function requestFor(upstream: FakeEndpoint, prompt: string): string[] {
      return messagesFor(upstream, prompt).map((message) => `${message.role}:${textOf(message)}`);
    }

    async function upstream(
      hold?: (body: Body) => boolean,
      script: (k: number) => Reply = (k) => ({ content: `第 ${k} 次回覆` }),
    ): Promise<FakeEndpoint> {
      const endpoint = await fakeEndpoint(mainOnly(script), true, hold);
      cleanupEndpoints.push(endpoint);
      return endpoint;
    }
    const cleanupEndpoints: FakeEndpoint[] = [];
    afterEach(async () => {
      for (const endpoint of cleanupEndpoints.splice(0)) await endpoint.close();
    });

    it('重啟續聊：整台收掉再用同一個 home 起來，新的對話行程從日誌灌回，模型收到重啟之前那一輪', async () => {
      const model = await upstream();
      const first = await start([], '', undefined, [], {
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
      });
      const firstClient = await clientOf(await first.loginUrl(1));
      await turn(firstClient, 'thread-n', '暗號是藍鯨');
      const before = childrenRunning(first.pid, 'conversation-process');
      expect(before.length).toBeGreaterThan(0);
      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));

      const dir = dirname(dirname(first.home));
      const second = await start([], '', undefined, [], {
        dir,
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
      });
      const client = await clientOf(await second.loginUrl(1));
      await turn(client, 'thread-n', '剛才的暗號是什麼');
      // 新的一台、新的對話行程：前一台的行程都已經不在。
      expect(
        childrenRunning(second.pid, 'conversation-process').some((pid) => before.includes(pid)),
      ).toBe(false);
      expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是藍鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('剛才的暗號是什麼'),
      ]);
    }, 240_000);

    function tap(events: Parameters<typeof foldTurn>[0]) {
      // 版本認得出 loop：`native` 的號是 `randomUUID`（v4），LangGraph 的 task id 是 `uuid5`。
      const loops = new Set<string>();
      const methods: string[] = [];
      return {
        loops,
        methods,
        next: async () => {
          const next = await events.next();
          if (next.done === true) return next;
          methods.push(next.value.method);
          for (const segment of next.value.params.namespace) {
            if (!segment.startsWith('model_request:')) continue;
            const uuid = /^model_request:[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f-]{21}$/u;
            loops.add(uuid.exec(segment)?.[1] ?? segment);
          }
          return next;
        },
      };
    }

    async function tappedTurn(client: WireClient, thread: string, text: string) {
      const events = await client.openEvents(thread);
      const seen = tap(events);
      await client.runStart(thread, text);
      const state = await foldTurn(seen);
      await events.return?.(undefined);
      return { state, loops: [...seen.loops], methods: seen.methods };
    }

    async function nativeThenLanggraph(model: FakeEndpoint, rows: string, signal: AbortSignal) {
      const boot = (args: readonly string[], dir?: string) =>
        start([], rows, undefined, [], {
          liveBaseUrl: model.baseURL,
          serveArgs: args,
          composition: true,
          ...(dir !== undefined && { dir }),
        });
      let step = '起 native 那一台';
      const at = (next: string): void => {
        signal.throwIfAborted();
        step = next;
      };
      onTestFailed(() => console.log(`停在這一步：${step}`));
      const first = await boot(NATIVE);
      const client = await clientOf(await first.loginUrl(1));
      const oversized = (target: WireClient) =>
        target.runStart('thread-oversized', 'x'.repeat(200_001));
      at('驗第一台是 native');
      expect(await oversized(client)).toMatchObject({
        type: 'error',
        error: 'invalid_argument',
        message: expect.stringMatching(/^message-too-large:/u),
      });
      return {
        at,
        client,
        restart: async (): Promise<WireClient> => {
          at('收掉 native 那一台');
          signalPid(first.pid, 'SIGTERM');
          await new Promise((resolve) => first.child.once('exit', resolve));
          at('起 langgraph 那一台');
          const second = await boot(['--agent-loop', 'langgraph'], dirname(dirname(first.home)));
          return clientOf(await second.loginUrl(1));
        },
        expectLanggraph: async (target: WireClient): Promise<void> => {
          at('驗第二台是 langgraph');
          const events = await target.openEvents('thread-oversized');
          expect(await oversized(target)).toMatchObject({ type: 'success' });
          expect((await foldTurn(events)).status).toBe('idle');
          await events.return?.(undefined);
        },
      };
    }

    it.skipIf(COMPOSITION === undefined)(
      'native 跑完含工具呼叫的一輪，重啟改帶 --agent-loop langgraph：下一句跑得完、帶著整輪的歷史',
      async ({ signal }) => {
        const model = await upstream(undefined, (k) =>
          k === 0
            ? { tools: [{ id: 'call-ls', name: 'ls', args: { path: '/' } }] }
            : { content: `第 ${k} 次回覆` },
        );
        const run = await nativeThenLanggraph(model, '', signal);
        run.at('跑 native 那一輪');
        const { state: before, loops: firstLoops } = await tappedTurn(
          run.client,
          'thread-switch',
          '暗號是座頭鯨',
        );
        expect(firstLoops).toEqual(['4']);
        expect(before.status).toBe('idle');
        expect(replies(before)).toEqual(['', '第 1 次回覆']);
        const calls = model.bodies.filter(isMainCall);
        expect(calls).toHaveLength(2);
        const nativeRound = calls[1]!.messages.filter((message) => message.role !== 'system');
        expect(nativeRound).toEqual([
          expect.objectContaining({ role: 'user' }),
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [
              expect.objectContaining({
                id: 'call-ls',
                function: { name: 'ls', arguments: JSON.stringify({ path: '/' }) },
              }),
            ],
          }),
          expect.objectContaining({ role: 'tool', tool_call_id: 'call-ls' }),
        ]);
        expect(textOf(nativeRound[0]!)).toContain('暗號是座頭鯨');
        expect(textOf(nativeRound[2]!)).toContain('/attachments/ (directory)');

        const client = await run.restart();
        run.at('跑 langgraph 那一輪');
        const { state: after, loops: secondLoops } = await tappedTurn(
          client,
          'thread-switch',
          '剛才的暗號是什麼',
        );
        expect(secondLoops).toEqual(['5']);
        expect(after.status).toBe('idle');
        expect(replies(after)).toEqual(['第 2 次回覆']);
        const restored = messagesFor(model, '剛才的暗號是什麼');
        expect(restored.slice(0, nativeRound.length)).toEqual(nativeRound);
        expect(
          restored.slice(nativeRound.length).map((message) => `${message.role}:${textOf(message)}`),
        ).toEqual(['assistant:第 1 次回覆', expect.stringContaining('剛才的暗號是什麼')]);
        await run.expectLanggraph(client);
      },
      240_000,
    );

    it.skipIf(COMPOSITION === undefined)(
      'native 停在核准詢問中途就重啟改帶 --agent-loop langgraph：詢問收掉、舊 id 答不了、下一句能說，工具沒有執行',
      async ({ signal }) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const toolCalls = (): number =>
          fixture.requests.filter((request) => request.rpcMethods.includes('tools/call')).length;
        const model = await upstream(undefined, (k) =>
          k === 0
            ? {
                tools: [
                  {
                    id: 'call-note',
                    name: 'mcp__notes__fetch_release_note',
                    args: { topic: '核准' },
                  },
                ],
              }
            : { content: `第 ${k} 次回覆` },
        );
        const row = [
          '- insert:',
          '    - id: mcp-notes',
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName: 'notes',
            approval: { default: 'ask' },
            connection: { transport: 'http', url: fixture.url },
          })}`,
          '',
        ].join('\n');
        const run = await nativeThenLanggraph(model, row, signal);
        run.at('等 native 的核准詢問');
        const events = tap(await run.client.openEvents('thread-ask-switch'));
        await run.client.runStart('thread-ask-switch', '查');
        let state = emptyConversation();
        while (!state.pendings.some(isApprovalPending)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到核准詢問');
          state = reduceConversation(state, next.value);
        }
        expect([...events.loops]).toEqual(['4']);
        const approval = approvalAt(state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolCalls()).toBe(0);

        const client = await run.restart();
        run.at('答舊的詢問');
        expect(
          await client.inputRespond('thread-ask-switch', {
            namespace: [...approval.namespace],
            interrupt_id: approval.interruptId,
            response: uniformDecisions(approval, 'approve'),
          }),
        ).toMatchObject({ type: 'error', error: 'no_such_interrupt' });

        run.at('說下一句');
        const {
          state: after,
          loops,
          methods,
        } = await tappedTurn(client, 'thread-ask-switch', '下一句');
        expect(loops).toEqual(['5']);
        expect(methods).not.toContain('input.requested');
        expect(after.status).toBe('idle');
        expect(after.pendings).toEqual([]);
        expect(replies(after)).toEqual(['第 1 次回覆']);
        expect(messagesFor(model, '下一句')).toEqual([
          expect.objectContaining({ role: 'user' }),
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [
              expect.objectContaining({
                id: 'call-note',
                function: {
                  name: 'mcp__notes__fetch_release_note',
                  arguments: JSON.stringify({ topic: '核准' }),
                },
              }),
            ],
          }),
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'call-note',
            content: TOOL_OUTCOME_UNKNOWN_TEXT,
          }),
          expect.objectContaining({ role: 'user' }),
        ]);
        expect(textOf(messagesFor(model, '下一句')[0]!)).toContain('查');
        expect(textOf(messagesFor(model, '下一句')[3]!)).toContain('下一句');
        expect(toolCalls()).toBe(0);
        await run.expectLanggraph(client);
        expect(toolCalls()).toBe(0);
      },
      240_000,
    );

    it('閒置逐出後回來：監督行程照 idleEvictAfterMs 收掉對話行程，再開起新的一個，從日誌灌回', async () => {
      const model = await upstream();
      const running = await start(
        [],
        '- id: thread-capacity\n  config:\n    idleEvictAfterMs: 1500\n',
        undefined,
        [],
        { liveBaseUrl: model.baseURL, serveArgs: NATIVE },
      );
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      // 下行用 signal 收：沒讀完就 `return()` 的產生器不會取消本文，連線還開著，行程就不閒。
      const downlink = new AbortController();
      const events = await client.openEvents('thread-e', { signal: downlink.signal });
      await client.runStart('thread-e', '暗號是虎鯨');
      await foldTurn(events);
      downlink.abort();
      // 綁著它的那一個加上補上的預熱行程；收掉之後只剩預熱的，少掉的那一個就是綁著它的。
      const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(spoken).toHaveLength(1 + WARM);
      await expect
        .poll(() => childrenRunning(supervisor, 'conversation-process').length, {
          timeout: 30_000,
        })
        .toBe(WARM);
      const evicted = spoken.filter(
        (pid) => !childrenRunning(supervisor, 'conversation-process').includes(pid),
      );
      expect(evicted).toHaveLength(1);

      await turn(client, 'thread-e', '撤之前的暗號是什麼');
      expect(childrenRunning(supervisor, 'conversation-process')).not.toContain(evicted[0]);
      expect(requestFor(model, '撤之前的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是虎鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('撤之前的暗號是什麼'),
      ]);
    }, 240_000);

    const UNPERSISTED_ROWS = `- id: thread-capacity\n  config:\n    idleEvictAfterMs: 1500\n- id: session-persistence\n  config:\n    windowMs: ${String(MAX_PERSISTENCE_WINDOW_MS + 1)}\n`;
    async function unpersistedSurvivesIdle(supervisorOverrides: readonly string[]): Promise<void> {
      const model = await upstream();
      const running = await start([], UNPERSISTED_ROWS, undefined, [], {
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
        supervisorOverrides,
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const idleFlags = argvOf(supervisor).flatMap((arg, index, argv) =>
        arg === '--idle-ms' ? [argv[index + 1]] : [],
      );
      expect(idleFlags.at(-1)).toBe(supervisorOverrides.at(-1) ?? '0');
      const downlink = new AbortController();
      const events = await client.openEvents('thread-m', { signal: downlink.signal });
      await client.runStart('thread-m', '暗號是座頭鯨');
      await foldTurn(events);
      downlink.abort();
      const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(spoken).toHaveLength(1 + WARM);
      await new Promise((resolve) => setTimeout(resolve, 6 * 1500));
      expect(childrenRunning(supervisor, 'conversation-process').toSorted()).toEqual(
        spoken.toSorted(),
      );

      await turn(client, 'thread-m', '剛才的暗號是什麼');
      expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是座頭鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('剛才的暗號是什麼'),
      ]);
    }

    it('落盤寫壞了：啟動器不交閒置時間、對話行程不回報閒置，只在記憶體裡的對話不被收（#4161）', async () => {
      await unpersistedSurvivesIdle([]);
    }, 240_000);

    it('落盤寫壞了而監督行程照樣拿到 --idle-ms：對話行程不回報閒置，只在記憶體裡的對話還是不被收（#4161）', async () => {
      await unpersistedSurvivesIdle(['--idle-ms', '1500']);
    }, 240_000);

    const auditOf = (home: string, pid: number): Record<string, unknown> | undefined =>
      exitRecord(home, (record) => record.pid === pid);

    const argvOf = (pid: number): string[] =>
      readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');

    it.skipIf(COMPOSITION === undefined)(
      '一對：葉子在等模型時被殺，留著的組合行程補新葉子，下一句從日誌接上（#2806）',
      async () => {
        const THREAD = 'thread-pair-kill';
        // 第一次主呼叫扣住不回：葉子停在等模型，日誌上有那句人話與開著的 `model/start`。扣住的那一刻由這裡看到，不靠等時間。
        let waiting = true;
        let reached!: () => void;
        const held = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const model = await upstream((body) => {
          if (!waiting || !isMainCall(body)) return false;
          waiting = false;
          reached();
          return true;
        });
        const running = await start([], '', undefined, ['--composition', COMPOSITION!], {
          liveBaseUrl: model.baseURL,
          serveArgs: NATIVE,
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        // 送第一句之前只有預熱的那一對；綁上這條 thread 的就是它的葉子（下面用稽核那一行的 `thread` 核對）。
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const killed = warm[0]!;
        const compositions = childrenRunning(supervisor, 'nexus-composition');
        expect(compositions).toHaveLength(WARM);

        const downlink = new AbortController();
        await client.openEvents(THREAD, { signal: downlink.signal });
        await client.runStart(THREAD, '暗號是藍鯨');
        await Promise.race([
          held,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('60 秒內模型沒收到第一次主呼叫')), 60_000).unref(),
          ),
        ]);
        // 前台收到 `down` 會了結這條 thread 所有在等的 `ensure`，連 `down` 之後才問的也算。所以下一句要等前台處理過舊葉子的 `down` 才送：
        // 快照先列出這條，殺掉之後等它被拿掉。
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([THREAD]);
        expect(signalPid(killed, 'SIGKILL')).toBe(true);
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);

        // 監督行程收屍時先寫稽核那一行才送 `down`：前台處理過 `down`，這一行就已經在了。收完屍之後的 `ensure` 才會補葉子。
        const record = auditOf(running.home, killed);
        expect(record).toMatchObject({
          role: 'conversation',
          thread: THREAD,
          cause: 'crash',
          exit_code: null,
          signal: 9,
        });
        const bridge = `c${String(record?.pair)}.p.sock`;
        downlink.abort();

        // 扣住的那一次不進 `bodies`、不佔 `mainOnly` 的號，所以這一句拿到的是第 0 次回覆。
        expect(replies(await turn(client, THREAD, '剛才的暗號是什麼'))).toEqual(['第 0 次回覆']);
        // 被殺的那一輪沒有回覆，續接補上的收尾不進模型：系統訊息以外，模型看到的是兩句人話，前一句來自日誌。
        expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
          expect.stringContaining('暗號是藍鯨'),
          expect.stringContaining('剛才的暗號是什麼'),
        ]);

        // 補的是葉子，不是整對：組合行程一個都沒換，新葉子接在同一條橋後面。
        expect(
          childrenRunning(supervisor, 'conversation-process').filter((pid) =>
            argvOf(pid).some((arg) => arg.endsWith(`/${bridge}`)),
          ),
        ).toHaveLength(1);
        for (const pid of compositions) {
          expect(auditOf(running.home, pid)).toBeUndefined();
        }
        expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(
          expect.arrayContaining(compositions),
        );
      },
      240_000,
    );

    it.skipIf(COMPOSITION === undefined).each([
      { role: 'conversation', entry: 'conversation-process' },
      { role: 'composition', entry: 'nexus-composition' },
    ])(
      '兩對：一條對話的行程（$role）被殺，另一條的下行沒斷、行程沒換，接著講得完一輪、前文還在（#4695）',
      async ({ role, entry }) => {
        const KILLED = 'thread-pair-dies';
        const OTHER = 'thread-pair-lives';
        const model = await upstream();
        const running = await start([], '', undefined, ['--composition', COMPOSITION!], {
          liveBaseUrl: model.baseURL,
          serveArgs: NATIVE,
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const ENTRIES = ['conversation-process', 'nexus-composition'] as const;
        /** 等預熱的那一對補回來，回 `known` 以外的那一對：下一條新 thread 綁上的就是它（最後用稽核的 `thread` 核對）。 */
        const warmPair = async (known: readonly number[]): Promise<number[]> => {
          const pair: number[] = [];
          for (const name of ENTRIES) {
            const pids = await settled(supervisor, name, known.length / ENTRIES.length + WARM);
            const added = pids.filter((pid) => !known.includes(pid));
            expect(added).toHaveLength(WARM);
            pair.push(...added);
          }
          return pair;
        };

        const killedPair = await warmPair([]);
        const killedEvents = await client.openEvents(KILLED);
        await client.runStart(KILLED, '暗號是藍鯨');
        expect(replies(await foldTurn(killedEvents))).toEqual(['第 0 次回覆']);

        const otherPair = await warmPair(killedPair);
        const events = await client.openEvents(OTHER);
        await client.runStart(OTHER, '暗號是虎鯨');
        const before = await foldTurn(events);
        expect(replies(before)).toEqual(['第 1 次回覆']);

        const live = async (): Promise<string[]> => (await liveThreadsOf(running.home)).toSorted();
        await expect.poll(live, { timeout: 30_000 }).toEqual([KILLED, OTHER].toSorted());
        const victim = killedPair[ENTRIES.findIndex((name) => name === entry)]!;
        expect(signalPid(victim, 'SIGKILL')).toBe(true);
        await expect.poll(live, { timeout: 30_000 }).toEqual([OTHER]);
        expect(auditOf(running.home, victim)).toMatchObject({
          role,
          thread: KILLED,
          cause: 'crash',
          signal: 9,
        });

        // 同一條下行接著講：斷了重連的話，這裡讀到的是結尾。
        await client.runStart(OTHER, '剛才的暗號是什麼');
        expect(replies(await foldTurn(events, before))).toEqual(['第 1 次回覆', '第 2 次回覆']);
        expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
          expect.stringContaining('暗號是虎鯨'),
          'assistant:第 1 次回覆',
          expect.stringContaining('剛才的暗號是什麼'),
        ]);

        // 換過行程的話前文照樣從日誌灌得回來，所以另外看行程：另一條的那一對活到停機才收。
        for (const pid of otherPair) expect(auditOf(running.home, pid)).toBeUndefined();
        signalPid(supervisor, 'SIGTERM');
        await new Promise((resolve) => running.child.once('exit', resolve));
        expect(otherPair.map((pid) => auditOf(running.home, pid))).toEqual([
          expect.objectContaining({ role: 'conversation', thread: OTHER, cause: 'shutdown' }),
          expect.objectContaining({ role: 'composition', thread: OTHER, cause: 'peer' }),
        ]);
      },
      240_000,
    );

    /**
     * 外掛的工具：建一個檔、然後不返回。純物件、不 import 任何套件（只在執行時載入 node 內建）：home 在暫存目錄，從那裡解析不到 `zod` 與 `@langchain/core`。
     * 檔出現的時候 `tool/call` 已經落盤（工具本體之前先排空這條 thread 的日誌），所以可以看著它殺（耐久檢查點開著時，預設如此）。
     * `parameters` 要自帶 `$schema` 且鍵序同上線的位元組（`@nexus/tool-adapter` 轉一圈比對，不同就拒；`additionalProperties: false` 由它補）。
     */
    const HANG_PROBE = [
      'export default {',
      "  name: 'probe',",
      '  apply(registry, config) {',
      '    registry.tools.register({',
      "      name: 'hang',",
      "      description: '建一個檔，然後不返回。',",
      '      parameters: {',
      "        $schema: 'https://json-schema.org/draft/2020-12/schema',",
      "        type: 'object',",
      '        properties: {},',
      '      },',
      '      async execute() {',
      "        const { writeFileSync } = await import('node:fs');",
      "        writeFileSync(config.marker, '');",
      '        return new Promise(() => {});',
      '      },',
      '    });',
      '  },',
      '};',
      '',
    ].join('\n');

    it.skipIf(COMPOSITION === undefined)(
      '一對：葉子在跑工具時被殺，補上的結果說「結果不明」，工具不重跑（#2806）',
      async () => {
        const THREAD = 'thread-pair-kill-in-tool';
        // 第一次主呼叫叫 `hang`，之後回文字；工具那一輪沒有第二次主呼叫，所以第二句拿到的是第 1 次回覆。
        const model = await upstream(undefined, (k) =>
          k === 0
            ? { tools: [{ id: 'call-hang', name: 'hang', args: {} }] }
            : { content: `第 ${k} 次回覆` },
        );
        let marker = '';
        const running = await start(
          [],
          '',
          async (home) => {
            marker = join(home, HARNESS_CACHE_DIR_NAME, 'hang.marker');
            await writeFile(join(home, 'probe.ts'), HANG_PROBE, { mode: 0o600 });
            seedHomePatch(
              home,
              `- insert:\n    - id: probe\n      name: './probe.ts'\n      config:\n        marker: ${marker}\n`,
            );
          },
          ['--composition', COMPOSITION!],
          { liveBaseUrl: model.baseURL, serveArgs: NATIVE },
        );
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const killed = warm[0]!;
        const compositions = childrenRunning(supervisor, 'nexus-composition');
        expect(compositions).toHaveLength(WARM);

        const downlink = new AbortController();
        await client.openEvents(THREAD, { signal: downlink.signal });
        await client.runStart(THREAD, '暗號是藍鯨，然後呼叫 hang');
        // 檔出現就是工具本體已經開始跑。沒出現先看葉子的 stderr（工具有沒有載入、模型有沒有叫它、會不會停在核准閘門）。
        try {
          await expect.poll(() => existsSync(marker), { timeout: 60_000 }).toBe(true);
        } catch (error: unknown) {
          throw new Error('60 秒內工具沒開始跑', { cause: error });
        }
        // 刪掉它：之後再出現就是續接把工具重跑了。
        rmSync(marker);

        // 前台收到 `down` 會了結這條 thread 所有在等的 `ensure`，所以下一句要等前台處理過舊葉子的 `down`。
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([THREAD]);
        expect(signalPid(killed, 'SIGKILL')).toBe(true);
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);

        const record = auditOf(running.home, killed);
        expect(record).toMatchObject({
          role: 'conversation',
          thread: THREAD,
          cause: 'crash',
          exit_code: null,
          signal: 9,
        });
        const bridge = `c${String(record?.pair)}.p.sock`;
        downlink.abort();

        expect(replies(await turn(client, THREAD, '剛才的暗號是什麼'))).toEqual(['第 1 次回覆']);
        // `tool/call` 落了盤，續接補的是「結果不明」，不是「沒開始」。
        const messages = messagesFor(model, '剛才的暗號是什麼');
        expect(messages.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
          'user',
        ]);
        expect(textOf(messages[0]!)).toContain('暗號是藍鯨');
        const calls = messages[1]!.tool_calls as { function: { name: string } }[] | undefined;
        expect(calls?.map((call) => call.function.name)).toEqual(['hang']);
        expect(textOf(messages[2]!)).toContain(TOOL_OUTCOME_UNKNOWN_TEXT);
        expect(textOf(messages[2]!)).not.toContain(TOOL_NOT_STARTED_TEXT);
        expect(textOf(messages[3]!)).toContain('剛才的暗號是什麼');
        expect(existsSync(marker)).toBe(false);

        expect(
          childrenRunning(supervisor, 'conversation-process').filter((pid) =>
            argvOf(pid).some((arg) => arg.endsWith(`/${bridge}`)),
          ),
        ).toHaveLength(1);
        for (const pid of compositions) {
          expect(auditOf(running.home, pid)).toBeUndefined();
        }
        expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(
          expect.arrayContaining(compositions),
        );
      },
      240_000,
    );
  },
);

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：組合行程寫會話日誌（#2571）',
  () => {
    const projectDir = (running: Running): string =>
      join(
        harnessSessionsDir({ [HARNESS_HOME_ENV]: running.home }),
        projectKey(dirname(dirname(running.home))),
      );

    const openFiles = (pid: number): string[] =>
      readdirSync(`/proc/${String(pid)}/fd`).flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/${String(pid)}/fd/${fd}`)];
        } catch {
          return [];
        }
      });

    const eventsOf = async (running: Running, thread: string) => {
      const store = openJsonlSessionStore({ directory: projectDir(running) });
      return (await store.open(thread, 'read')).read();
    };

    it('寫鎖握在組合行程手上，TS 這一側拿不到；整台重啟後接著寫、seq 接續', async () => {
      const first = await start([{ content: '第一輪。' }], '', undefined, [], {
        composition: true,
      });
      const supervisor = first.pid;
      const client = await clientOf(await first.loginUrl(1));
      expect(replies(await turn(client, 'thread-log', '你好'))).toEqual(['第一輪。']);

      const paths = sessionPathsIn(projectDir(first), 'thread-log');
      await vi.waitFor(async () => {
        expect((await eventsOf(first, 'thread-log')).map((e) => e.type)).toContain('turn/end');
      });
      const lock = join(paths.sessionDirectory, 'session.lock');
      const holding = (entry: string) =>
        childrenRunning(supervisor, entry).filter((pid) => openFiles(pid).includes(lock));
      expect(holding('nexus-composition')).toHaveLength(1);
      expect(holding('conversation-process')).toEqual([]);
      await expect(
        openJsonlSessionStore({ directory: projectDir(first) }).resume('thread-log'),
      ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
      const before = await eventsOf(first, 'thread-log');

      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));
      const second = await start([{ content: '第二輪。' }], '', undefined, [], {
        composition: true,
        dir: dirname(dirname(first.home)),
      });
      const again = await clientOf(await second.loginUrl(1));
      await turn(again, 'thread-log', '再來');

      await vi.waitFor(async () => {
        const events = await eventsOf(second, 'thread-log');
        expect(events.filter((e) => e.type === 'turn/end')).toHaveLength(2);
        expect(events.map((e) => e.seq)).toEqual(events.map((_, index) => index));
        expect(events.slice(0, before.length)).toEqual(before);
      });
      expect(second.log()).not.toContain('會話日誌寫入被拒');
    }, 240_000);

    it('TS 這一側先握著寫鎖：組合行程開不了，不寫任何位元組', async () => {
      const running = await start([{ content: '寫不進去的回覆。' }], '', undefined, [], {
        composition: true,
      });
      const paths = sessionPathsIn(projectDir(running), 'thread-held');
      await mkdir(paths.sessionDirectory, { recursive: true, mode: 0o700 });
      const lease = await acquireSessionLease(
        join(paths.sessionDirectory, 'session.lock'),
        'thread-held',
      );
      expect(lease).toHaveProperty('release');
      onTestFinished(async () => {
        if ('release' in lease) await lease.release();
      });
      const client = await clientOf(await running.loginUrl(1));

      await client.openEvents('thread-held');
      await client.runStart('thread-held', '你好').catch(() => undefined);

      await vi.waitFor(() => {
        expect(running.log()).toContain('寫租約在別的行程手上');
      }, 30_000);
      expect(existsSync(paths.log)).toBe(false);
    }, 240_000);
  },
);

describe.skipIf(COMPOSITION === undefined)(
  '真的組合行程寫會話日誌（#2571）：這個測試自己當監督行程與葉子',
  () => {
    async function pairWithComposition() {
      const dir = temps.tempDir('ncl-');
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(join(dir, 'leaf.sock'), resolve));
      const child = spawn(
        COMPOSITION!,
        [
          '--session-log-root',
          join(dir, 'logs'),
          '--socket',
          join(dir, 'front.sock'),
          '--pair-socket',
          join(dir, 'pair.sock'),
          '--leaf-socket',
          join(dir, 'leaf.sock'),
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      children.push(child);
      child.stdout.resume();
      child.stdin.write(
        frame(
          encodeConversationCommand({
            type: 'hello',
            version: PROTOCOL_VERSION,
            token: 'token',
            modelRequests: 0,
          }),
        ),
      );
      child.stdin.write(frame(encodeConversationCommand({ type: 'leaf', pid: process.pid })));
      const client = await PairClient.connect({
        socketPath: join(dir, 'pair.sock'),
        startupDeadlineMs: 20_000,
        register: { tools: [], hooks: [] },
        methods: { [PAIR_ATTACH_METHOD]: () => Promise.resolve({}) },
      });
      onTestFinished(() => {
        client.close();
        listener.close();
      });
      const link = createSessionLogLink();
      link.connect(client);
      const project = join(dir, 'logs', 'project');
      const local = () => openJsonlSessionStore({ directory: project, warn: () => {} });
      const composed = createCompositionSessionStore(local(), link);
      return { dir, link, project, local, composed, pid: child.pid! };
    }

    const headerOf = (id: string): StoredSessionHeader => ({
      version: SESSION_LOG_FORMAT_VERSION,
      id,
      createdAt: 1,
      cwd: '/tmp',
    });
    const event = (seq: number, type: string, data: unknown = {}) =>
      ({ type, seq, time: 1, data }) as unknown as SessionEvent;
    const batches = [
      [event(0, 'turn/start'), event(1, 'model/usage', { text: '中文 𠮷 "quote"' })],
      [event(2, 'model/usage', { text: 'x'.repeat(1_500_000) })],
      [event(3, 'turn/end')],
    ];

    it('落盤的位元組和 TS 自己寫的一模一樣；寫鎖兩邊互斥，關掉才換手', async () => {
      const { dir, local, composed, project } = await pairWithComposition();
      const stored = composed.create(headerOf('thread-bytes'));
      const reference = openJsonlSessionStore({ directory: join(dir, 'ts', 'project') });
      const expected = reference.create(headerOf('thread-bytes'));
      for (const batch of batches) {
        await stored.append(batch);
        await expected.append(batch);
      }
      await stored.flush();
      await expected.close();

      const written = sessionPathsIn(project, 'thread-bytes');
      const ts = sessionPathsIn(reference.directory, 'thread-bytes');
      expect((await readFile(written.log)).equals(await readFile(ts.log))).toBe(true);
      expect(await readFile(written.tombstone, 'utf8')).toBe(await readFile(ts.tombstone, 'utf8'));
      await expect(local().resume('thread-bytes')).rejects.toBeInstanceOf(SessionAlreadyOwnedError);

      await stored.close();
      const resumed = await local().resume('thread-bytes');
      expect(resumed.events).toHaveLength(4);
      await resumed.stored.close();
    }, 60_000);

    it('續接要補收尾、尾巴撕裂：組合行程接著寫，seq 接續；TS 握著鎖時它寫不下去', async () => {
      const { local, composed, project } = await pairWithComposition();
      const first = local().create(headerOf('thread-torn'));
      await first.append([event(0, 'turn/start'), event(1, 'model/usage')]);
      await first.close();
      const { log } = sessionPathsIn(project, 'thread-torn');
      await writeFile(log, `${await readFile(log, 'utf8')}{撕裂`);

      const resumed = await resumeClosingInterruptedTurn(composed, 'thread-torn');
      await resumed.stored.flush();
      await resumed.stored.close();

      const again = await local().resume('thread-torn');
      expect(again.events).toEqual(resumed.events);
      const paths = sessionPathsIn(project, 'thread-held');
      await mkdir(paths.sessionDirectory, { recursive: true, mode: 0o700 });
      const lease = await acquireSessionLease(
        join(paths.sessionDirectory, 'session.lock'),
        'thread-held',
      );
      const held = composed.create(headerOf('thread-held'));
      await held.append([event(0, 'turn/start')]);
      await expect(held.flush()).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
      expect(existsSync(paths.log)).toBe(false);
      if ('release' in lease) await lease.release();
      await held.flush();
      expect(await readFile(paths.log, 'utf8')).toContain('"turn/start"');
      await held.close();
      await again.stored.close();
    }, 60_000);

    it('append 到落盤確認的延遲：#3566 的量具，TS 寫對組合行程寫（只印數字）', async () => {
      const { local, link, pid } = await pairWithComposition();
      let ack: Promise<unknown> = Promise.resolve();
      const watched = {
        async send(...call: Parameters<typeof link.send>) {
          const sent = await link.send(...call);
          if (call[0] === 'log_append') ack = sent.reply;
          return sent;
        },
      };
      const workload = { steps: 10, eventsPerBurst: 8, payloadBytes: 1024, gapMs: 2, idleMs: 40 };
      for (let run = 1; run <= 3; run += 1) {
        const before = await measureDurability({ store: local(), workload });
        const after = await measureDurability({
          store: createCompositionSessionStore(local(), watched),
          workload,
          windowMs: 0,
          durable: () => ack,
        });
        for (const [label, result] of [
          ['TS 寫', before],
          ['組合行程寫', after],
        ] as const) {
          expect(result.unconfirmed).toBe(0);
          const { appendToDurableMs: a, barrierWaitMs: b } = result;
          console.log(
            `[#2571 量測] run ${String(run)} ${label}：append→落盤 p50 ${a.p50.toFixed(2)} ms、` +
              `p99 ${a.p99.toFixed(2)} ms；屏障 p50 ${b.p50.toFixed(2)} ms、p99 ${b.p99.toFixed(2)} ms；` +
              `${String(result.batches)} 批`,
          );
        }
      }
      const status = `/proc/${String(pid)}/status`;
      if (existsSync(status)) {
        const rss = /VmRSS:\s*(\d+ kB)/u.exec(readFileSync(status, 'utf8'))?.[1];
        console.log(`[#2571 量測] 量完之後組合行程 VmRSS ${String(rss)}`);
      }
    }, 120_000);
  },
);
