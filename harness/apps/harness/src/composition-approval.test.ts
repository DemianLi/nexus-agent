import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  APPROVAL_NO_CHANNEL,
  APPROVAL_POLICY_NEVER,
  createApprovalGateMiddleware,
  gateRulesListener,
  HUMAN_INPUT_CONFIG_KEY,
  NO_HUMAN_INPUT,
  type ApprovalChannel,
  type ApprovalJudgeFactory,
  type PreToolListener,
} from '@nexus/core';
import type { Json } from '@nexus/host-bridge';
import { SANDBOX_ESCALATION_TOOL_NAME } from '@nexus/plugin-sandbox-policy';
import { describe, expect, it, vi } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { createCompositionApprovalJudge, settlementOf } from './composition-approval.js';
import type { SessionLogLink } from './composition-session-store.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { ScriptedChatModel } from './scripted-model.js';
import { runServe } from './serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';

const entry = (value: PreToolListener) => ({ value, origin: { name: 'x', id: 'x' } as never });
const rules = entry(
  gateRulesListener(
    { rules: [{ match: { kind: 'any' }, decision: 'ask', reason: ['看看'] }] },
    () => undefined,
  ),
);
const EXEC = { name: 'rm', args: { path: '/secret' }, callId: 'c' };
const HUMAN: ApprovalChannel = { kind: 'human' };

function fakeLink(answer: (method: string, payload: Json) => Json | Error) {
  const sent: [string, Json][] = [];
  const link: SessionLogLink = {
    async send(method, payload) {
      sent.push([method, payload]);
      const result = answer(method, payload);
      const reply = result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      reply.catch(() => undefined);
      return { reply };
    },
  };
  return { link, sent };
}

const around = (channel: ApprovalChannel = HUMAN) => ({
  channel,
  humanUnavailable: vi.fn(() => false),
  policy: vi.fn(() => 'ask' as const),
});

const allowing = (method: string): Json => (method === 'approval_gates' ? null : { kind: 'run' });

describe('組合模式的核准判斷', () => {
  it('鏈只送一次，之後每次只問；不送參數，登記插件名查得到才帶', async () => {
    const { link, sent } = fakeLink(allowing);
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], (name) =>
      name === 'rm' ? 'fs' : undefined,
    );
    await Promise.all([judge(EXEC, around()), judge({ ...EXEC, name: 'ls' }, around())]);

    expect(sent.map(([method]) => method)).toEqual([
      'approval_gates',
      'approval_judge',
      'approval_judge',
    ]);
    const asked = { chain: 1, channel: 'human', humanUnavailable: false, policy: 'ask' };
    expect(sent[1]![1]).toEqual({ ...asked, name: 'rm', owner: 'fs', callId: 'c' });
    expect(sent[2]![1]).toEqual({ ...asked, name: 'ls', callId: 'c' });
  });

  it('規則給函式的：每次呼叫讀一次，內容換了送新的一條鏈，沒換不重送', async () => {
    const { link, sent } = fakeLink(allowing);
    let reason = '甲';
    const live = gateRulesListener(
      () => ({ rules: [{ match: { kind: 'any' }, decision: 'ask', reason: [reason] }] }),
      () => undefined,
    );
    const judge = createCompositionApprovalJudge(link, () => undefined)(
      [entry(live)],
      () => undefined,
    );
    await judge(EXEC, around());
    await judge(EXEC, around());
    reason = '乙';
    await judge(EXEC, around());
    expect(sent.map(([method]) => method)).toEqual([
      'approval_gates',
      'approval_judge',
      'approval_judge',
      'approval_gates',
      'approval_judge',
    ]);
    expect(JSON.stringify(sent[3]![1])).toContain('乙');
    expect(sent[4]![1]).toMatchObject({ chain: 2 });
  });

  it('補判帶 recheck；空的 callId 不帶', async () => {
    const { link, sent } = fakeLink(allowing);
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    await judge({ ...EXEC, callId: '' }, { ...around(), recheck: true });
    expect(sent[1]![1]).toEqual({
      chain: 1,
      name: 'rm',
      recheck: true,
      channel: 'human',
      humanUnavailable: false,
      policy: 'ask',
    });
  });

  it('判回沒有管道、這次呼叫沒人可問時，理由說的是呼叫；送出去的請求不變', async () => {
    const { link, sent } = fakeLink((method) =>
      method === 'approval_gates' ? null : { kind: 'refuse', cause: 'no-channel', because: '看看' },
    );
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    const ran = vi.fn();
    const wrap = createApprovalGateMiddleware([rules], HUMAN, undefined, undefined, judge)
      .wrapToolCall as unknown as (request: unknown, handler: unknown) => Promise<unknown>;
    const result = await wrap(
      {
        toolCall: { name: 'rm', args: EXEC.args, id: 'c' },
        runtime: { configurable: { [HUMAN_INPUT_CONFIG_KEY]: NO_HUMAN_INPUT } },
      },
      ran,
    );

    expect(ran).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain(
      '看看，但這一次呼叫沒有人可以回答，所以沒有執行。這不是有人拒絕了它——是沒有可用的核准管道。',
    );
    expect(sent[1]![1]).toEqual({
      chain: 1,
      name: 'rm',
      callId: 'c',
      channel: 'human',
      humanUnavailable: true,
      policy: 'ask',
    });
  });

  it('管道不是 human 時不讀政策、也不讀問不問得到人', async () => {
    const { link, sent } = fakeLink(allowing);
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    const seen = around({ kind: 'policy-never' });
    await judge(EXEC, seen);
    expect(seen.humanUnavailable).not.toHaveBeenCalled();
    expect(seen.policy).not.toHaveBeenCalled();
    expect(sent[1]![1]).toMatchObject({ channel: 'policy-never', policy: 'ask' });
  });

  it('組合行程回錯就拋、不在這裡判；送鏈失敗的下一次重送', async () => {
    let failing = true;
    const { link, sent } = fakeLink((method) => {
      if (method === 'approval_gates' && failing) return new Error('橋斷了');
      return allowing(method);
    });
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    await expect(judge(EXEC, around())).rejects.toThrow(
      '組合行程沒有判出 "rm" 要不要核准，所以沒有執行：橋斷了',
    );
    failing = false;
    await expect(judge(EXEC, around())).resolves.toEqual({ kind: 'run' });
    expect(sent.map(([method]) => method)).toEqual([
      'approval_gates',
      'approval_gates',
      'approval_gates',
      'approval_judge',
    ]);
  });

  it('組合行程不認得這條鏈：換新號重送、再問一次', async () => {
    let dropped = false;
    const { link, sent } = fakeLink((method) => {
      if (method === 'approval_judge' && dropped) {
        dropped = false;
        return new Error('沒有這條鏈');
      }
      return allowing(method);
    });
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    await judge(EXEC, around());
    dropped = true;
    await expect(judge(EXEC, around())).resolves.toEqual({ kind: 'run' });
    expect(sent.map(([method, payload]) => [method, (payload as { chain: number }).chain])).toEqual(
      [
        ['approval_gates', 1],
        ['approval_judge', 1],
        ['approval_judge', 1],
        ['approval_gates', 2],
        ['approval_judge', 2],
      ],
    );
  });

  it('一位閘門都沒有的鏈就地放行，不走橋', async () => {
    const { link, sent } = fakeLink(allowing);
    const judge = createCompositionApprovalJudge(link, () => undefined)([], () => undefined);
    await expect(judge(EXEC, around())).resolves.toEqual({ kind: 'run' });
    expect(sent).toEqual([]);
  });

  it('看不懂的回覆也拋', async () => {
    const { link } = fakeLink((method) => (method === 'approval_gates' ? null : { kind: 'allow' }));
    const judge = createCompositionApprovalJudge(link, () => undefined)([rules], () => undefined);
    await expect(judge(EXEC, around())).rejects.toThrow('看不懂的判斷回覆');
  });

  it('鏈裡有函式閘門：整條在這裡判、不送任何呼叫、只說一次', async () => {
    const { link, sent } = fakeLink(allowing);
    const warn = vi.fn();
    const factory = createCompositionApprovalJudge(link, warn);
    const denying = entry(async () => ({ kind: 'deny', reason: '函式說不' }));
    const judge = factory([denying, rules], () => undefined);
    factory([denying], () => undefined);
    await expect(judge(EXEC, around())).resolves.toEqual({ kind: 'deny', reason: '函式說不' });
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('不問人就收掉的拒絕碼與稽核結局由原因推，不照抄回覆', () => {
    const refuse = (cause: string) =>
      settlementOf({ kind: 'refuse', because: 'b', cause, code: 'X', audit: 'allowed-once' });
    expect(refuse('channel-never')).toMatchObject({
      code: APPROVAL_POLICY_NEVER,
      audit: 'rejected',
    });
    expect(refuse('no-channel')).toMatchObject({ code: APPROVAL_NO_CHANNEL, audit: 'unavailable' });
    expect(refuse('policy-never')).toMatchObject({
      code: APPROVAL_POLICY_NEVER,
      audit: 'rejected',
    });
  });

  it.each<Json>([
    null,
    'run',
    [],
    {},
    { kind: 'ask' },
    { kind: 'deny', because: 'b' },
    { kind: 'refuse', because: 'b', cause: 'other' },
    { kind: 'refuse', cause: 'no-channel' },
  ])('回覆 %j 拋', (reply) => {
    expect(() => settlementOf(reply)).toThrow('看不懂的判斷回覆');
  });
});

it('組裝把工廠交給前景與背景兩顆閘門', async () => {
  const factory = vi.fn<ApprovalJudgeFactory>(() => async () => ({ kind: 'run' }));
  const built = await createNexusAgent({
    model: new ScriptedChatModel({ turns: [] }),
    plugins: [],
    agentLoop: 'native',
    approvalJudge: factory,
  });
  expect(factory).toHaveBeenCalledTimes(2);
  await built.dispose();
});

describe('只有 native 會要組合行程的核准連線', () => {
  it.each([
    { loop: 'langgraph', opened: 0 },
    { loop: 'native', opened: 1 },
  ])('$loop：要了 $opened 次', { timeout: SERVE_TEST_TIMEOUT_MS }, async ({ loop, opened }) => {
    const dir = await mkdtemp(join(tmpdir(), 'nca-'));
    const approval = vi.fn(() => fakeLink(allowing).link);
    const running = await runServe({
      argv: ['--agent-loop', loop],
      log: () => undefined,
      env: { [HARNESS_HOME_ENV]: join(dir, 'home') },
      conversation: {
        socketPath: join(dir, 's'),
        auth: { authenticate: () => OWNER_PRINCIPAL },
        boundThread: () => undefined,
        onTurn: () => undefined,
        approval,
      },
    });
    await running?.close();
    await rm(dir, { recursive: true, force: true });
    expect(approval).toHaveBeenCalledTimes(opened);
  });
});

it('組合行程對帳時不要判斷紀錄的那個工具名，就是升級工具的名字', () => {
  const port = readFileSync(
    new URL(
      '../../../native/sandbox-spawner/host/src/composition/approval_port.rs',
      import.meta.url,
    ),
    'utf8',
  );
  expect(port).toContain(`const UNGATED_TOOL: &str = "${SANDBOX_ESCALATION_TOOL_NAME}";`);
});
