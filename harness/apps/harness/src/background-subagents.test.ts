/**
 * 背景子代理的拉起載體。
 *
 * 兩層：
 *
 * - **假 agent**：排程（各自串行、彼此並行）、`configurable` 只有明確的鍵、載體的環境不跟呼叫端走、日誌上的輪次、
 *   `enter` 的接法、錯誤邊界。這些不需要模型。
 * - **真組裝＋假模型**：第二輪看得到第一輪、root 按停止背景照跑完、工具本體拋錯不漏 rejection（v3 串流的孤兒 promise）。
 *   探針 `subagent-background-probe.test.ts` 量過的那幾條，這裡翻成對產品出口的正面驗收。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { LLM_FAILURE_FALLBACK_MESSAGE, dropToolCalls } from '@nexus/core';
import type { PluginEntry } from '@nexus/core';
import {
  BACKGROUND_SESSION_CONFIG_KEY,
  RUN_STOP_CONFIG_KEY,
  SessionRegistry,
  STEP_INBOX_CONFIG_KEY,
  TURN_CANCEL_CONFIG_KEY,
  fromLoggedMessage,
  stepInboxOf,
  toLoggedMessage,
} from '@nexus/core';
import type { SessionLog, StepInbox } from '@nexus/core';
import { SandboxModeController } from '@nexus/plugin-sandbox-policy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { PrunedMemorySaver } from './pruned-memory-saver.js';
import { createNexusAgent } from './agent-factory.js';
import {
  BackgroundSubagentError,
  BackgroundSubagentHost,
  type BackgroundSubagentStatus,
  backgroundRefusalInfo,
  maxTurnsSettlementSummary,
  settlementSummary,
  withReturnGuidance,
} from './background-subagents.js';
import type {
  BackgroundAgent,
  BackgroundAgentMessage,
  BackgroundSettlement,
} from './background-subagents.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';
import { fakeBackgroundAgent } from './fake-agent.fixture.js';
import { gate } from './fixtures.js';
import { TURN_TIMEOUT_REASON } from './settings/turn-timeout.js';
import type { TurnClock } from './turn-clock.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const OVERLOADED = 'Service temporarily overloaded';

let unhandled: unknown[] = [];
const recordUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', recordUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', recordUnhandled);
});

/** 未處理的 rejection 在 microtask 排空之後才報，等一拍再數。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const types = (log: { readonly events: readonly { readonly type: string }[] }) =>
  log.events.map((event) => event.type).filter((type) => type.startsWith('turn/'));

// ───────────────────────────── 假 agent ─────────────────────────────

describe('載體本身（假 agent）', () => {
  const als = new AsyncLocalStorage<{ readonly from: string }>();

  /** 假 agent：記下每一輪的 configurable 與當下的 ALS，再交給腳本。 */
  function fakeAgent(script: (text: string) => Promise<void> | void = () => undefined) {
    const seen: { configurable: Record<string, unknown>; store: unknown; text: string }[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents(input, config) {
        const text = String(
          (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
        );
        seen.push({ configurable: { ...config.configurable }, store: als.getStore(), text });
        await script(text);
        return (async function* () {})() as never;
      },
    });
    return { agent, seen };
  }

  function make(agentFor: (subagent: string) => BackgroundAgent, maxActive?: number) {
    const sessions = new SessionRegistry('root-1');
    const host = new BackgroundSubagentHost({
      sessions,
      compile: agentFor,
      ...(maxActive !== undefined && { maxActive }),
    });
    return { sessions, host };
  }

  it('configurable 只有明確的鍵：thread_id 是子代理自己的日誌 id，加上身分鍵，沒有 root 的中止訊號', async () => {
    const { agent, seen } = fakeAgent();
    const { host } = make(() => agent);
    expect(await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' })).toEqual({
      ok: true,
    });
    expect(seen[0]?.configurable).toEqual({
      thread_id: 'root-1/bg-1',
      [BACKGROUND_SESSION_CONFIG_KEY]: 'bg-1',
      // 這一輪自己的中止訊號（`interrupt` 舉的那個），不是 root 的。
      [TURN_CANCEL_CONFIG_KEY]: expect.any(AbortSignal),
      // 這一輪自己的插話收件匣，不是 root 的。
      [STEP_INBOX_CONFIG_KEY]: { claim: expect.any(Function), finish: expect.any(Function) },
      // 這一輪撞上 `maxTurns` 時 native agent 叫它；langgraph 不讀。
      [RUN_STOP_CONFIG_KEY]: expect.any(Function),
    });
    await host.close();
  });

  it('每一輪開跑前先收回這條 thread 停在等待點的 run（native 的 run 停著就開不了下一次）', async () => {
    const calls: string[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents(_input, config) {
        calls.push(`stream:${String(config.configurable['thread_id'])}`);
        return (async function* () {})() as never;
      },
      discardSuspended(config) {
        calls.push(`discard:${config.configurable.thread_id}`);
      },
    });
    const { host } = make(() => agent);
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' });
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第二句' });
    expect(calls).toEqual([
      'discard:root-1/bg-1',
      'stream:root-1/bg-1',
      'discard:root-1/bg-1',
      'stream:root-1/bg-1',
    ]);
    await host.close();
  });

  it('載體的環境不跟呼叫端走：在別人的 ALS 環境裡 submit，被拉起的那一輪看不到它', async () => {
    const { agent, seen } = fakeAgent();
    const { host } = make(() => agent);
    await als.run({ from: 'root 的工具呼叫' }, () =>
      host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' }),
    );
    expect(seen[0]?.store).toBeUndefined();
    await host.close();
  });

  it('對照組：載體若是在別人的環境裡建的，環境就漏進每一輪——所以它必須在組裝點建', async () => {
    const { agent, seen } = fakeAgent();
    const built = als.run({ from: '建構時的環境' }, () => make(() => agent));
    await built.host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' });
    expect(seen[0]?.store).toEqual({ from: '建構時的環境' });
    await built.host.close();
  });

  it('日誌：輪次成對寫在子代理自己的日誌，root 的日誌沒有', async () => {
    const { agent } = fakeAgent();
    const { host, sessions } = make(() => agent);
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' });
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第二句' });
    const log = sessions.get({ kind: 'subagent', runId: 'bg-1' });
    expect(log?.sessionId).toBe('root-1/bg-1');
    expect(types(log!)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end']);
    expect(
      log!.events.filter((event) => event.type === 'turn/start').map((event) => event.data),
    ).toEqual([
      { kind: 'message', text: '第一句' },
      { kind: 'message', text: '第二句' },
    ]);
    expect(types(sessions.root)).toEqual([]);
    await host.close();
  });

  it('同一個背景子代理一次一輪、後到的排隊；不同的彼此並行', async () => {
    const holdA = gate();
    const started: string[] = [];
    const { agent } = fakeAgent(async (text) => {
      started.push(text);
      if (text === 'A1') await holdA.opened;
    });
    const { host } = make(() => agent);
    const a1 = host.submit({ runId: 'a', subagent: 'worker', text: 'A1' });
    const a2 = host.submit({ runId: 'a', subagent: 'worker', text: 'A2' });
    const b1 = host.submit({ runId: 'b', subagent: 'worker', text: 'B1' });
    await b1;
    // a 的第一輪還卡著：b 已經跑完，a 的第二輪還沒開始。
    expect(started).toEqual(['A1', 'B1']);
    holdA.open();
    await Promise.all([a1, a2]);
    expect(started).toEqual(['A1', 'B1', 'A2']);
    await host.close();
  });

  it('串流拋錯與迭代中途拋錯都記成 turn/failed，下場是回傳值、不 reject、不漏 rejection', async () => {
    const midStream = fakeBackgroundAgent({
      async streamEvents() {
        return (async function* () {
          yield 1;
          throw new Error('串流中途炸了');
        })() as never;
      },
    });
    const atOpen = fakeBackgroundAgent({
      streamEvents: () => Promise.reject(new Error(OVERLOADED)),
    });
    const { host, sessions } = make((name) => (name === 'mid' ? midStream : atOpen));
    expect(await host.submit({ runId: 'm', subagent: 'mid', text: '句' })).toEqual({
      ok: false,
      error: '串流中途炸了',
    });
    expect(await host.submit({ runId: 'o', subagent: 'open', text: '句' })).toEqual({
      ok: false,
      error: OVERLOADED,
    });
    const failed = (runId: string) =>
      sessions
        .get({ kind: 'subagent', runId })!
        .events.filter((event) => event.type === 'turn/failed')
        .map((event) => event.data);
    // 不是供應商的錯（沒有狀態、不是連線錯）：分類碼是 `UNKNOWN`，不是 `TRANSPORT`。
    expect(failed('m')).toEqual([
      { message: '串流中途炸了', error: { message: '串流中途炸了', code: 'UNKNOWN' } },
    ]);
    expect(failed('o')).toEqual([
      { message: OVERLOADED, error: { message: OVERLOADED, code: 'UNKNOWN' } },
    ]);
    // 失敗的一輪不會卡住同一個子代理的下一輪。
    expect(await host.submit({ runId: 'o', subagent: 'open', text: '再一句' })).toMatchObject({
      ok: false,
    });
    await settle();
    expect(unhandled.map(String)).toEqual([]);
    await host.close();
  });

  it('拋出來的值 toString 會拋錯：turn/failed 照樣寫成（固定字、兩處同一句），下場仍是回傳值（#1557）', async () => {
    const hostile = {
      toString(): string {
        throw new Error('toString 拋錯');
      },
    };
    const agent = fakeBackgroundAgent({ streamEvents: () => Promise.reject(hostile) });
    const { host, sessions } = make(() => agent);
    const result = await host.submit({ runId: 'h', subagent: 'open', text: '句' });
    expect(result.ok).toBe(false);
    const failed = sessions
      .get({ kind: 'subagent', runId: 'h' })!
      .events.filter((event) => event.type === 'turn/failed')
      .map((event) => event.data);
    expect(failed).toEqual([
      {
        message: LLM_FAILURE_FALLBACK_MESSAGE,
        error: { message: LLM_FAILURE_FALLBACK_MESSAGE, code: 'UNKNOWN' },
      },
    ]);
    await settle();
    expect(unhandled.map(String)).toEqual([]);
    await host.close();
  });

  it('子代理的 turn/failed 通知外面（#1536）：帶 run id、日誌第幾筆、失敗碼與請求編號；回呼拋錯只 warn、不改下場', async () => {
    const failing = fakeBackgroundAgent({
      streamEvents: () =>
        Promise.reject(
          Object.assign(new Error('Bad gateway'), {
            status: 502,
            headers: new Headers({ 'x-request-id': 'gw-sub' }),
          }),
        ),
    });
    const reports: unknown[] = [];
    const warnings: string[] = [];
    let throwing = false;
    const sessions = new SessionRegistry('root-1');
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => failing,
      onTurnFailed: (report) => {
        reports.push(report);
        if (throwing) throw new Error('回呼炸了');
      },
      warn: (message) => void warnings.push(message),
    });
    expect(await host.submit({ runId: 'bg-1', subagent: 'worker', text: '句' })).toEqual({
      ok: false,
      error: 'Bad gateway',
    });
    const log = sessions.get({ kind: 'subagent', runId: 'bg-1' })!;
    const failedAt = log.events.findIndex((event) => event.type === 'turn/failed');
    expect(reports).toEqual([
      {
        runId: 'bg-1',
        // 這一筆的 seq 在子代理自己那份日誌：id 是 `<主對話>/<runId>`，不是 root 那份。
        sessionId: 'root-1/bg-1',
        seq: log.events[failedAt]!.seq,
        code: 'SERVER',
        status: 502,
        requestId: 'gw-sub',
      },
    ]);

    throwing = true;
    expect(await host.submit({ runId: 'bg-1', subagent: 'worker', text: '再一句' })).toEqual({
      ok: false,
      error: 'Bad gateway',
    });
    expect(reports).toHaveLength(2);
    expect(warnings.join('\n')).toContain('回呼炸了');
    expect(log.events.filter((event) => event.type === 'turn/failed')).toHaveLength(2);
    await host.close();
  });

  it('編圖失敗（例如 profile 會動子代理的組成）也是這一輪的失敗，不往外拋', async () => {
    const { host, sessions } = make(() => {
      throw new Error('這個模型的 harness profile 會動子代理的組成');
    });
    expect(await host.submit({ runId: 'bg-1', subagent: 'worker', text: '句' })).toEqual({
      ok: false,
      error: '這個模型的 harness profile 會動子代理的組成',
    });
    expect(types(sessions.get({ kind: 'subagent', runId: 'bg-1' })!)).toEqual([
      'turn/start',
      'turn/failed',
    ]);
    await host.close();
  });

  it('enter 拿到的是這個子代理自己的日誌，整輪在它裡面跑；它拋錯就是這一輪失敗、圖沒被叫', async () => {
    const { agent, seen } = fakeAgent();
    const entered: string[] = [];
    const sessions = new SessionRegistry('root-1');
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      enter: (log, run) => {
        entered.push(log.sessionId);
        if (log.sessionId.endsWith('/refused')) throw new Error('日誌上沒有委派那一格');
        return als.run({ from: 'enter' }, run);
      },
    });
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '句' });
    expect(seen[0]?.store).toEqual({ from: 'enter' });
    expect(await host.submit({ runId: 'refused', subagent: 'worker', text: '句' })).toEqual({
      ok: false,
      error: '日誌上沒有委派那一格',
    });
    expect(entered).toEqual(['root-1/bg-1', 'root-1/refused']);
    expect(seen).toHaveLength(1);
    await host.close();
  });

  it('接上沙箱控制器的 delegateFromLog：被叫醒的那一輪讀到委派那一格，root 之後放寬也不變', async () => {
    const controller = new SandboxModeController('workspace-write');
    const sessions = new SessionRegistry('root-1');
    const modes: string[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents() {
        modes.push(controller.current);
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      enter: (log, run) => controller.delegateFromLog(log, run),
    });
    // 委派那一刻由沙箱 plugin 記進子代理日誌；這裡直接寫。
    sessions
      .open({ kind: 'subagent', runId: 'bg-1' })
      .append('sandbox/mode', { mode: 'read-only', source: 'delegation' });
    controller.switchTo('workspace-write');
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第一句' });
    controller.switchTo('danger-full-access');
    await host.submit({ runId: 'bg-1', subagent: 'worker', text: '第二句' });
    expect(modes).toEqual(['read-only', 'read-only']);
    await host.close();
  });

  it('start：同步回編號並開好日誌（收件匣接受那一刻），編號不重複；編不出圖當場拋、不留日誌', async () => {
    const { agent } = fakeAgent();
    const { host, sessions } = make((name) => {
      if (name === 'missing') throw new Error('沒有 "missing" 這個子代理');
      return agent;
    });
    const first = host.start({ subagent: 'worker', text: '句' });
    // 同步：回來的當下日誌已經在，不必等迴圈。
    expect(first.runId).toMatch(/^bg-[0-9a-f]{12}$/);
    expect(sessions.get({ kind: 'subagent', runId: first.runId })).toBeDefined();
    const second = host.start({ subagent: 'worker', text: '句' });
    expect(second.runId).not.toBe(first.runId);
    expect(() => host.start({ subagent: 'missing', text: '句' })).toThrow('沒有 "missing"');
    expect(sessions.list()).toHaveLength(3); // root＋兩個
    expect(await first.outcome).toEqual({ ok: true });
    expect(await second.outcome).toEqual({ ok: true });
    await host.close();
    expect(() => host.start({ subagent: 'worker', text: '句' })).toThrow('已經關閉');
  });

  /**
   * 目錄寫不進去就派出失敗。
   * 剛准入的那一輪撤回：不跑、不佔名額、不出現在現況裡；錯原樣往外拋，由工具本體那層翻成父代理的錯誤結果。
   */
  it('start 帶 callId、目錄寫不進去：原錯往外拋，那一輪撤回（不跑、不佔名額、不在現況）', async () => {
    const { agent, seen } = fakeAgent();
    const { host, sessions } = make(() => agent, 1);
    const boom = new Error('寫不進去');
    const real = sessions.root.append.bind(sessions.root);
    const append = vi.spyOn(sessions.root, 'append').mockImplementation(((
      type: never,
      data: never,
      options: never,
    ) => {
      if (type === 'subagent/catalog') throw boom;
      return real(type, data, options);
    }) as typeof sessions.root.append);

    expect(() => host.start({ subagent: 'worker', text: '第一句', callId: 'c1' })).toThrow(boom);
    // 讓 runner 有機會領：撤回之後佇列裡沒有它。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual([]);
    expect(host.statuses()).toEqual([]);
    expect(host.hasRunning()).toBe(false);

    // 名額還在：上限 1，下一次派出照樣接受。
    append.mockRestore();
    const next = host.start({ subagent: 'worker', text: '第二次', callId: 'c2' });
    expect(await next.outcome).toEqual({ ok: true });
    expect(seen.map((each) => each.text)).toEqual(['第二次']);
    await host.close();
  });

  it('start 帶 callId：接受之後在 root 記一顆目錄；被拒（名額滿、編不出圖、已關閉）與沒帶 callId 都不記', async () => {
    const hold = gate();
    const { agent } = fakeAgent(async (text) => (text === '佔位' ? hold.opened : undefined));
    const { host, sessions } = make((name) => {
      if (name === 'missing') throw new Error('沒有 "missing" 這個子代理');
      return agent;
    }, 1);
    const catalogs = () =>
      sessions.root.events
        .filter((event) => event.type === 'subagent/catalog')
        .map((event) => event.data);

    const accepted = host.start({ subagent: 'worker', text: '佔位', callId: 'c1' });
    expect(catalogs()).toEqual([
      {
        childId: sessions.get({ kind: 'subagent', runId: accepted.runId })!.sessionId,
        callId: 'c1',
        mode: 'continuable',
      },
    ]);
    expect(() => host.start({ subagent: 'worker', text: '滿了', callId: 'c2' })).toThrow(
      BackgroundSubagentError,
    );
    hold.open();
    await accepted.outcome;
    // 名額空出來之後才走得到編圖那一步（上限先擋）。
    expect(() => host.start({ subagent: 'missing', text: '句', callId: 'c3' })).toThrow(
      '沒有 "missing"',
    );
    const untagged = host.start({ subagent: 'worker', text: '句' });
    await untagged.outcome;
    await host.close();
    expect(() => host.start({ subagent: 'worker', text: '句', callId: 'c4' })).toThrow('已經關閉');
    expect(catalogs().map((data) => data.callId)).toEqual(['c1']);
  });

  it('list：依派出先後列出每一個，跑著的是 running、其餘 inactive；別的 host 的不在裡面', async () => {
    const hold = gate();
    const { agent } = fakeAgent(async (text) => (text === '慢' ? hold.opened : undefined));
    const mine = make((name) => (name === 'other' ? fakeAgent().agent : agent));
    const theirs = make(() => agent);
    expect(mine.host.list()).toEqual([]);
    const slow = mine.host.start({ subagent: 'worker', text: '慢' });
    const quick = mine.host.start({ subagent: 'other', text: '快' });
    theirs.host.start({ subagent: 'worker', text: '別人的' });
    await quick.outcome;
    expect(mine.host.list()).toEqual([
      { runId: slow.runId, label: 'worker', status: 'running' },
      { runId: quick.runId, label: 'other', status: 'inactive' },
    ]);
    hold.open();
    await slow.outcome;
    expect(mine.host.list().map((row) => row.status)).toEqual(['inactive', 'inactive']);
    await Promise.all([mine.host.close(), theirs.host.close()]);
  });

  describe('interrupt（#838）', () => {
    /** 假 agent：腳本拿到這一輪的中止訊號，可以等它舉起來再收。 */
    function abortable(script: (text: string, signal: AbortSignal) => Promise<void> | void) {
      const agent = fakeBackgroundAgent({
        async streamEvents(input, config) {
          const text = String(
            (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
          );
          const signal = config.configurable?.[TURN_CANCEL_CONFIG_KEY] as AbortSignal;
          await script(text, signal);
          return (async function* () {})() as never;
        },
      });
      return agent;
    }
    const waitAbort = (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });

    it('每一輪自己的中止訊號進 configurable；只舉那一輪的，收成 aborted/parent，不是 turn/failed', async () => {
      const entered = gate();
      const agent = abortable(async (text, signal) => {
        if (text === '慢') {
          entered.open();
          await waitAbort(signal);
        }
      });
      const { host, sessions } = make(() => agent);
      const slow = host.start({ subagent: 'worker', text: '慢' });
      const other = host.start({ subagent: 'worker', text: '快' });
      await entered.opened;
      expect(host.interrupt(slow.runId)).toBe(true);
      expect(await slow.outcome).toEqual({ ok: true });
      expect(await other.outcome).toEqual({ ok: true });
      const slowLog = sessions.get({ kind: 'subagent', runId: slow.runId })!;
      expect(slowLog.events.find((event) => event.type === 'turn/end')?.data).toEqual({
        reason: { kind: 'aborted', cause: { kind: 'parent' } },
      });
      // 別的子代理那一輪不受影響。
      const otherLog = sessions.get({ kind: 'subagent', runId: other.runId })!;
      expect(otherLog.events.find((event) => event.type === 'turn/end')?.data).toEqual({});
      await host.close();
    });

    it('不存在的、已結算的編號：被接受的 no-op（回 false），什麼都沒發生', async () => {
      const { agent } = fakeAgent();
      const { host, sessions } = make(() => agent);
      expect(host.interrupt('bg-nobody')).toBe(false);
      const done = host.start({ subagent: 'worker', text: '句' });
      await done.outcome;
      expect(host.interrupt(done.runId)).toBe(false);
      const log = sessions.get({ kind: 'subagent', runId: done.runId })!;
      expect(types(log)).toEqual(['turn/start', 'turn/end']);
      expect(log.events.find((event) => event.type === 'turn/end')?.data).toEqual({});
      await host.close();
    });

    it('排著還沒領走的輪次不丟：中斷之後暫停，下一次 submit 才恢復（排在前面的先跑）', async () => {
      const entered = gate();
      const order: string[] = [];
      const agent = abortable(async (text, signal) => {
        order.push(text);
        if (text === 'A1') {
          entered.open();
          await waitAbort(signal);
        }
      });
      const { host } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: 'A1' });
      const queued = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      await entered.opened;
      host.interrupt(first.runId);
      await first.outcome;
      await settle();
      // 暫停：A2 沒有被丟，也沒有開跑。
      expect(order).toEqual(['A1']);
      const resumed = host.submit({ runId: first.runId, subagent: 'worker', text: 'A3' });
      expect(await queued).toEqual({ ok: true });
      expect(await resumed).toEqual({ ok: true });
      expect(order).toEqual(['A1', 'A2', 'A3']);
      await host.close();
    });

    it('派出了還沒起跑就中斷（#4065）：圖一次都沒叫、暫停；下一次 submit 才續，照原順序跑', async () => {
      const order: string[] = [];
      const agent = abortable((text) => void order.push(text));
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: 'A1' });
      expect(host.interrupt(first.runId)).toBe(true);
      expect(host.interrupt(first.runId)).toBe(false);
      await settle();
      expect(order).toEqual([]);
      expect(host.statuses()).toEqual([{ runId: first.runId, status: 'idle', pending: 1 }]);
      expect(host.hasRunning()).toBe(false);
      expect(types(sessions.get({ kind: 'subagent', runId: first.runId })!)).not.toContain(
        'turn/start',
      );
      const resumed = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      expect(await first.outcome).toEqual({ ok: true });
      expect(await resumed).toEqual({ ok: true });
      expect(order).toEqual(['A1', 'A2']);
      await host.close();
    });

    describe('暫停著的句數（#4372）', () => {
      /** `hold` 那一輪等到被中斷（或放行）才收；收下每一顆現況。 */
      function watched() {
        const entered = gate();
        const release = gate();
        const order: string[] = [];
        const published: (readonly BackgroundSubagentStatus[])[] = [];
        const agent = abortable(async (text, signal) => {
          order.push(text);
          if (order.length === 1) {
            entered.open();
            await Promise.race([waitAbort(signal), release.opened]);
          }
        });
        const sessions = new SessionRegistry('root-1');
        const host = new BackgroundSubagentHost({
          sessions,
          compile: () => agent,
          onStatus: (items) => published.push(items),
        });
        return { host, sessions, entered, release, order, published };
      }

      it('沒領走的插話（人的、主代理的）按停後算進 pending，收完才跟 idle 一起送；再送話就照順序跑、pending 消失', async () => {
        const { host, sessions, entered, order, published } = watched();
        const first = host.start({ subagent: 'worker', text: 'A1' });
        await entered.opened;
        host.control.sendFromUser(first.runId, '人的', undefined, 'id-human');
        void host.send({ runId: first.runId, message: '主代理的' });
        host.interrupt(first.runId);
        await first.outcome;
        await settle();
        expect(JSON.stringify(published.at(-1))).toBe(
          `[{"runId":"${first.runId}","status":"idle","pending":2,"pendingMessageIds":["id-human"]}]`,
        );
        expect(
          published.flat().filter((item) => item.status === 'running' && 'pending' in item),
        ).toEqual([]);
        await host.sendFromUser({ runId: first.runId, text: '再一句' });
        expect(order).toEqual(['A1', '人的', expect.stringContaining('主代理的'), '再一句']);
        expect(JSON.stringify(published.at(-1))).toBe(
          `[{"runId":"${first.runId}","status":"idle"}]`,
        );
        // 編號只在記憶體裡。
        const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
        expect(JSON.stringify(log.events)).not.toContain('id-human');
        await host.close();
      });

      it('X 暫停 → Y 喚醒它 → X 的工具跑著時說 Z、被 X 那一輪領走 → 按停：清單只有 Y', async () => {
        const aborted = gate();
        const entered = gate();
        const toolDone = gate();
        const claimed = gate();
        const published: (readonly BackgroundSubagentStatus[])[] = [];
        const agent = fakeBackgroundAgent({
          async streamEvents(input, config) {
            const text = String(
              (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
            );
            const signal = config.configurable?.[TURN_CANCEL_CONFIG_KEY] as AbortSignal;
            if (text === 'A1') {
              entered.open();
              await waitAbort(signal);
              aborted.open();
            } else {
              await toolDone.opened;
              await (config.configurable?.[STEP_INBOX_CONFIG_KEY] as StepInbox).claim();
              claimed.open();
              await waitAbort(signal);
            }
            return (async function* () {})() as never;
          },
        });
        const host = new BackgroundSubagentHost({
          sessions: new SessionRegistry('root-1'),
          compile: () => agent,
          onStatus: (items) => published.push(items),
        });
        const first = host.start({ subagent: 'worker', text: 'A1' });
        await entered.opened;
        host.control.sendFromUser(first.runId, 'X', undefined, 'id-x');
        host.interrupt(first.runId);
        await first.outcome;
        await settle();
        host.control.sendFromUser(first.runId, 'Y', undefined, 'id-y');
        await settle();
        host.control.sendFromUser(first.runId, 'Z', undefined, 'id-z');
        toolDone.open();
        await claimed.opened;
        host.interrupt(first.runId);
        await settle();
        expect(published.at(-1)).toEqual([
          { runId: first.runId, status: 'idle', pending: 1, pendingMessageIds: ['id-y'] },
        ]);
        await host.close();
      });

      it('兩個子代理只有一個有暫停的話：另一個的現況只有 runId 與 status', async () => {
        const { host, entered, release, published } = watched();
        const first = host.start({ subagent: 'worker', text: 'A1' });
        await entered.opened;
        host.control.sendFromUser(first.runId, '人的', undefined, 'id-human');
        host.interrupt(first.runId);
        await first.outcome;
        release.open();
        const other = host.start({ subagent: 'worker', text: 'B1' });
        await other.outcome;
        await settle();
        expect(published.at(-1)).toEqual([
          { runId: first.runId, status: 'idle', pending: 1, pendingMessageIds: ['id-human'] },
          { runId: other.runId, status: 'idle' },
        ]);
        await host.close();
      });

      it('沒有暫停的話：每一顆現況只有 runId 與 status', async () => {
        const { host, entered, release, published } = watched();
        const first = host.start({ subagent: 'worker', text: 'A1' });
        const next = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
        await entered.opened;
        release.open();
        await next;
        await settle();
        expect(published.flat().every((item) => !('pending' in item))).toBe(true);
        await host.close();
      });

      it('關閉時不帶：排著的會被丟掉，不會再跑', async () => {
        const { host, entered, published } = watched();
        const first = host.start({ subagent: 'worker', text: 'A1' });
        await entered.opened;
        // 插話在收尾時才退回佇列，那時已經關了：這是唯一會留到關閉後那一顆現況的排隊。
        host.control.sendFromUser(first.runId, 'A2');
        await host.close();
        expect(published.at(-1)).toEqual([{ runId: first.runId, status: 'idle' }]);
      });
    });

    it('暫停中就關閉：排著的輪次當作沒跑成交出去，close() 不會永遠等', async () => {
      const entered = gate();
      const agent = abortable(async (text, signal) => {
        if (text === 'A1') {
          entered.open();
          await waitAbort(signal);
        }
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: 'A1' });
      const queued = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      await entered.opened;
      host.interrupt(first.runId);
      await first.outcome;
      await host.close();
      expect(await queued).toMatchObject({ ok: false });
      expect(types(sessions.get({ kind: 'subagent', runId: first.runId })!)).toEqual([
        'turn/start',
        'turn/end',
      ]);
    });

    it('root 按停止（root 的訊號）不連帶：configurable 裡的中止訊號是這一輪自己的，不是別人的', async () => {
      const signals: AbortSignal[] = [];
      const agent = abortable((_text, signal) => void signals.push(signal));
      const { host } = make(() => agent);
      const root = new AbortController();
      await als.run({ from: 'root' }, () =>
        host.submit({ runId: 'bg-1', subagent: 'worker', text: '句' }),
      );
      root.abort();
      expect(signals[0]?.aborted).toBe(false);
      await host.close();
    });
  });

  describe('send（#839）', () => {
    it('對閒著的子代理送話：開新的一輪，模型看到寄件人前綴，日誌是 agent-message（記寄件人）而不是 message', async () => {
      const { agent, seen } = fakeAgent();
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '第一句' });
      await first.outcome;
      expect(await host.send({ runId: first.runId, message: '再查一下 B' })).toEqual({ ok: true });
      expect(seen.map((row) => row.text)).toEqual([
        '第一句',
        'Agent root-1 sent a message: 再查一下 B',
      ]);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(
        log.events.filter((event) => event.type === 'turn/start').map((event) => event.data),
      ).toEqual([
        { kind: 'message', text: '第一句' },
        {
          kind: 'agent-message',
          text: 'Agent root-1 sent a message: 再查一下 B',
          senderSessionId: 'root-1',
        },
      ]);
      expect(types(log)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end']);
      await host.close();
    });

    it('第一輪還排著、迴圈還沒撿起來就送話：排在它後面成為下一輪（跑著的才插話，見下面 #858）', async () => {
      const hold = gate();
      const order: string[] = [];
      const { agent } = fakeAgent(async (text) => {
        order.push(text);
        if (text === '第一句') await hold.opened;
      });
      const { host } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '第一句' });
      const sent = host.send({ runId: first.runId, message: '補一句' });
      await settle();
      expect(order).toEqual(['第一句']);
      hold.open();
      expect(await sent).toEqual({ ok: true });
      expect(order).toEqual(['第一句', 'Agent root-1 sent a message: 補一句']);
      await host.close();
    });

    it('沒有這個編號、host 已關閉：同步拋並說明原因，不寫任何日誌', async () => {
      const { agent } = fakeAgent();
      const { host, sessions } = make(() => agent);
      expect(() => host.send({ runId: 'bg-nobody', message: '喂' })).toThrow('沒有編號 bg-nobody');
      expect(sessions.list()).toHaveLength(1);
      const first = host.start({ subagent: 'worker', text: '句' });
      await first.outcome;
      await host.close();
      expect(() => host.send({ runId: first.runId, message: '喂' })).toThrow('已經關閉');
    });

    it('被中斷後暫停的佇列：送話喚醒它，排在前面的輪次先跑（#838 的恢復路徑）', async () => {
      const entered = gate();
      const order: string[] = [];
      const agent = fakeBackgroundAgent({
        async streamEvents(input, config) {
          const text = String(
            (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
          );
          order.push(text);
          const signal = config.configurable?.[TURN_CANCEL_CONFIG_KEY] as AbortSignal;
          if (text === 'A1') {
            entered.open();
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          return (async function* () {})() as never;
        },
      });
      const { host } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: 'A1' });
      const queued = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      await entered.opened;
      host.interrupt(first.runId);
      await first.outcome;
      await settle();
      expect(order).toEqual(['A1']);
      const woke = host.send({ runId: first.runId, message: '接著做' });
      expect(await queued).toEqual({ ok: true });
      expect(await woke).toEqual({ ok: true });
      expect(order).toEqual(['A1', 'A2', 'Agent root-1 sent a message: 接著做']);
      await host.close();
    });

    it('已結算而名額滿了：同步拒絕（同並存上限）', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async (text) => (text === '佔位' ? hold.opened : undefined));
      const { host } = make(() => agent, 1);
      const settled = host.start({ subagent: 'worker', text: '先做完' });
      await settled.outcome;
      const holder = host.start({ subagent: 'worker', text: '佔位' });
      expect(() => host.send({ runId: settled.runId, message: '再來' })).toThrow('並存上限 1');
      hold.open();
      await holder.outcome;
      await host.close();
    });
  });

  describe('並存上限（#836）', () => {
    it('預設 8：第 9 個被拒絕、指名上限與現況，而且沒有編號、沒有日誌；前 8 個不受影響', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async () => hold.opened);
      const { host, sessions } = make(() => agent);
      const started = Array.from({ length: 8 }, () =>
        host.start({ subagent: 'worker', text: '句' }),
      );
      expect(() => host.start({ subagent: 'worker', text: '句' })).toThrow(
        '背景子代理已達並存上限 8（現在有 8 個在跑）',
      );
      expect(sessions.list()).toHaveLength(9); // root＋8
      hold.open();
      for (const one of started) expect(await one.outcome).toEqual({ ok: true });
      await host.close();
    });

    it('其中一個結算（跑完且沒有排著的輪次）就讓出名額；跑完之前不讓', async () => {
      const holds = [gate(), gate()];
      let n = 0;
      const { agent } = fakeAgent(async () => holds[n++]?.opened);
      const { host } = make(() => agent, 2);
      const first = host.start({ subagent: 'worker', text: 'A' });
      const second = host.start({ subagent: 'worker', text: 'B' });
      expect(() => host.start({ subagent: 'worker', text: 'C' })).toThrow('並存上限 2');
      holds[0]?.open();
      await first.outcome;
      const third = host.start({ subagent: 'worker', text: 'C' });
      expect(third.runId).not.toBe(first.runId);
      holds[1]?.open();
      await Promise.all([second.outcome, third.outcome]);
      await host.close();
    });

    it('已存活的再收一句話不佔新的一格（排在它後面的輪次），滿了也收得進去', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async () => hold.opened);
      const { host } = make(() => agent, 1);
      const only = host.start({ subagent: 'worker', text: '第一句' });
      const followUp = host.submit({ runId: only.runId, subagent: 'worker', text: '第二句' });
      hold.open();
      expect(await only.outcome).toEqual({ ok: true });
      expect(await followUp).toEqual({ ok: true });
      await host.close();
    });

    it('已結算的編號再收一句話要重新佔一格：滿了就被拒絕（不拋、不寫 turn/start）', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async (text) => (text === '佔位' ? hold.opened : undefined));
      const { host, sessions } = make(() => agent, 1);
      const settled = host.start({ subagent: 'worker', text: '先做完' });
      await settled.outcome;
      const holder = host.start({ subagent: 'worker', text: '佔位' });
      const refused = await host.submit({
        runId: settled.runId,
        subagent: 'worker',
        text: '再來',
      });
      expect(refused).toMatchObject({ ok: false });
      expect((refused as { error: string }).error).toContain('並存上限 1');
      const log = sessions.get({ kind: 'subagent', runId: settled.runId });
      expect(types(log!)).toEqual(['turn/start', 'turn/end']);
      hold.open();
      await holder.outcome;
      // 名額讓出來之後就收得進去。
      expect(await host.submit({ runId: settled.runId, subagent: 'worker', text: '再來' })).toEqual(
        { ok: true },
      );
      await host.close();
    });

    it('每個主對話各算各的：兩個 host（兩個 root）互不占用名額', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async () => hold.opened);
      const a = make(() => agent, 1);
      const b = make(() => agent, 1);
      const inA = a.host.start({ subagent: 'worker', text: '句' });
      const inB = b.host.start({ subagent: 'worker', text: '句' });
      expect(() => a.host.start({ subagent: 'worker', text: '句' })).toThrow('並存上限 1');
      hold.open();
      await Promise.all([inA.outcome, inB.outcome]);
      await Promise.all([a.host.close(), b.host.close()]);
    });

    it('上限要是 ≥ 1 的整數', () => {
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(() => make(() => fakeAgent().agent, bad)).toThrow('≥ 1 的整數');
      }
    });
  });

  describe('插話：send 給正在跑的子代理，下一步領走（#858）', () => {
    /** 這一輪交進圖裡的收件匣（假 agent 腳本用它扮演 middleware）。 */
    const inboxOf = (seen: { configurable: Record<string, unknown> }[]): StepInbox =>
      stepInboxOf({ configurable: seen.at(-1)!.configurable })!;
    const userMessages = (log: SessionLog) =>
      log.events.filter((event) => event.type === 'user/message');
    /** 迴圈撿起那一輪要一拍：`send` 要在它跑著的時候才插得進去。 */
    const running = async (seen: readonly unknown[]) => {
      while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    };

    it('跑著的一輪：話排進這一輪，領走時落子代理自己的日誌；不另開一輪，send 回的是這一輪的下場', async () => {
      const hold = gate();
      const claimed: string[][] = [];
      const { agent, seen } = fakeAgent(async () => {
        await hold.opened;
        claimed.push((await inboxOf(seen).claim()).map((message) => message.text));
        claimed.push((await inboxOf(seen).finish()).map((message) => message.text));
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      const outcome = host.send({ runId: first.runId, message: '先看 b.ts' });
      hold.open();
      expect(await outcome).toEqual({ ok: true });
      await first.outcome;

      const text = 'Agent root-1 sent a message: 先看 b.ts';
      expect(claimed).toEqual([[text], []]);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      // 只有一輪：插話不是下一輪。
      expect(types(log)).toEqual(['turn/start', 'turn/end']);
      const [logged] = userMessages(log);
      expect(logged?.data).toMatchObject({
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-1' },
      });
      expect(seen).toHaveLength(1);
      await host.close();
    });

    it('領走是同步的、整條一次領完，領完就空了（不重領）', async () => {
      const hold = gate();
      const { agent, seen } = fakeAgent(async () => hold.opened);
      const { host } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      void host.send({ runId: first.runId, message: 'A' });
      void host.send({ runId: first.runId, message: 'B' });
      const inbox = inboxOf(seen);
      const claim = inbox.claim();
      // 呼叫的那一刻已經領走：之後到的不在這一批。
      void host.send({ runId: first.runId, message: 'C' });
      expect((await claim).map((message) => message.text)).toEqual([
        'Agent root-1 sent a message: A',
        'Agent root-1 sent a message: B',
      ]);
      expect((await inbox.claim()).map((message) => message.text)).toEqual([
        'Agent root-1 sent a message: C',
      ]);
      expect(await inbox.claim()).toEqual([]);
      hold.open();
      await first.outcome;
      await host.close();
    });

    it('窗關了（圖收尾時問過最後一次、沒有東西）：之後的話排成下一輪，不掛在沒人領的收件匣上', async () => {
      const closedWindow = gate();
      const hold = gate();
      const { agent, seen } = fakeAgent(async (text) => {
        if (text.startsWith('Agent')) return;
        await inboxOf(seen).finish();
        closedWindow.open();
        await hold.opened;
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await closedWindow.opened;
      const followUp = host.send({ runId: first.runId, message: '收工之後的話' });
      hold.open();
      expect(await first.outcome).toEqual({ ok: true });
      expect(await followUp).toEqual({ ok: true });
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(types(log)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end']);
      expect(seen.map((each) => each.text)).toEqual([
        '開工',
        'Agent root-1 sent a message: 收工之後的話',
      ]);
      await host.close();
    });

    it('這一輪被中止了：領走的那一刻不領；之後 send 排成下一輪，前面沒領走的先跑', async () => {
      const hold = gate();
      const { agent, seen } = fakeAgent(async (text) => {
        if (text === '開工') await hold.opened;
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      void host.send({ runId: first.runId, message: '中止前的話' });
      expect(host.interrupt(first.runId)).toBe(true);
      // 中止之後的 claim / finish 不領，也不落日誌。
      const inbox = inboxOf(seen);
      expect(await inbox.claim()).toEqual([]);
      const after = host.send({ runId: first.runId, message: '中止後的話' });
      hold.open();
      await first.outcome;
      expect(await after).toEqual({ ok: true });
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(userMessages(log)).toHaveLength(0);
      // 沒領走的沒丟：退回成排著的輪次，排在後來的前面，來源記成 agent-message。
      expect(seen.map((each) => each.text)).toEqual([
        '開工',
        'Agent root-1 sent a message: 中止前的話',
        'Agent root-1 sent a message: 中止後的話',
      ]);
      const starts = log.events.filter((event) => event.type === 'turn/start');
      expect(starts.map((event) => event.data)).toEqual([
        { kind: 'message', text: '開工' },
        expect.objectContaining({ kind: 'agent-message', senderSessionId: 'root-1' }),
        expect.objectContaining({ kind: 'agent-message', senderSessionId: 'root-1' }),
      ]);
      await host.close();
    });

    it('這一輪沒走到領走就結束（例如出錯）：欠著的話退回成排著的輪次', async () => {
      const { agent, seen } = fakeAgent(async (text) => {
        if (text === '開工') {
          void hostRef.send({ runId: runIdRef, message: '欠著的話' });
          throw new Error('這一輪炸了');
        }
      });
      const { host, sessions } = make(() => agent);
      const hostRef = host;
      let runIdRef = '';
      const first = host.start({ subagent: 'worker', text: '開工' });
      runIdRef = first.runId;
      expect(await first.outcome).toMatchObject({ ok: false });
      await host.idle();
      expect(seen.map((each) => each.text)).toEqual([
        '開工',
        'Agent root-1 sent a message: 欠著的話',
      ]);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(types(log)).toEqual(['turn/start', 'turn/failed', 'turn/start', 'turn/end']);
      await host.close();
    });

    it('host 關閉時欠著的話不再開跑，也不讓 close 卡住', async () => {
      const hold = gate();
      const { agent, seen } = fakeAgent(async () => hold.opened);
      const { host } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      void host.send({ runId: first.runId, message: '來不及領的話' });
      const closing = host.close();
      hold.open();
      await closing;
      expect(await first.outcome).toEqual({ ok: true });
      expect(seen.map((each) => each.text)).toEqual(['開工']);
    });

    it('每一輪一份收件匣：上一輪的不會帶到下一輪，兩個子代理各一份', async () => {
      const { agent, seen } = fakeAgent();
      const { host } = make(() => agent);
      const a = host.start({ subagent: 'worker', text: 'A' });
      const b = host.start({ subagent: 'worker', text: 'B' });
      await Promise.all([a.outcome, b.outcome]);
      await host.submit({ runId: a.runId, subagent: 'worker', text: 'A2' });
      const handles = seen.map((each) => each.configurable[STEP_INBOX_CONFIG_KEY]);
      expect(new Set(handles).size).toBe(3);
      await host.close();
    });
  });

  it('同一個編號不能換子代理；關閉之後不收新的輪，但排著的與進行中的會收完', async () => {
    const hold = gate();
    const { agent } = fakeAgent(async () => hold.opened);
    const { host, sessions } = make(() => agent);
    const first = host.submit({ runId: 'bg-1', subagent: 'worker', text: '句' });
    expect(await host.submit({ runId: 'bg-1', subagent: 'other', text: '句' })).toMatchObject({
      ok: false,
    });
    const closing = host.close();
    expect(await host.submit({ runId: 'bg-2', subagent: 'worker', text: '句' })).toMatchObject({
      ok: false,
    });
    hold.open();
    expect(await first).toEqual({ ok: true });
    await closing;
    expect(types(sessions.get({ kind: 'subagent', runId: 'bg-1' })!)).toEqual([
      'turn/start',
      'turn/end',
    ]);
    // 被拒的沒有留下日誌。
    expect(sessions.get({ kind: 'subagent', runId: 'bg-2' })).toBeUndefined();
  });

  describe('人對單一子代理說話與單獨停（#865）', () => {
    const inboxOf = (seen: { configurable: Record<string, unknown> }[]): StepInbox =>
      stepInboxOf({ configurable: seen.at(-1)!.configurable })!;
    const running = async (seen: readonly unknown[]) => {
      while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    const starts = (log: SessionLog) =>
      log.events.filter((event) => event.type === 'turn/start').map((event) => event.data);

    it('閒著：開新的一輪，模型看到原文（沒有 Agent … sent a message 前綴），turn/start 是 message', async () => {
      const { agent, seen } = fakeAgent();
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await first.outcome;
      expect(await host.sendFromUser({ runId: first.runId, text: '改看 b.ts' })).toEqual({
        ok: true,
      });
      expect(seen.map((each) => each.text)).toEqual(['開工', '改看 b.ts']);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(starts(log)).toEqual([
        { kind: 'message', text: '開工' },
        { kind: 'message', text: '改看 b.ts' },
      ]);
      await host.close();
    });

    it('跑著：下一步領走原文，落子代理自己的日誌、來源是 user；不另開一輪', async () => {
      const hold = gate();
      const claimed: string[] = [];
      const { agent, seen } = fakeAgent(async () => {
        await hold.opened;
        claimed.push(...(await inboxOf(seen).claim()).map((message) => message.text));
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      host.control.sendFromUser(first.runId, '先看 b.ts');
      hold.open();
      await first.outcome;
      expect(claimed).toEqual(['先看 b.ts']);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(types(log)).toEqual(['turn/start', 'turn/end']);
      const logged = log.events.filter((event) => event.type === 'user/message');
      expect(logged.map((event) => (event.data as { source: unknown }).source)).toEqual([
        { kind: 'user' },
      ]);
      await host.close();
    });

    it('這一輪被中止而沒領走的人話：退回成下一輪，仍是 message 不是 agent-message', async () => {
      const hold = gate();
      const { agent, seen } = fakeAgent(async (text) => {
        if (text === '開工') await hold.opened;
      });
      const { host, sessions } = make(() => agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(seen);
      host.control.sendFromUser(first.runId, '中止前的話');
      expect(host.control.interrupt(first.runId)).toBe(true);
      // 被中斷而暫停：下一次送話喚醒它，排在前面的先跑。
      const wake = host.sendFromUser({ runId: first.runId, text: '喚醒' });
      hold.open();
      await first.outcome;
      expect(await wake).toEqual({ ok: true });
      expect(seen.map((each) => each.text)).toEqual(['開工', '中止前的話', '喚醒']);
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      expect(starts(log)).toEqual([
        { kind: 'message', text: '開工' },
        { kind: 'message', text: '中止前的話' },
        { kind: 'message', text: '喚醒' },
      ]);
      await host.close();
    });

    describe('帶使用者的時區（#1734）：記在這句人話自己的日誌來源上', () => {
      it('閒著：新的一輪 turn/start 帶 clientTimeZone；派出去那一輪（沒有人說話）不帶', async () => {
        const { agent, seen } = fakeAgent();
        const { host, sessions } = make(() => agent);
        const first = host.start({ subagent: 'worker', text: '開工' });
        await first.outcome;
        await host.sendFromUser({
          runId: first.runId,
          text: '改看 b.ts',
          clientTimeZone: 'Asia/Taipei',
        });
        expect(seen.map((each) => each.text)).toEqual(['開工', '改看 b.ts']);
        expect(starts(sessions.get({ kind: 'subagent', runId: first.runId })!)).toEqual([
          { kind: 'message', text: '開工' },
          { kind: 'message', text: '改看 b.ts', clientTimeZone: 'Asia/Taipei' },
        ]);
        await host.close();
      });

      it('跑著：下一步領走的那句，日誌來源是 { kind: user, clientTimeZone }；沒帶的那句來源還是裸的 user', async () => {
        const hold = gate();
        const { agent, seen } = fakeAgent(async () => {
          await hold.opened;
          await inboxOf(seen).claim();
        });
        const { host, sessions } = make(() => agent);
        const first = host.start({ subagent: 'worker', text: '開工' });
        await running(seen);
        host.control.sendFromUser(first.runId, '有時區', 'Asia/Taipei');
        host.control.sendFromUser(first.runId, '沒時區');
        hold.open();
        await first.outcome;
        const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
        expect(
          log.events
            .filter((event) => event.type === 'user/message')
            .map((event) => (event.data as { source: unknown }).source),
        ).toEqual([{ kind: 'user', clientTimeZone: 'Asia/Taipei' }, { kind: 'user' }]);
        await host.close();
      });

      it('這一輪被中止而沒領走的人話：退回成下一輪時時區跟著走', async () => {
        const hold = gate();
        const { agent, seen } = fakeAgent(async (text) => {
          if (text === '開工') await hold.opened;
        });
        const { host, sessions } = make(() => agent);
        const first = host.start({ subagent: 'worker', text: '開工' });
        await running(seen);
        host.control.sendFromUser(first.runId, '中止前的話', 'Asia/Taipei');
        expect(host.control.interrupt(first.runId)).toBe(true);
        const wake = host.sendFromUser({ runId: first.runId, text: '喚醒' });
        hold.open();
        await first.outcome;
        await wake;
        expect(starts(sessions.get({ kind: 'subagent', runId: first.runId })!)).toEqual([
          { kind: 'message', text: '開工' },
          { kind: 'message', text: '中止前的話', clientTimeZone: 'Asia/Taipei' },
          { kind: 'message', text: '喚醒' },
        ]);
        await host.close();
      });
    });

    it('被拒帶型別化的碼：沒有這個編號、載體已關閉、已結算而名額滿了', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async (text) => (text === '佔位' ? hold.opened : undefined));
      const { host } = make(() => agent, 1);
      const codeOf = (run: () => unknown): unknown => {
        try {
          run();
        } catch (error) {
          expect(error).toBeInstanceOf(BackgroundSubagentError);
          return (error as BackgroundSubagentError).code;
        }
        return 'no-throw';
      };
      expect(codeOf(() => host.sendFromUser({ runId: 'bg-nope', text: 'x' }))).toBe('not-found');
      const settled = host.start({ subagent: 'worker', text: '先做完' });
      await settled.outcome;
      const holder = host.start({ subagent: 'worker', text: '佔位' });
      expect(codeOf(() => host.sendFromUser({ runId: settled.runId, text: 'x' }))).toBe(
        'at-capacity',
      );
      hold.open();
      await holder.outcome;
      await host.close();
      expect(codeOf(() => host.sendFromUser({ runId: settled.runId, text: 'x' }))).toBe('closed');
    });

    it('派不出去時進日誌的碼（#1046）：名額滿、已關各一組，沒有這個編號不帶碼', () => {
      // 名額滿的產品路徑見 `background-host-refusal.test.ts`；`closed` 在 `subagent` 工具那條路上沒有生產者，只釘這張表。
      const info = (code: 'closed' | 'not-found' | 'at-capacity') =>
        backgroundRefusalInfo(new BackgroundSubagentError(code, 'x'));
      expect(info('at-capacity')).toEqual({
        name: 'SubagentError',
        code: 'ACTIVATION_LIMIT_REACHED',
      });
      expect(info('closed')).toEqual({ name: 'SubagentError', code: 'DRAINING' });
      expect(info('not-found')).toBeUndefined();
    });

    it('interrupt：不認得的編號是被接受的 no-op（false）；root 這邊的 sendToParent 錯誤也帶碼', async () => {
      const { agent } = fakeAgent();
      const { host } = make(() => agent);
      expect(host.control.interrupt('bg-nope')).toBe(false);
      expect(() =>
        host.sendToParent({ runId: 'bg-nope', targetId: 'root-1', message: 'x' }),
      ).toThrow(BackgroundSubagentError);
      await host.close();
    });
  });

  describe('現況：running／idle 的整份通知（#867）', () => {
    function withStatus(agent: BackgroundAgent, warn?: (message: string) => void) {
      const sessions = new SessionRegistry('root-1');
      const seen: string[] = [];
      const host = new BackgroundSubagentHost({
        sessions,
        compile: () => agent,
        onStatus: (items) =>
          seen.push(items.map((item) => `${item.runId}:${item.status}`).join(',')),
        ...(warn !== undefined && { warn }),
      });
      return { host, seen };
    }
    const running = async (seen: readonly unknown[]) => {
      while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    };

    it('派出了還沒起跑就按停（#4065）：推出去的最後一份是 idle', async () => {
      const { agent } = fakeAgent();
      const { host, seen } = withStatus(agent);
      const first = host.start({ subagent: 'worker', text: 'A1' });
      expect(host.interrupt(first.runId)).toBe(true);
      await settle();
      expect(seen.at(-1)).toBe(`${first.runId}:idle`);
      await host.close();
    });

    it('接上的當下先送一份空的；派出去是 running，做完是 idle；沒變的不重送', async () => {
      const hold = gate();
      const { agent } = fakeAgent(async () => hold.opened);
      const { host, seen } = withStatus(agent);
      // 空的也送：web 靠它分得出「還在等」與「收線」。
      expect(seen).toEqual(['']);
      const first = host.start({ subagent: 'worker', text: '開工' });
      hold.open();
      await first.outcome;
      expect(seen).toEqual(['', `${first.runId}:running`, `${first.runId}:idle`]);
      await host.close();
    });

    it('每個認得的編號各一項，整份送；另一個跑著時這個結算只翻自己那一項', async () => {
      const holds = [gate(), gate()];
      let n = 0;
      const { agent } = fakeAgent(async () => holds[n++]?.opened);
      const { host, seen } = withStatus(agent);
      const a = host.start({ subagent: 'worker', text: 'A' });
      const b = host.start({ subagent: 'worker', text: 'B' });
      holds[0]?.open();
      await a.outcome;
      expect(seen.at(-1)).toBe(`${a.runId}:idle,${b.runId}:running`);
      holds[1]?.open();
      await b.outcome;
      expect(seen.at(-1)).toBe(`${a.runId}:idle,${b.runId}:idle`);
      await host.close();
    });

    it('已結算的再被 sendFromUser 叫醒：受理當下就轉 running（不等那一輪開跑），結束再回 idle', async () => {
      const { agent } = fakeAgent();
      const { host, seen } = withStatus(agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await first.outcome;
      const before = seen.length;
      const wake = host.sendFromUser({ runId: first.runId, text: '再來' });
      // 同步：受理之後立刻看得到，輪次還沒被迴圈撿起。
      expect(seen.slice(before)[0]).toBe(`${first.runId}:running`);
      await wake;
      expect(seen.at(-1)).toBe(`${first.runId}:idle`);
      await host.close();
    });

    it('被中斷：那一輪收完回 idle；排著沒被領走的不算在跑（暫停）', async () => {
      const hold = gate();
      const { agent, seen: ran } = fakeAgent(async (text) => {
        if (text === '開工') await hold.opened;
      });
      const { host, seen } = withStatus(agent);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(ran);
      // 排一輪在後面，再中斷：那一輪還在收的時候是 running，收完因為暫停所以是 idle，排著的不開跑。
      void host.sendFromUser({ runId: first.runId, text: '之後的話', messageId: 'id-later' });
      host.interrupt(first.runId);
      expect(host.statuses()).toEqual([{ runId: first.runId, status: 'running' }]);
      hold.open();
      await first.outcome;
      expect(host.statuses()).toEqual([
        { runId: first.runId, status: 'idle', pending: 1, pendingMessageIds: ['id-later'] },
      ]);
      expect(seen.at(-1)).toBe(`${first.runId}:idle`);
      // 下一次送話喚醒它。
      const wake = host.sendFromUser({ runId: first.runId, text: '喚醒' });
      expect(host.statuses()).toEqual([{ runId: first.runId, status: 'running' }]);
      await wake;
      await host.close();
    });

    /**
     * 閒置逐出的判準：撤 thread 會丟掉只在記憶體裡的東西，所以
     * `quiescent` 比 `hasRunning` 嚴——被中斷暫停而排著的輪次不算在跑（`hasRunning` 為假），但撤掉它們就沒了。
     */
    it('quiescent：沒有任何在途的輪次才為真；被中斷暫停而排著的也算在途', async () => {
      const hold = gate();
      const { agent, seen: ran } = fakeAgent(async (text) => {
        if (text === '開工') await hold.opened;
      });
      const { host } = withStatus(agent);
      expect(host.quiescent()).toBe(true);
      expect(host.control.quiescent()).toBe(true);
      const first = host.start({ subagent: 'worker', text: '開工' });
      await running(ran);
      expect(host.quiescent()).toBe(false);
      // 排一輪在後面，再中斷：statuses／hasRunning 在那一輪收完後都說「沒在跑」，但排著的那一輪還在記憶體裡。
      void host.sendFromUser({ runId: first.runId, text: '之後的話' });
      host.interrupt(first.runId);
      hold.open();
      await first.outcome;
      expect(host.hasRunning()).toBe(false);
      expect(host.quiescent()).toBe(false);
      expect(host.control.quiescent()).toBe(false);
      // 下一次送話把暫停的恢復、整串跑完之後才是真的閒。
      await host.sendFromUser({ runId: first.runId, text: '喚醒' });
      await host.close();
    });

    it('出口拋錯只講一聲，不影響輪次', async () => {
      const { agent } = fakeAgent();
      const sessions = new SessionRegistry('root-1');
      const warned: string[] = [];
      const host = new BackgroundSubagentHost({
        sessions,
        compile: () => agent,
        onStatus: () => {
          throw new Error('下行壞了');
        },
        warn: (message) => warned.push(message),
      });
      const first = host.start({ subagent: 'worker', text: '開工' });
      expect(await first.outcome).toEqual({ ok: true });
      expect(warned.length).toBeGreaterThan(0);
      expect(warned[0]).toContain('下行壞了');
      await host.close();
    });
  });
});

// ───────────────────────────── 真組裝 ─────────────────────────────

describe('產品組裝上的背景子代理', () => {
  let dir: string;
  beforeEach(async () => {
    dir = temps.tempDir('nexus-bg-host-');
  });

  const call = (name: string, args: Record<string, unknown>): ScriptedTurn => ({
    content: '',
    toolCalls: [{ name, args }],
  });
  const toolTexts = (messages: readonly BaseMessage[]) =>
    messages.filter((message) => message.getType() === 'tool').map((message) => message.text);
  const humanTexts = (messages: readonly BaseMessage[]) =>
    messages.filter((message) => message.getType() === 'human').map((message) => message.text);

  interface Wiring {
    host?: BackgroundSubagentHost;
    /** worker 的 `look` 工具看到的 configurable。 */
    looked: Record<string, unknown>[];
    startedBg: ReturnType<typeof gate>;
    bgRelease: ReturnType<typeof gate>;
    rootHold: ReturnType<typeof gate>;
    outcome?: Promise<unknown>;
  }

  /** 真組裝：root 有 `spawn_bg`（在工具本體裡呼叫 host），worker 有幾顆探測用的工具。 */
  async function assemble(
    turns: readonly ScriptedTurn[],
    makeModel: (turns: readonly ScriptedTurn[]) => ScriptedChatModel = (each) =>
      new ScriptedChatModel({ turns: each }),
  ) {
    const wiring: Wiring = {
      looked: [],
      startedBg: gate(),
      bgRelease: gate(),
      rootHold: gate(),
    };
    const plugin: PluginEntry = {
      plugin: {
        name: 'bg-host-test',
        apply(registry) {
          registry.tools.register(
            tool(
              async ({ text, hold }) => {
                wiring.outcome = wiring.host!.submit({ runId: 'bg-1', subagent: 'worker', text });
                if (hold) {
                  await wiring.startedBg.opened;
                  await wiring.rootHold.opened;
                } else {
                  await wiring.outcome;
                }
                return '已派出 bg-1';
              },
              {
                name: 'spawn_bg',
                description: '派一輪背景的活。',
                schema: z.object({ text: z.string(), hold: z.boolean().optional() }),
              },
            ),
          );
          registry.subagents.register({
            name: 'worker',
            description: '幹活的。',
            systemPrompt: '幹活。',
            tools: [
              tool(
                (_input, config) => {
                  wiring.looked.push({ ...(config.configurable as Record<string, unknown>) });
                  return '看過了';
                },
                { name: 'look', description: '看一眼。', schema: z.object({}) },
              ),
              tool(
                async () => {
                  wiring.startedBg.open();
                  await wiring.bgRelease.opened;
                  return '背景放行';
                },
                { name: 'hold_bg', description: '停住。', schema: z.object({}) },
              ),
              tool(
                () => {
                  throw new Error('工具本體炸了');
                },
                { name: 'boom_bg', description: '一律拋錯。', schema: z.object({}) },
              ),
            ],
          });
        },
      },
    };
    const model = makeModel(turns);
    const built = await createNexusAgent({
      historySource: 'state',
      model,
      checkpointer: new PrunedMemorySaver(),
      plugins: [plugin],
      backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
    });
    const pump = new ThreadPump(built.agent, 'bg-host');
    const detach = built.attachSession(pump.sessions);
    // **在任何圖的環境之外建**：組裝點。
    wiring.host = new BackgroundSubagentHost({
      sessions: pump.sessions,
      compile: (name) => built.compileSubagent(name, new PrunedMemorySaver()),
    });
    return {
      ...wiring,
      /** 展開複本拿不到後來才設的欄位。 */
      get outcome() {
        return wiring.outcome;
      },
      model,
      pump,
      close: async () => {
        await wiring.host!.close();
        detach();
        await built.dispose();
      },
    };
  }

  it('由 root 的工具呼叫拉起：configurable 乾淨，位址是背景子代理，工具結果進它自己的日誌；第二輪看得到第一輪', async () => {
    const run = await assemble([
      call('spawn_bg', { text: '第一輪的話' }),
      call('look', {}),
      { content: '背景一號' },
      { content: '根收尾' },
      call('spawn_bg', { text: '第二輪的話' }),
      call('look', {}),
      { content: '背景二號' },
      { content: '根收尾二' },
    ]);
    try {
      await run.pump.submit({ kind: 'message', text: '派' });
      await run.pump.whenIdle();
      await run.pump.submit({ kind: 'message', text: '再送' });
      await run.pump.whenIdle();
      await run.host!.idle();

      expect(run.looked).toHaveLength(2);
      for (const seen of run.looked) {
        // 中止訊號是這一輪自己的，每一輪一個（下面比對兩輪不是同一個）。
        expect(seen[TURN_CANCEL_CONFIG_KEY]).toBeInstanceOf(AbortSignal);
        // 插話收件匣是 host 替這一輪建的，不是 root 的：這個組裝沒掛 root 的載體，
        // 所以 root 那一輪的 configurable 上沒有，背景這一輪上有。
        expect(stepInboxOf({ configurable: seen })).toBeDefined();
        expect(seen[BACKGROUND_SESSION_CONFIG_KEY]).toBe('bg-1');
        // 最上層的圖，命名空間只有一段。
        expect(String(seen['checkpoint_ns']).includes('|')).toBe(false);
      }
      expect(run.looked[0]?.[TURN_CANCEL_CONFIG_KEY]).not.toBe(
        run.looked[1]?.[TURN_CANCEL_CONFIG_KEY],
      );
      // 第二輪的模型呼叫看得到第一輪的話。
      const backgroundPrompts = run.model.prompts
        .map(humanTexts)
        .filter((texts) => texts.some((text) => text.endsWith('的話') && text !== '派'));
      expect(backgroundPrompts.at(-1)).toEqual(['第一輪的話', '第二輪的話']);

      const sessions = run.pump.sessions.list();
      const background = sessions.find((session) => session.address.kind === 'subagent')!;
      expect(background.log.sessionId).toBe(`${run.pump.sessions.root.sessionId}/bg-1`);
      expect(types(background.log)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end']);
      const results = (log: typeof background.log) =>
        log.events.filter((event) => event.type === 'tool/result').length;
      expect(results(background.log)).toBe(2);
      expect(results(run.pump.sessions.root)).toBe(2); // root 自己的兩次 spawn_bg
    } finally {
      await run.close();
    }
  });

  it('root 按停止：root 那一輪中止收尾，背景那一輪不受影響、照跑完', async () => {
    const run = await assemble([
      call('spawn_bg', { text: '背景的活', hold: true }),
      call('hold_bg', {}),
      { content: '背景完成' },
      { content: '根收尾' },
    ]);
    try {
      const submitted = run.pump.submit({ kind: 'message', text: '派' });
      await run.startedBg.opened;
      const before = run.model.prompts.length;
      expect(run.pump.cancel()).toBe('run');
      run.bgRelease.open();
      await settleUntil(async () => (await outcomeOf(run)) !== undefined);
      run.rootHold.open();
      await submitted;
      await run.pump.whenIdle();

      expect(await run.outcome).toEqual({ ok: true });
      // 背景在 root 停止之後還被叫了一次模型，並收到工具放行的結果。
      expect(
        run.model.prompts.slice(before).some((prompt) => toolTexts(prompt).includes('背景放行')),
      ).toBe(true);
      const background = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')!;
      expect(background.log.events.filter((event) => event.type === 'turn/end')).toEqual([
        expect.objectContaining({ data: {} }),
      ]);
      // root 的那一輪是被中止收尾的。
      const rootEnd = run.pump.sessions.root.events.findLast((event) => event.type === 'turn/end');
      expect(rootEnd?.data).toEqual({ reason: { kind: 'aborted', cause: { kind: 'user' } } });
      await settle();
      expect(unhandled.map(String)).toEqual([]);
    } finally {
      await run.close();
    }
  });

  /** 第 `holdAt` 次模型呼叫（0 起算，root 與背景合計）開始前停住，給測試在「模型正在回答」的時候送話。 */
  class HoldingModel extends ScriptedChatModel {
    readonly reached = gate();
    readonly release = gate();
    constructor(
      turns: readonly ScriptedTurn[],
      private readonly holdAt: number,
    ) {
      super({ turns });
    }
    // 同一個實例綁工具：狀態（游標、prompts）本來就共用，這樣 override 的停住對綁過的模型也有效。
    override bindTools(tools: readonly unknown[]): ScriptedChatModel {
      super.bindTools(tools);
      return this;
    }
    override async *_streamResponseChunks(
      ...args: Parameters<ScriptedChatModel['_streamResponseChunks']>
    ): ReturnType<ScriptedChatModel['_streamResponseChunks']> {
      if (this.prompts.length === this.holdAt) {
        this.reached.open();
        await this.release.opened;
      }
      yield* super._streamResponseChunks(...args);
    }
  }

  it('send 給跑著的背景子代理（#858）：工具放行後下一次叫模型之前領走，同一輪，落它自己的日誌', async () => {
    const run = await assemble([
      call('spawn_bg', { text: '背景的活', hold: true }),
      call('hold_bg', {}),
      { content: '背景看到插話了' },
      { content: '根收尾' },
    ]);
    try {
      const submitted = run.pump.submit({ kind: 'message', text: '派' });
      await run.startedBg.opened;
      const sent = run.host!.send({ runId: 'bg-1', message: '改看 b.ts' });
      run.bgRelease.open();
      expect(await sent).toEqual({ ok: true });
      run.rootHold.open();
      await submitted;
      await run.pump.whenIdle();

      const steer = `Agent ${run.pump.sessions.root.sessionId} sent a message: 改看 b.ts`;
      // 背景那一輪放行之後的模型呼叫：看得到工具結果，也看得到插話。
      const seeing = run.model.prompts.filter((prompt) => toolTexts(prompt).includes('背景放行'));
      expect(seeing).toHaveLength(1);
      expect(humanTexts(seeing[0]!)).toEqual(['背景的活', steer]);
      const background = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')!;
      // 還是同一輪：插話不是下一輪。
      expect(types(background.log)).toEqual(['turn/start', 'turn/end']);
      const order = background.log.events.map((event) => event.type);
      expect(order.indexOf('user/message')).toBeGreaterThan(order.indexOf('tool/result'));
      expect(order.indexOf('user/message')).toBeLessThan(order.lastIndexOf('assistant/message'));
      expect(
        background.log.events.find((event) => event.type === 'user/message')?.data,
      ).toMatchObject({
        source: {
          kind: 'agent-message',
          form: 'relay',
          senderSessionId: run.pump.sessions.root.sessionId,
        },
      });
    } finally {
      await run.close();
    }
  });

  it('模型說完的那一刻才到的話（#858）：收尾時領走，同一次執行再叫一次模型，不另開一輪', async () => {
    // 呼叫序：0 root 派、1 背景 hold_bg、2 背景說完（停在這裡）、3 背景看到插話後的回答、4 root 收尾。
    let holding!: HoldingModel;
    const run = await assemble(
      [
        call('spawn_bg', { text: '背景的活', hold: true }),
        call('hold_bg', {}),
        { content: '背景說完了' },
        { content: '背景看完插話了' },
        { content: '根收尾' },
      ],
      (turns) => (holding = new HoldingModel(turns, 2)),
    );
    try {
      const submitted = run.pump.submit({ kind: 'message', text: '派' });
      await run.startedBg.opened;
      run.bgRelease.open();
      await holding.reached.opened;
      const sent = run.host!.send({ runId: 'bg-1', message: '等等，再看 c.ts' });
      holding.release.open();
      expect(await sent).toEqual({ ok: true });
      run.rootHold.open();
      await submitted;
      await run.pump.whenIdle();

      const steer = `Agent ${run.pump.sessions.root.sessionId} sent a message: 等等，再看 c.ts`;
      const answers = run.model.prompts.filter((prompt) => humanTexts(prompt).includes(steer));
      expect(answers).toHaveLength(1);
      const background = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')!;
      expect(types(background.log)).toEqual(['turn/start', 'turn/end']);
      const replies = background.log.events
        .filter((event) => event.type === 'assistant/message')
        .map((event) => fromLoggedMessage(event.data.message).text);
      expect(replies).toEqual(['', '背景說完了', '背景看完插話了']);
    } finally {
      await run.close();
    }
  });

  for (const [label, bgTurns, expected] of [
    [
      '模型呼叫拋錯',
      [{ content: '', error: OVERLOADED }],
      { outcome: { ok: false, error: OVERLOADED }, lastTurnEvent: 'turn/failed' },
    ],
    [
      '工具本體拋錯',
      [call('boom_bg', {}), { content: '背景收到錯誤了' }],
      { outcome: { ok: true }, lastTurnEvent: 'turn/end' },
    ],
  ] as const) {
    it(`${label}：行程不死、沒有未處理的 rejection（v3 串流的孤兒 promise 有標成已處理），root 照收尾`, async () => {
      const run = await assemble([
        call('spawn_bg', { text: '背景的活' }),
        ...bgTurns,
        { content: '根收尾' },
      ]);
      try {
        await run.pump.submit({ kind: 'message', text: '派' });
        await run.pump.whenIdle();
        await run.host!.idle();
        await settle();
        expect(await run.outcome).toEqual(expected.outcome);
        const background = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')!;
        expect(types(background.log).at(-1)).toBe(expected.lastTurnEvent);
        expect(run.pump.sessions.root.events.at(-1)?.type).toBe('turn/end');
        expect(unhandled.map(String)).toEqual([]);
      } finally {
        await run.close();
      }
    });
  }

  it('撞到 maxTurns 收掉的那一輪：結算原因照舊是 completed；native 的子日誌與摘要說撞上限、再收到話照樣叫模型，langgraph 照舊', async () => {
    const native = process.env.NEXUS_TEST_AGENT_LOOP === 'native';
    const worker = new ScriptedChatModel({
      turns: [call('look', {}), call('look', {}), { content: '做完' }],
    });
    const plugin: PluginEntry = {
      plugin: {
        name: 'capped-worker',
        apply(registry) {
          registry.subagents.register({
            name: 'worker',
            description: '幹活的。',
            systemPrompt: '幹活。',
            model: worker as never,
            maxTurns: 1,
            tools: [
              tool(() => '看過了', { name: 'look', description: '看一眼。', schema: z.object({}) }),
            ],
          });
        },
      },
    };
    const built = await createNexusAgent({
      historySource: 'state',
      model: new ScriptedChatModel({ turns: [] }),
      checkpointer: new PrunedMemorySaver(),
      plugins: [plugin],
      backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
    });
    const sessions = new SessionRegistry('root-1');
    const settled: BackgroundSettlement[] = [];
    const host = new BackgroundSubagentHost({
      sessions,
      compile: (name) => built.compileSubagent(name, new PrunedMemorySaver()),
      onSettled: (settlement) => settled.push(settlement),
    });
    const ends = (log: SessionLog) =>
      log.events.filter((event) => event.type === 'turn/end').map((event) => event.data);
    try {
      const first = host.start({ subagent: 'worker', text: '一' });
      await first.outcome;
      await host.idle();
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      // 叫一次就撞上限，第二次沒發出去。
      expect(worker.prompts).toHaveLength(1);
      if (!native) {
        // langgraph 撞上限由中介層收：`turn/end` 不帶原因，摘要照舊說 finished。
        expect(ends(log)).toEqual([{}]);
        expect(settled.map(({ reason, summary }) => ({ reason, summary }))).toEqual([
          { reason: 'completed', summary: settlementSummary(first.runId, 'completed') },
        ]);
        return;
      }
      expect(ends(log)).toEqual([{ reason: { kind: 'max-turns' } }]);
      expect(settled.map(({ reason, summary }) => ({ reason, summary }))).toEqual([
        { reason: 'completed', summary: maxTurnsSettlementSummary(first.runId) },
      ]);

      // 再收到話：這一輪照樣叫模型，又撞上限。
      expect(await host.send({ runId: first.runId, message: '二' })).toEqual({ ok: true });
      await host.idle();
      expect(worker.prompts).toHaveLength(2);
      // 正常收尾的那一輪：`turn/end` 不帶原因，摘要照舊說 finished。
      expect(await host.send({ runId: first.runId, message: '三' })).toEqual({ ok: true });
      await host.idle();
      expect(worker.prompts).toHaveLength(3);
      expect(ends(log)).toEqual([
        { reason: { kind: 'max-turns' } },
        { reason: { kind: 'max-turns' } },
        {},
      ]);
      expect(settled.map(({ summary }) => summary)).toEqual([
        maxTurnsSettlementSummary(first.runId),
        maxTurnsSettlementSummary(first.runId),
        settlementSummary(first.runId, 'completed'),
      ]);
    } finally {
      await host.close();
      await built.dispose();
    }
  });

  it('背景那一輪被中斷之後再收到話：下一輪照樣開跑、叫模型，看得到被中斷前的話', async () => {
    const run = await assemble([
      call('spawn_bg', { text: '背景的活', hold: true }),
      call('hold_bg', {}),
      { content: '根收尾' },
      { content: '背景第二輪' },
    ]);
    try {
      const submitted = run.pump.submit({ kind: 'message', text: '派' });
      await run.startedBg.opened;
      expect(run.host!.interrupt('bg-1')).toBe(true);
      run.bgRelease.open();
      expect(await run.outcome).toMatchObject({ ok: true });
      run.rootHold.open();
      await submitted;
      await run.pump.whenIdle();

      const before = run.model.prompts.length;
      expect(await run.host!.send({ runId: 'bg-1', message: '再來' })).toEqual({ ok: true });
      await run.host!.idle();
      // 第二輪叫到模型，而且看得到第一輪的話與這一句。
      expect(run.model.prompts).toHaveLength(before + 1);
      expect(humanTexts(run.model.prompts.at(-1)!)).toEqual(
        expect.arrayContaining(['背景的活', expect.stringContaining('再來')]),
      );
      const background = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')!;
      expect(
        background.log.events.filter((event) => event.type === 'turn/end').map((e) => e.data),
      ).toEqual([{ reason: { kind: 'aborted', cause: { kind: 'parent' } } }, {}]);
    } finally {
      await run.close();
    }
  });

  /** 等到條件成立。 */
  async function settleUntil(predicate: () => Promise<boolean>, ms = 5000): Promise<void> {
    const start = Date.now();
    while (!(await predicate())) {
      if (Date.now() - start > ms) throw new Error('等太久了');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
  /** 背景那一輪收了沒：它的日誌上有 `turn/end`。 */
  async function outcomeOf(run: Awaited<ReturnType<typeof assemble>>) {
    const log = run.pump.sessions.list().find((s) => s.address.kind === 'subagent')?.log;
    return log?.events.find((event) => event.type === 'turn/end');
  }

  // 讀的是 langgraph 中介層放在 state 上的計數與它合成的那則；native 自己數、不合成訊息，撞上限之後再收到話照樣叫模型由
  // 〈撞到 maxTurns 收掉的那一輪…〉那條釘。
  it.skipIf(process.env.NEXUS_TEST_AGENT_LOOP === 'native')(
    '撞過 maxTurns 的子代理再收到話：這一輪照樣叫模型，run 層的計數每輪重算、thread 層的照累計（#2638）',
    async () => {
      const worker = new ScriptedChatModel({
        turns: [call('look', {}), call('look', {})],
      });
      const plugin: PluginEntry = {
        plugin: {
          name: 'capped-worker',
          apply(registry) {
            registry.subagents.register({
              name: 'worker',
              description: '幹活的。',
              systemPrompt: '幹活。',
              model: worker as never,
              maxTurns: 1,
              tools: [
                tool(() => '看過了', {
                  name: 'look',
                  description: '看一眼。',
                  schema: z.object({}),
                }),
              ],
            });
          },
        },
      };
      const built = await createNexusAgent({
        historySource: 'state',
        model: new ScriptedChatModel({ turns: [] }),
        checkpointer: new PrunedMemorySaver(),
        plugins: [plugin],
        backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
      });
      const sessions = new SessionRegistry('root-1');
      let graph: BackgroundAgent | undefined;
      const host = new BackgroundSubagentHost({
        sessions,
        compile: (name) => {
          graph = built.compileSubagent(name, new PrunedMemorySaver());
          return graph;
        },
      });
      const counts = async (threadId: string) => {
        const { values } = await (
          graph as unknown as {
            getState(config: object): Promise<{ values: Record<string, unknown> }>;
          }
        ).getState({ configurable: { thread_id: threadId } });
        return {
          run: values['runModelCallCount'],
          thread: values['threadModelCallCount'],
          messages: (values['messages'] as BaseMessage[]).map((m) => `${m.getType()}:${m.text}`),
        };
      };
      try {
        const first = host.start({ subagent: 'worker', text: '一' });
        await first.outcome;
        const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
        // 第一輪：叫一次就撞上限，第二次沒發出去。
        expect(worker.prompts).toHaveLength(1);
        expect(await counts(log.sessionId)).toMatchObject({ run: 1, thread: 1 });

        expect(await host.send({ runId: first.runId, message: '二' })).toEqual({ ok: true });
        await host.idle();
        // 第二輪照樣叫到模型：歸零之後叫一次，又撞上限。沒歸零的話第二輪一開頭就收掉，這裡會停在 1。
        expect(worker.prompts).toHaveLength(2);
        // 第一輪撞上限時合成的那則，第二輪的模型讀得到。
        expect(worker.prompts[1]?.map((m) => m.text)).toContain(
          'Model call limits exceeded: run level call limit reached with 1 model calls',
        );
        const second = await counts(log.sessionId);
        expect(second).toMatchObject({ run: 1, thread: 2 });
        // 第一輪撞上限時合成的那則留在 state 的歷史裡，第二輪撞上限再合成一則。
        expect(second.messages).toEqual([
          'human:一',
          'ai:',
          'tool:看過了',
          'ai:Model call limits exceeded: run level call limit reached with 1 model calls',
          'human:Agent root-1 sent a message: 二',
          'ai:',
          'tool:看過了',
          'ai:Model call limits exceeded: run level call limit reached with 1 model calls',
        ]);
        expect(types(log)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end']);
      } finally {
        await host.close();
        await built.dispose();
      }
    },
  );
});

// ───────────────────────────── 結算通知 ─────────────────────────────

describe('結算通知（#840）', () => {
  type Script = (
    text: string,
    signal: AbortSignal,
    log: SessionLog,
    inbox: StepInbox,
  ) => Promise<void> | void;

  /** 假 agent：腳本拿得到這一輪的中止訊號、子代理自己的日誌（可以往裡記回覆）與插話收件匣。 */
  function setup(
    script: Script,
    options: { readonly throwOnSettled?: boolean; readonly turnClock?: TurnClock } = {},
  ) {
    const published: string[] = [];
    const sessions = new SessionRegistry('root-1');
    const settlements: BackgroundSettlement[] = [];
    const messages: BackgroundAgentMessage[] = [];
    const order: string[] = [];
    const warnings: string[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents(input, config) {
        const text = String(
          (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
        );
        const runId = config.configurable[BACKGROUND_SESSION_CONFIG_KEY] as string;
        await script(
          text,
          config.configurable[TURN_CANCEL_CONFIG_KEY] as AbortSignal,
          sessions.get({ kind: 'subagent', runId })!,
          stepInboxOf({ configurable: config.configurable })!,
        );
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      warn: (message) => warnings.push(message),
      onSettled: (settlement) => {
        order.push(`notified:${settlement.runId}`);
        settlements.push(settlement);
        if (options.throwOnSettled === true) throw new Error('主對話收線了');
      },
      onMessage: (message) => messages.push(message),
      onStatus: (items) => published.push(items.map((item) => item.status).join(',')),
      ...(options.turnClock !== undefined && { turnClock: options.turnClock }),
    });
    return { host, sessions, settlements, messages, order, warnings, published };
  }

  const reply = (
    log: SessionLog,
    content: string,
    metadata: Record<string, unknown> = {},
  ): void => {
    log.append('assistant/message', {
      message: toLoggedMessage(new AIMessage({ content, response_metadata: metadata })),
    });
  };

  const waitAbort = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });

  it('做完了：摘要用固定原文，加上最後一則回覆的文字；拿到 outcome 時通知已經送到', async () => {
    const { host, settlements, order } = setup((_text, _signal, log) =>
      reply(log, '查到了：三個檔案'),
    );
    const started = host.start({ subagent: 'worker', text: '查' });
    const outcome = await started.outcome;
    order.push('outcome');
    expect(outcome).toEqual({ ok: true });
    expect(order).toEqual([`notified:${started.runId}`, 'outcome']);
    expect(settlements).toEqual([
      {
        runId: started.runId,
        sessionId: `root-1/${started.runId}`,
        summary: `Background subagent ${started.runId} finished and will do no further work unless you send it more.`,
        reason: 'completed',
        text:
          `Background subagent ${started.runId} finished and will do no further work unless you send it more.` +
          '\n\nIts closing message:\n查到了：三個檔案',
      },
    ]);
    await host.close();
  });

  it('只看最後一則回覆：前面的回覆不併進來', async () => {
    const { host, settlements } = setup((_text, _signal, log) => {
      reply(log, '我先看一下');
      reply(log, '結論：沒問題');
    });
    await host.start({ subagent: 'worker', text: '查' }).outcome;
    expect(settlements[0]?.text).toContain('結論：沒問題');
    expect(settlements[0]?.text).not.toContain('我先看一下');
    await host.close();
  });

  it('沒有回覆、或最後一則沒有文字：It left no closing message.', async () => {
    const none = setup(() => undefined);
    await none.host.start({ subagent: 'worker', text: '查' }).outcome;
    expect(none.settlements[0]?.text).toMatch(/\n\nIt left no closing message\.$/);
    const blank = setup((_text, _signal, log) => reply(log, '   '));
    await blank.host.start({ subagent: 'worker', text: '查' }).outcome;
    expect(blank.settlements[0]?.text).toMatch(/\n\nIt left no closing message\.$/);
    await Promise.all([none.host.close(), blank.host.close()]);
  });

  /** 只有空白的那則算最後的輸出（跟「哪則不送給模型」的判準不同）：換成 `isEmptyAssistant` 的話，這裡會拿到更早那段。 */
  it('最後一則只有空白、更早有真文字：照樣是 It left no closing message.，不回頭拿更早那段', async () => {
    const { host, settlements } = setup((_text, _signal, log) => {
      reply(log, '我先查一下');
      reply(log, ' \n');
    });
    await host.start({ subagent: 'worker', text: '查' }).outcome;
    expect(settlements[0]?.text).toMatch(/\n\nIt left no closing message\.$/);
    expect(settlements[0]?.text).not.toContain('我先查一下');
    await host.close();
  });

  it('前一段的回覆不算這一段的：這一輪沒有回覆就是沒有收尾訊息', async () => {
    let round = 0;
    const { host, settlements } = setup((_text, _signal, log) => {
      round += 1;
      if (round === 1) reply(log, '第一段的結論');
    });
    const first = host.start({ subagent: 'worker', text: '一' });
    await first.outcome;
    await host.submit({ runId: first.runId, subagent: 'worker', text: '二' });
    expect(settlements).toHaveLength(2);
    expect(settlements[1]?.text).toMatch(/It left no closing message\.$/);
    await host.close();
  });

  describe('收尾訊息跳過空回覆（#1565）', () => {
    /** 撞到輸出上限、工具呼叫被清掉之後什麼都不剩的那一則——用生產者 `dropToolCalls` 造，不手寫形狀。 */
    const truncatedToolCallOnly = (log: SessionLog): void => {
      const truncated = new AIMessage({
        content: '',
        tool_calls: [{ name: 'lookup', args: {}, id: 'call-1', type: 'tool_call' }],
        response_metadata: { finish_reason: 'length' },
      });
      log.append('assistant/message', { message: toLoggedMessage(dropToolCalls(truncated)) });
    };

    it('造出來的形狀真的是「沒有內容也沒有工具呼叫」（紅燈用的就是生產者的形狀）', () => {
      const dropped = dropToolCalls(
        new AIMessage({
          content: '',
          tool_calls: [{ name: 'lookup', args: {}, id: 'call-1', type: 'tool_call' }],
        }),
      );
      expect(dropped.content).toHaveLength(0);
      expect(dropped.tool_calls ?? []).toHaveLength(0);
    });

    it('最後一步撞上限、截掉的只有工具呼叫：不取代更早的回覆，收尾訊息是更早那段話', async () => {
      const { host, settlements } = setup((_text, _signal, log) => {
        reply(log, '我先查一下');
        truncatedToolCallOnly(log);
      });
      const started = host.start({ subagent: 'worker', text: '查' });
      await started.outcome;
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.reason).toBe('max-tokens');
      expect(settlements[0]?.text).toMatch(/\n\nIts closing message:\n我先查一下$/);
      await host.close();
    });

    it('只有工具呼叫的那則（沒撞上限）照樣被選中：收尾訊息仍是 It left no closing message.', async () => {
      const { host, settlements } = setup((_text, _signal, log) => {
        reply(log, '我先查一下');
        log.append('assistant/message', {
          message: toLoggedMessage(
            new AIMessage({
              content: '',
              tool_calls: [{ name: 'lookup', args: {}, id: 'call-1', type: 'tool_call' }],
            }),
          ),
        });
      });
      await host.start({ subagent: 'worker', text: '查' }).outcome;
      expect(settlements[0]?.text).toMatch(/\n\nIt left no closing message\.$/);
      await host.close();
    });

    it('一直只有空回覆：沒有更早的可撿，就是 It left no closing message.', async () => {
      const { host, settlements } = setup((_text, _signal, log) => truncatedToolCallOnly(log));
      await host.start({ subagent: 'worker', text: '查' }).outcome;
      expect(settlements[0]?.text).toMatch(/\n\nIt left no closing message\.$/);
      await host.close();
    });

    it('一次結算跨好幾輪（排著的輪次）：第二輪只有空回覆，收尾訊息撿第一輪的，只通知一則', async () => {
      const hold = gate();
      const { host, settlements } = setup(async (text, _signal, log) => {
        if (text === 'A1') {
          reply(log, 'A');
          await hold.opened;
        } else truncatedToolCallOnly(log);
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      const second = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      await settle();
      hold.open();
      await Promise.all([first.outcome, second]);
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.text).toMatch(/Its closing message:\nA$/);
      await host.close();
    });

    it('沒領走的插話排成下一輪：第二輪只有空回覆，收尾訊息撿第一輪的，只通知一則', async () => {
      let runId = '';
      const { host, settlements } = setup((text, _signal, log) => {
        if (text === 'A1') {
          reply(log, 'A');
          // 這一輪還在跑的時候到的話是插話；fake agent 不領，所以退回成排著的下一輪。
          void host.send({ runId, message: '欠著的話' });
        } else truncatedToolCallOnly(log);
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      runId = first.runId;
      await first.outcome;
      await host.idle();
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.text).toMatch(/Its closing message:\nA$/);
      await host.close();
    });

    it('被中斷而暫停、還有排著的：那一段沒收，繼續跑的時候收尾訊息仍撿得到暫停前的回覆', async () => {
      const entered = gate();
      const { host, settlements } = setup(async (text, signal, log) => {
        if (text === 'A1') {
          reply(log, 'A');
          entered.open();
          await waitAbort(signal);
        } else truncatedToolCallOnly(log);
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      const queued = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      await entered.opened;
      host.interrupt(first.runId);
      await first.outcome;
      await settle();
      expect(settlements).toHaveLength(0);
      await host.submit({ runId: first.runId, subagent: 'worker', text: 'A3' });
      await queued;
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.text).toMatch(/Its closing message:\nA$/);
      await host.close();
    });

    it('結算之後是新的一段：上一段的回覆不撿', async () => {
      let round = 0;
      const { host, settlements } = setup((_text, _signal, log) => {
        round += 1;
        if (round === 1) reply(log, '第一段的結論');
        else truncatedToolCallOnly(log);
      });
      const first = host.start({ subagent: 'worker', text: '一' });
      await first.outcome;
      await host.submit({ runId: first.runId, subagent: 'worker', text: '二' });
      expect(settlements).toHaveLength(2);
      expect(settlements[0]?.text).toMatch(/Its closing message:\n第一段的結論$/);
      expect(settlements[1]?.text).toMatch(/It left no closing message\.$/);
      await host.close();
    });

    it('這一輪的 turn/start 連寫都寫不進去：沒有起點可依，不撿上一段的回覆', async () => {
      let round = 0;
      const { host, sessions, settlements } = setup((_text, _signal, log) => {
        round += 1;
        if (round === 1) reply(log, '第一段的結論');
      });
      const first = host.start({ subagent: 'worker', text: '一' });
      await first.outcome;
      const log = sessions.get({ kind: 'subagent', runId: first.runId })!;
      const append = log.append.bind(log) as (type: string, data: unknown) => unknown;
      (log as { append: unknown }).append = (type: string, data: unknown) => {
        if (type === 'turn/start') throw new Error('磁碟滿了');
        return append(type, data);
      };
      await host.submit({ runId: first.runId, subagent: 'worker', text: '二' });
      expect(settlements).toHaveLength(2);
      expect(settlements[1]?.reason).toBe('error');
      expect(settlements[1]?.text).toMatch(/It left no closing message\.$/);
      await host.close();
    });
  });

  describe('收尾前剛傳過結果：結尾文字換成省略的那一句（#2032）', () => {
    const OMITTED =
      'It sent you a message just before finishing, so its closing message is omitted.';
    const runIdOf = (log: SessionLog) => log.sessionId.slice('root-1/'.length);
    /** 一顆工具呼叫的前後兩筆，形狀同圍堵記的（`containment.ts` 的 `recordToolCall`）。 */
    const toolCall = (
      log: SessionLog,
      callId: string,
      name: string,
      body: () => void = () => {},
    ) => {
      log.append('tool/call', { callId, name, arguments: '{}' });
      body();
      log.append('tool/result', { callId, isError: false });
    };
    /** 照 send_message 工具：先記 `tool/call`，工具本體裡送達，再記結果。 */
    const sendToParent = (host: BackgroundSubagentHost, log: SessionLog, message: string) =>
      toolCall(log, `send-${message}`, 'send_message', () =>
        host.sendToParent({ runId: runIdOf(log), targetId: 'root-1', message }),
      );

    it('傳完就收尾：沒有結尾全文，換成省略的那一句；摘要不變', async () => {
      const made = setup((_text, _signal, log) => {
        sendToParent(made.host, log, '結果：三個檔案');
        reply(log, '結果：三個檔案（收尾）');
      });
      const { host } = made;
      const started = host.start({ subagent: 'worker', text: '查' });
      await started.outcome;
      expect(made.messages).toHaveLength(1);
      expect(made.settlements[0]?.text).toBe(
        `Background subagent ${started.runId} finished and will do no further work unless you send it more.` +
          `\n\n${OMITTED}`,
      );
      await host.close();
    });

    it('傳完又叫了工具才收尾：結尾全文照附', async () => {
      const made = setup((_text, _signal, log) => {
        sendToParent(made.host, log, '先報一聲');
        toolCall(log, 'read-1', 'read_file');
        reply(log, '讀完了：結論是 B');
      });
      const { host } = made;
      await host.start({ subagent: 'worker', text: '查' }).outcome;
      expect(made.settlements[0]?.text).toMatch(/\n\nIts closing message:\n讀完了：結論是 B$/);
      await host.close();
    });

    it('沒傳過：附結尾全文', async () => {
      const made = setup((_text, _signal, log) => {
        toolCall(log, 'read-1', 'read_file');
        reply(log, '結論是 A');
      });
      await made.host.start({ subagent: 'worker', text: '查' }).outcome;
      expect(made.messages).toEqual([]);
      expect(made.settlements[0]?.text).toMatch(/\n\nIts closing message:\n結論是 A$/);
      await made.host.close();
    });

    it('傳完之後收件匣領走一則插話：結尾全文照附', async () => {
      const sent = gate();
      const steered = gate();
      const made = setup(async (_text, _signal, log, inbox) => {
        sendToParent(made.host, log, '先報一聲');
        sent.open();
        await steered.opened;
        expect((await inbox.claim()).map((message) => message.text)).toEqual([
          'Agent root-1 sent a message: 也看 c.ts',
        ]);
        reply(log, 'c.ts 也沒問題');
      });
      const { host } = made;
      const started = host.start({ subagent: 'worker', text: '查' });
      await sent.opened;
      void host.send({ runId: started.runId, message: '也看 c.ts' });
      steered.open();
      await started.outcome;
      expect(made.settlements[0]?.text).toMatch(/\n\nIts closing message:\nc\.ts 也沒問題$/);
      await host.close();
    });

    it('傳完之後窗口關了才到的插話排成同一段的下一輪：結尾全文照附', async () => {
      const closedWindow = gate();
      const hold = gate();
      const made = setup(async (text, _signal, log, inbox) => {
        if (text.startsWith('Agent')) {
          reply(log, '第二輪的結論');
          return;
        }
        sendToParent(made.host, log, '先報一聲');
        expect(await inbox.finish()).toEqual([]);
        closedWindow.open();
        await hold.opened;
        reply(log, '第一輪收尾');
      });
      const { host } = made;
      const started = host.start({ subagent: 'worker', text: '查' });
      await closedWindow.opened;
      const next = host.send({ runId: started.runId, message: '也看 c.ts' });
      hold.open();
      await started.outcome;
      await next;
      // 一段裡跑了兩輪，只結算一次；第二輪開頭只有 `turn/start`，沒有領走的 `user/message`。
      expect(made.settlements).toHaveLength(1);
      expect(made.settlements[0]?.text).toMatch(/\n\nIts closing message:\n第二輪的結論$/);
      await host.close();
    });

    it('上一段傳過、這一段沒傳：這一段的結尾全文照附（不帶到下一段）', async () => {
      const made = setup((text, _signal, log) => {
        if (text === '查') {
          sendToParent(made.host, log, '第一段的結果');
          reply(log, '第一段收尾');
        } else reply(log, '第二段的結論');
      });
      const { host } = made;
      const started = host.start({ subagent: 'worker', text: '查' });
      await started.outcome;
      await host.send({ runId: started.runId, message: '再查一次' });
      expect(
        made.settlements.map((settlement) => settlement.text.split('\n\n').slice(1).join('\n\n')),
      ).toEqual([OMITTED, 'Its closing message:\n第二段的結論']);
      await host.close();
    });
  });

  describe('結算之前先落盤（#1565）', () => {
    const childOf = (runId: string) => `root-1/${runId}`;

    it('通知主對話之前，子代理自己的日誌已經排空到 turn/end（最後一次排空看到的是 turn/end）', async () => {
      const { host, sessions, order } = setup((_text, _signal, log) => reply(log, '查到了'));
      let runId = '';
      sessions.onFlush((log) => {
        if (log.sessionId === childOf(runId)) {
          order.push(`flush:${log.events.at(-1)?.type}`);
        }
        return Promise.resolve();
      });
      const started = host.start({ subagent: 'worker', text: '查' });
      runId = started.runId;
      await started.outcome;
      expect(order).toEqual(['flush:turn/end', `notified:${runId}`]);
      await host.close();
    });

    it('排空失敗：只講一聲（含編號與原因），結算照發、這一輪的下場不受影響', async () => {
      const { host, sessions, settlements, warnings } = setup((_text, _signal, log) =>
        reply(log, '查到了'),
      );
      let runId = '';
      sessions.onFlush((log) =>
        log.sessionId === childOf(runId)
          ? Promise.reject(new Error('磁碟滿了'))
          : Promise.resolve(),
      );
      const started = host.start({ subagent: 'worker', text: '查' });
      runId = started.runId;
      const outcome = await Promise.race([
        started.outcome,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('排空失敗卡住了結算')), 3000),
        ),
      ]);
      expect(outcome).toEqual({ ok: true });
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.text).toContain('查到了');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(runId);
      expect(warnings[0]).toContain('磁碟滿了');
      expect(warnings[0]).toContain('結算前的最後一次落盤失敗');
      await host.close();
    });

    it('排空期間到的話：這一輪不發結算，排成下一輪，跑完那一輪才通知、只一則', async () => {
      const held = gate();
      const release = gate();
      const { host, sessions, settlements, order } = setup((text, _signal, log) =>
        reply(log, `回覆：${text}`),
      );
      let runId = '';
      let flushes = 0;
      sessions.onFlush(async (log) => {
        if (log.sessionId !== childOf(runId)) return;
        flushes += 1;
        order.push(`flush-${String(flushes)}`);
        if (flushes === 1) {
          held.open();
          await release.opened;
        }
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      runId = first.runId;
      await held.opened;
      // 第一輪正卡在最後一次排空：這時到的話排成下一輪。
      const second = host.submit({ runId, subagent: 'worker', text: 'A2' });
      await settle();
      expect(settlements).toHaveLength(0);
      release.open();
      await Promise.all([first.outcome, second]);
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.text).toContain('回覆：A2');
      expect(order).toEqual(['flush-1', 'flush-2', `notified:${runId}`]);
      await host.close();
    });

    it('interrupt 落在排空期間（#4065）：沒領走的插話與排著的輪次都不起跑，下一次 submit 才照順序續', async () => {
      const held = gate();
      const release = gate();
      const scripted: string[] = [];
      let runId = '';
      const { host, sessions } = setup((text, _signal, log) => {
        scripted.push(text);
        reply(log, `回覆：${text}`);
        if (text === 'A1') void host.send({ runId, message: '欠著的話' });
      });
      let flushes = 0;
      sessions.onFlush(async (log) => {
        if (log.sessionId !== childOf(runId)) return;
        flushes += 1;
        if (flushes === 1) {
          held.open();
          await release.opened;
        }
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      runId = first.runId;
      await held.opened;
      expect(host.interrupt(runId)).toBe(true);
      const queuedSettled = first.outcome;
      release.open();
      await queuedSettled;
      await settle();
      expect(scripted).toEqual(['A1']);
      expect(host.statuses()).toEqual([{ runId, status: 'idle', pending: 1 }]);
      await host.submit({ runId, subagent: 'worker', text: 'A2' });
      expect(scripted).toHaveLength(3);
      expect(scripted[1]).toContain('欠著的話');
      expect(scripted[2]).toBe('A2');
      await host.close();
    });

    function startRoundIgnoringAbort(options: { readonly turnClock?: TurnClock } = {}) {
      const entered = gate();
      const release = gate();
      const scripted: string[] = [];
      const run = setup(async (text) => {
        scripted.push(text);
        if (text === 'A1') {
          entered.open();
          await release.opened;
        }
      }, options);
      const first = run.host.start({ subagent: 'worker', text: 'A1' });
      return { ...run, scripted, entered, release, first, runId: first.runId };
    }
    const endReasons = (sessions: SessionRegistry, runId: string) =>
      sessions
        .get({ kind: 'subagent', runId })!
        .events.filter((event) => event.type === 'turn/end')
        .map((event) => event.data);
    function manualClock() {
      const callbacks: (() => void)[] = [];
      const turnClock: TurnClock = {
        timeoutMs: 1000,
        timers: { set: (callback) => callbacks.push(callback), clear: () => {} },
      };
      return { turnClock, expireFirstRound: () => callbacks[0]!() };
    }

    it('按停、送話、再按停（#4366）：排著的那一句不開跑、狀態翻成閒著；再送一句，兩句照順序跑', async () => {
      const { host, scripted, entered, release, first, runId } = startRoundIgnoringAbort();
      await entered.opened;
      expect(host.interrupt(runId)).toBe(true);
      const queued = host.submit({ runId, subagent: 'worker', text: 'B' });
      expect(host.interrupt(runId)).toBe(true);
      release.open();
      await first.outcome;
      await settle();
      expect(scripted).toEqual(['A1']);
      expect(host.statuses()).toEqual([{ runId, status: 'idle', pending: 1 }]);
      const next = host.submit({ runId, subagent: 'worker', text: 'C' });
      expect(await queued).toEqual({ ok: true });
      expect(await next).toEqual({ ok: true });
      expect(scripted).toEqual(['A1', 'B', 'C']);
      await host.close();
    });

    it('第一次按停前沒領走的插話，退回佇列後也停得住（#4366）', async () => {
      const { host, scripted, entered, release, first, runId } = startRoundIgnoringAbort();
      await entered.opened;
      void host.send({ runId, message: '插話' });
      host.interrupt(runId);
      const queued = host.submit({ runId, subagent: 'worker', text: 'B' });
      host.interrupt(runId);
      release.open();
      await first.outcome;
      await settle();
      expect(scripted).toEqual(['A1']);
      const next = host.submit({ runId, subagent: 'worker', text: 'C' });
      await Promise.all([queued, next]);
      expect(scripted).toEqual(['A1', 'Agent root-1 sent a message: 插話', 'B', 'C']);
      await host.close();
    });

    it('按停、送話、不再按停：那一句照樣開跑', async () => {
      const { host, scripted, entered, release, runId } = startRoundIgnoringAbort();
      await entered.opened;
      host.interrupt(runId);
      const queued = host.submit({ runId, subagent: 'worker', text: 'B' });
      release.open();
      expect(await queued).toEqual({ ok: true });
      expect(scripted).toEqual(['A1', 'B']);
      await host.close();
    });

    it('連按兩次停、中間沒送話：第二次是 no-op，不多送狀態', async () => {
      const { host, sessions, published, entered, release, first, runId } =
        startRoundIgnoringAbort();
      await entered.opened;
      host.interrupt(runId);
      const before = [...published];
      expect(host.interrupt(runId)).toBe(true);
      expect(published).toEqual(before);
      release.open();
      await first.outcome;
      expect(endReasons(sessions, runId)).toEqual([
        { reason: { kind: 'aborted', cause: { kind: 'parent' } } },
      ]);
      await host.close();
    });

    it('按停、送話之後時鐘到點：什麼都不做，那一句照跑、原因仍是 parent', async () => {
      const clock = manualClock();
      const { host, sessions, scripted, entered, release, runId } = startRoundIgnoringAbort(clock);
      await entered.opened;
      host.interrupt(runId);
      const queued = host.submit({ runId, subagent: 'worker', text: 'B' });
      clock.expireFirstRound();
      release.open();
      expect(await queued).toEqual({ ok: true });
      expect(scripted).toEqual(['A1', 'B']);
      expect(endReasons(sessions, runId)[0]).toEqual({
        reason: { kind: 'aborted', cause: { kind: 'parent' } },
      });
      await host.close();
    });

    it('時鐘到點之後送話、再按停：那一句停得住，原因仍是 hook（#4366）', async () => {
      const clock = manualClock();
      const { host, sessions, scripted, entered, release, first, runId } =
        startRoundIgnoringAbort(clock);
      await entered.opened;
      clock.expireFirstRound();
      void host.submit({ runId, subagent: 'worker', text: 'B' });
      expect(host.interrupt(runId)).toBe(true);
      release.open();
      await first.outcome;
      await settle();
      expect(scripted).toEqual(['A1']);
      expect(endReasons(sessions, runId)).toEqual([
        { reason: { kind: 'aborted', cause: { kind: 'hook', reason: TURN_TIMEOUT_REASON } } },
      ]);
      await host.close();
    });

    it('close() 落在排空期間：沒領走的插話不在關閉之後再跑一輪，也不發結算（同「host 關閉時欠著的話不再開跑」）', async () => {
      const held = gate();
      const release = gate();
      const scripted: string[] = [];
      let runId = '';
      const { host, sessions, settlements, order } = setup((text, _signal, log) => {
        scripted.push(text);
        reply(log, `回覆：${text}`);
        // 這一輪還在跑的時候到的話是插話；fake agent 不領，所以結算前會退回成排著的輪次。
        if (text === 'A1') void host.send({ runId, message: '欠著的話' });
      });
      let flushes = 0;
      sessions.onFlush(async (log) => {
        if (log.sessionId !== childOf(runId)) return;
        flushes += 1;
        order.push(`flush-${String(flushes)}`);
        if (flushes === 1) {
          held.open();
          await release.opened;
        }
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      runId = first.runId;
      await held.opened;
      // 這一輪已經跑完、不在 #running，卡在最後一次排空：子代理還在 #busy。
      order.push('close-called');
      const closing = host.close();
      release.open();
      await closing;
      await first.outcome;
      expect(scripted).toEqual(['A1']);
      expect(settlements).toHaveLength(0);
      expect(order).toEqual(['flush-1', 'close-called']);
    });
  });

  describe('等背景子代理停下來（#1575 N0372）', () => {
    const childOf = (runId: string) => `root-1/${runId}`;
    /** 3 秒內沒兌現就當它卡住：讓「不該卡住」的那幾條明確紅，不靠 5 秒逾時。 */
    const within = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('卡住了')), 3000)),
      ]);

    it('沒有任何在推進的：立刻回 false', async () => {
      const { host } = setup(() => {});
      expect(await within(host.whenChildrenSettled())).toBe(false);
      await host.close();
    });

    it('有一輪在跑：不兌現，那一輪收完（並已通知）才兌現 true；host 沒給 onStatus 也被喚醒', async () => {
      const hold = gate();
      const { host, order } = setup(async () => hold.opened);
      const started = host.start({ subagent: 'worker', text: '查' });
      await settle();
      let resolved = false;
      const waiting = host.whenChildrenSettled().then((waited) => {
        resolved = true;
        order.push('waiter-resumed');
        return waited;
      });
      await settle();
      expect(resolved).toBe(false);
      hold.open();
      expect(await within(waiting)).toBe(true);
      await started.outcome;
      expect(order).toEqual([`notified:${started.runId}`, 'waiter-resumed']);
      await host.close();
    });

    it('結算前的最後一次排空期間也算在推進：排空放行才兌現（#1565 留下的那段空檔）', async () => {
      const held = gate();
      const release = gate();
      let runId = '';
      const { host, sessions } = setup((_text, _signal, log) => reply(log, '查到了'));
      sessions.onFlush(async (log) => {
        if (log.sessionId !== childOf(runId)) return;
        held.open();
        await release.opened;
      });
      const started = host.start({ subagent: 'worker', text: '查' });
      runId = started.runId;
      await held.opened;
      // 這一輪已經跑完、不在 #running，卡在排空：子代理還在 #busy。
      let resolved = false;
      const waiting = host.whenChildrenSettled().then((waited) => {
        resolved = true;
        return waited;
      });
      await settle();
      expect(resolved).toBe(false);
      release.open();
      expect(await within(waiting)).toBe(true);
      await host.close();
    });

    it('被中斷而暫停、還排著輪次的不等（閒著停放）；不能用 idle()，它會被這種排著的卡住', async () => {
      const entered = gate();
      const { host } = setup(async (text, signal) => {
        if (text === 'A1') {
          entered.open();
          await waitAbort(signal);
        }
      });
      const first = host.start({ subagent: 'worker', text: 'A1' });
      await entered.opened;
      const second = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
      host.interrupt(first.runId);
      await first.outcome;
      expect(host.hasRunning()).toBe(false);
      expect(await within(host.whenChildrenSettled())).toBe(false);
      await host.close();
      await second;
    });

    it('signal 舉起：不再等，也不留下等的人；一開始就舉起的不等', async () => {
      const hold = gate();
      const { host } = setup(async () => hold.opened);
      host.start({ subagent: 'worker', text: '查' });
      await settle();
      const controller = new AbortController();
      const waiting = host.whenChildrenSettled(controller.signal);
      await settle();
      controller.abort();
      expect(await within(waiting)).toBe(true);
      const already = new AbortController();
      already.abort();
      expect(await within(host.whenChildrenSettled(already.signal))).toBe(false);
      hold.open();
      await host.close();
    });

    it('控制面（給 wire 用）轉出同一個等法：signal 原樣帶過去', async () => {
      const hold = gate();
      const { host } = setup(async () => hold.opened);
      host.start({ subagent: 'worker', text: '查' });
      await settle();
      const controller = new AbortController();
      const waiting = host.control.whenChildrenSettled(controller.signal);
      await settle();
      controller.abort();
      expect(await within(waiting)).toBe(true);
      expect(await within(host.control.whenChildrenSettled(controller.signal))).toBe(false);
      hold.open();
      await host.close();
    });

    it('兩個人同時在等：一起被喚醒', async () => {
      const hold = gate();
      const { host } = setup(async () => hold.opened);
      host.start({ subagent: 'worker', text: '查' });
      await settle();
      const both = Promise.all([host.whenChildrenSettled(), host.whenChildrenSettled()]);
      hold.open();
      expect(await within(both)).toEqual([true, true]);
      await host.close();
    });
  });

  it('失敗、被中斷、撞到輸出上限：各自不同的摘要', async () => {
    const failed = setup(() => {
      throw new Error('模型掛了');
    });
    await failed.host.start({ subagent: 'worker', text: '查' }).outcome;
    expect(failed.settlements[0]?.summary).toMatch(/ failed before it finished\.$/);
    expect(failed.settlements[0]?.reason).toBe('error');

    const entered = gate();
    const stopped = setup(async (_text, signal) => {
      entered.open();
      await waitAbort(signal);
    });
    const slow = stopped.host.start({ subagent: 'worker', text: '慢' });
    await entered.opened;
    stopped.host.interrupt(slow.runId);
    await slow.outcome;
    expect(stopped.settlements[0]?.summary).toMatch(/ was stopped before it finished\.$/);
    expect(stopped.settlements[0]?.reason).toBe('aborted');
    expect(stopped.settlements[0]?.cause).toEqual({ kind: 'parent' });

    const full = setup((_text, _signal, log) =>
      reply(log, '寫到一半', { finish_reason: 'length' }),
    );
    await full.host.start({ subagent: 'worker', text: '長' }).outcome;
    expect(full.settlements[0]?.summary).toMatch(/ ran out of room before it finished\.$/);
    expect(full.settlements[0]?.reason).toBe('max-tokens');
    expect(full.settlements[0]).not.toHaveProperty('cause');
    expect(full.settlements[0]?.text).toContain('寫到一半');
    await Promise.all([failed.host.close(), stopped.host.close(), full.host.close()]);
  });

  it('中止先判，蓋過輸出上限', async () => {
    const entered = gate();
    const { host, settlements } = setup(async (_text, signal, log) => {
      reply(log, '寫到一半', { finish_reason: 'length' });
      entered.open();
      await waitAbort(signal);
    });
    const started = host.start({ subagent: 'worker', text: '長' });
    await entered.opened;
    host.interrupt(started.runId);
    await started.outcome;
    expect(settlements[0]?.summary).toMatch(/ was stopped before it finished\.$/);
    expect(settlements[0]?.reason).toBe('aborted');
    await host.close();
  });

  it('還有輪次排著就不算結算：排著的做完才通知，一則', async () => {
    const hold = gate();
    const { host, settlements } = setup(async (text) => {
      if (text === 'A1') await hold.opened;
    });
    const first = host.start({ subagent: 'worker', text: 'A1' });
    const second = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
    await settle();
    expect(settlements).toHaveLength(0);
    hold.open();
    await Promise.all([first.outcome, second]);
    expect(settlements).toHaveLength(1);
    await host.close();
  });

  it('被中斷而暫停、還有排著的：不算結算；恢復跑完才通知', async () => {
    const entered = gate();
    const { host, settlements } = setup(async (text, signal) => {
      if (text === 'A1') {
        entered.open();
        await waitAbort(signal);
      }
    });
    const first = host.start({ subagent: 'worker', text: 'A1' });
    const queued = host.submit({ runId: first.runId, subagent: 'worker', text: 'A2' });
    await entered.opened;
    host.interrupt(first.runId);
    await first.outcome;
    await settle();
    expect(settlements).toHaveLength(0);
    const resumed = host.submit({ runId: first.runId, subagent: 'worker', text: 'A3' });
    await Promise.all([queued, resumed]);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.summary).toMatch(/ finished and will do no further work/);
    await host.close();
  });

  it('每一段都通知：結算之後再收到一句話，跑完又通知一次', async () => {
    const { host, settlements } = setup(() => undefined);
    const first = host.start({ subagent: 'worker', text: '一' });
    await first.outcome;
    await host.submit({ runId: first.runId, subagent: 'worker', text: '二' });
    expect(settlements.map((settlement) => settlement.runId)).toEqual([first.runId, first.runId]);
    await host.close();
  });

  it('兩個子代理各自結算各自的通知', async () => {
    const { host, settlements } = setup(() => undefined);
    const a = host.start({ subagent: 'worker', text: 'a' });
    const b = host.start({ subagent: 'worker', text: 'b' });
    await Promise.all([a.outcome, b.outcome]);
    expect(settlements.map((settlement) => settlement.runId).sort()).toEqual(
      [a.runId, b.runId].sort(),
    );
    await host.close();
  });

  it('通知送不出去（onSettled 拋錯）：只講一聲，這一輪的下場不受影響', async () => {
    const { host, warnings } = setup(() => undefined, { throwOnSettled: true });
    const started = host.start({ subagent: 'worker', text: '查' });
    expect(await started.outcome).toEqual({ ok: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(started.runId);
    expect(warnings[0]).toContain('主對話收線了');
    await host.close();
  });

  it('沒有人接（沒給 onSettled）：照常跑完，不通知也不報錯', async () => {
    const sessions = new SessionRegistry('root-1');
    const agent = fakeBackgroundAgent({
      streamEvents: () => Promise.resolve((async function* () {})() as never),
    });
    const host = new BackgroundSubagentHost({ sessions, compile: () => agent });
    expect(await host.start({ subagent: 'worker', text: '查' }).outcome).toEqual({ ok: true });
    await host.close();
  });
});

// ───────────────────────────── 往上傳訊 ─────────────────────────────

describe('sendToParent（#849）', () => {
  function setup(options: { readonly withPort?: boolean } = {}) {
    const sessions = new SessionRegistry('root-1');
    const messages: BackgroundAgentMessage[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents() {
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      ...(options.withPort !== false && { onMessage: (message) => messages.push(message) }),
    });
    return { host, messages };
  }

  it('直接 parent：出口收到寄件人是子代理自己會話 id 的一則', async () => {
    const { host, messages } = setup();
    const { runId, outcome } = host.start({ subagent: 'w', text: '幹活' });
    await outcome;
    host.sendToParent({ runId, targetId: 'root-1', message: '半路發現' });
    expect(messages).toEqual([
      {
        runId,
        sessionId: `root-1/${runId}`,
        text: `Agent root-1/${runId} sent a message: 半路發現`,
      },
    ]);
    await host.close();
  });

  it('出口在建構時的非同步環境裡跑，不繼承呼叫端（子代理的工具呼叫）的環境', async () => {
    const context = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const settledSeen: (string | undefined)[] = [];
    const sessions = new SessionRegistry('root-1');
    const agent = fakeBackgroundAgent({
      async streamEvents() {
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      onMessage: () => seen.push(context.getStore()),
      onSettled: () => settledSeen.push(context.getStore()),
    });
    const { runId, outcome } = host.start({ subagent: 'w', text: '幹活' });
    await outcome;
    context.run('子代理的工具呼叫', () =>
      host.sendToParent({ runId, targetId: 'root-1', message: '喂' }),
    );
    expect(seen).toEqual([undefined]);
    // 結算通知同一條規矩：從迴圈的環境叫，看不到任何呼叫端的環境。
    expect(settledSeen.every((store) => store === undefined)).toBe(true);
    await host.close();
  });

  it('只認直接 parent：兄弟、自己、不存在的編號、空字串都拒絕，出口一則都沒收到', async () => {
    const { host, messages } = setup();
    const a = host.start({ subagent: 'w', text: '甲' });
    const b = host.start({ subagent: 'w', text: '乙' });
    await Promise.all([a.outcome, b.outcome]);
    for (const targetId of [b.runId, a.runId, `root-1/${b.runId}`, 'bg-000000000000', '']) {
      expect(() => host.sendToParent({ runId: a.runId, targetId, message: '喂' })).toThrow(
        '不是你的直接 parent',
      );
    }
    expect(messages).toEqual([]);
    await host.close();
  });

  it('寄件人必須是這個 host 認得的背景子代理', async () => {
    const { host, messages } = setup();
    expect(() =>
      host.sendToParent({ runId: 'bg-000000000000', targetId: 'root-1', message: '喂' }),
    ).toThrow('不是這個主對話派出去的背景子代理');
    expect(messages).toEqual([]);
    await host.close();
  });

  it('沒有出口：拋，說明主對話收不到，不假裝送到', async () => {
    const { host } = setup({ withPort: false });
    const { runId, outcome } = host.start({ subagent: 'w', text: '幹活' });
    await outcome;
    expect(() => host.sendToParent({ runId, targetId: 'root-1', message: '喂' })).toThrow(
      '收不到訊息',
    );
    await host.close();
  });

  it('host 關閉之後：拋', async () => {
    const { host, messages } = setup();
    const { runId, outcome } = host.start({ subagent: 'w', text: '幹活' });
    await outcome;
    await host.close();
    expect(() => host.sendToParent({ runId, targetId: 'root-1', message: '喂' })).toThrow('關閉');
    expect(messages).toEqual([]);
  });

  it('withReturnGuidance：指引逐字，parent id 帶引號', () => {
    expect(withReturnGuidance('幹活', 'root-1')).toBe(
      '幹活\n\nYour parent agent id is "root-1". Before you finish, send your result to that agent with ' +
        'send_message({ agent_id: "root-1", message: "<self-contained result>" }). The parent shares ' +
        'your workspace but does not automatically receive your transcript, tool output, or reasoning. Send ' +
        'earlier messages as well when a finding changes what the parent should do next; sending a message ' +
        'does not end your turn.',
    );
  });
});

// ───────────────────────────── 關閉 ─────────────────────────────

describe('close 中止進行中的輪（#841）', () => {
  function setup() {
    const sessions = new SessionRegistry('root-1');
    const started: string[] = [];
    const aborted: string[] = [];
    const settled: BackgroundSettlement[] = [];
    const agent = fakeBackgroundAgent({
      async streamEvents(input, config) {
        const text = String(
          (input as unknown as { messages: { content: unknown }[] }).messages.at(-1)?.content,
        );
        const runId = config.configurable[BACKGROUND_SESSION_CONFIG_KEY] as string;
        const signal = config.configurable[TURN_CANCEL_CONFIG_KEY] as AbortSignal;
        started.push(text);
        // 永遠不自己結束，只有被中止才放行。
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted.push(runId);
              resolve();
            },
            { once: true },
          );
        });
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      onSettled: (settlement) => settled.push(settlement),
    });
    return { host, started, aborted, settled };
  }

  it('進行中的輪被中止，close 不會等一個永遠不結束的子代理；結算是 aborted', async () => {
    const { host, started, aborted, settled } = setup();
    const { runId, outcome } = host.start({ subagent: 'w', text: '卡住的' });
    while (started.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    await host.close();
    expect(aborted).toEqual([runId]);
    expect(await outcome).toEqual({ ok: true });
    expect(settled.map((each) => each.summary)).toEqual([settlementSummary(runId, 'aborted')]);
  });

  it('封存的主對話（#633）：一開輪就擋，話不進圖、圖一次都沒叫；那一輪以 blocked 收，結算原因是 refusal', async () => {
    const sessions = new SessionRegistry('root-1');
    const settlements: BackgroundSettlement[] = [];
    let called = 0;
    const agent = fakeBackgroundAgent({
      async streamEvents() {
        called += 1;
        return (async function* () {})() as never;
      },
    });
    const host = new BackgroundSubagentHost({
      sessions,
      compile: () => agent,
      isArchived: () => true,
      onSettled: (settlement) => settlements.push(settlement),
    });
    const { runId, outcome } = host.start({ subagent: 'w', text: '幹活' });
    expect(await outcome).toEqual({ ok: true });
    await host.close();
    expect(called).toBe(0);
    const log = sessions.get({ kind: 'subagent', runId })!;
    expect(log.events.filter((event) => event.type === 'turn/end').map((e) => e.data)).toEqual([
      { reason: { kind: 'blocked' } },
    ]);
    expect(settlements.map((each) => each.reason)).toEqual(['refusal']);
    expect(settlements.map((each) => each.summary)).toEqual([settlementSummary(runId, 'refusal')]);
  });

  it('settlementSummary：五種原因各一句，refusal 是固定原文', () => {
    expect(settlementSummary('r1', 'refusal')).toBe('Background subagent r1 declined the task.');
    const texts = (['completed', 'aborted', 'max-tokens', 'error', 'refusal'] as const).map(
      (reason) => settlementSummary('r1', reason),
    );
    expect(new Set(texts).size).toBe(5);
  });

  it('剛派出去、迴圈還沒撿起來就關閉：這一輪不開跑，交回沒跑成', async () => {
    const { host, started } = setup();
    const { outcome } = host.start({ subagent: 'w', text: '還沒開始' });
    await host.close();
    expect(started).toEqual([]);
    expect(await outcome).toMatchObject({ ok: false });
  });

  it('排在後面的輪不再跑：關閉之後只有已經在跑的那一輪被中止收尾', async () => {
    const { host, started } = setup();
    const { runId, outcome } = host.start({ subagent: 'w', text: '第一輪' });
    while (started.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    const queued = host.send({ runId, message: '第二輪' });
    await host.close();
    await outcome;
    // 第一輪還在跑的時候送的話是插話：沒領走就被中止收尾，退回成排著的輪次，關閉了所以不開跑。
    expect(started).toEqual(['第一輪']);
    expect(await queued).toEqual({ ok: true });
  });
});
