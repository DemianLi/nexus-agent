/**
 * **收下之前照協定的嚴格宣告解析**（[#4167](https://github.com/DemianLi/nexus-agent/issues/4167)）。
 *
 * 各命令自己的檢查放行之後，`params` 還要過 `RPC_PARAM_SCHEMAS` 的嚴格解析；不過就回 `invalid_argument`，那件事不做。
 * 頂層多一格早就由 `wire-exact-params.test.ts` 那道擋，這裡打的是手寫檢查沒看的：巢狀物件裡多一格、聯集分支裡多一格、
 * 缺宣告要的欄位。每一處都有對照：同一個請求少了那一格照常受理，而且既有的訊息照舊。
 *
 * **零憑證、零外部連線**：模型是假 agent。
 */

import { readFileSync } from 'node:fs';

import type { SessionEvent } from '@nexus/core';
import type { RpcMethod } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { emptyCommandPoint, gate, loopbackRequest, TEST_BROWSER_AUTH } from './fixtures.js';
import { createWireHandler } from './wire-handler.js';
import type { WireHandler } from './wire-handler.js';
import { fakePumpAgent, interruptFrame } from './fake-agent.fixture.js';

const COMPLETED = {
  type: 'event',
  seq: 0,
  method: 'lifecycle',
  params: { namespace: [], timestamp: 0, data: { event: 'completed', graph_name: 'root' } },
};

/** 一句人話的 `run.start` input。 */
const said = (text: string) => ({ messages: [{ role: 'human', content: text }] });

const NOT_DECLARED = '（拼錯欄位名，或客戶端與這台 server 的版本對不上）';

/** 照腳本跑的假 agent：第幾次 `streamEvents` 先吐中斷、要不要等一道門才收尾。沒排到的那幾次直接收尾。 */
function scriptedAgent(
  steps: readonly { readonly interrupt?: string; readonly hold?: Promise<void> }[] = [],
) {
  let call = 0;
  const ran: string[] = [];
  const agent = fakePumpAgent({
    streamEvents: async (input: { messages?: { content?: unknown }[] }) => {
      const step = steps[call] ?? {};
      call += 1;
      ran.push(String(input.messages?.[0]?.content ?? ''));
      return (async function* () {
        if (step.interrupt !== undefined) yield interruptFrame(step.interrupt);
        if (step.hold !== undefined) await step.hold;
        yield COMPLETED;
      })();
    },
    getState: async () => ({ values: {} }),
  });
  return { agent, ran };
}

const opened: WireHandler[] = [];
afterEach(async () => {
  for (const handler of opened.splice(0)) await handler.close();
});

function wire(agent: ReturnType<typeof scriptedAgent>['agent']) {
  let log: (() => readonly SessionEvent[]) | undefined;
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    // 只為了讓 `attachments` 走到形狀檢查之後：這裡的請求都在收下附件之前就被回掉，或卡在收據不存在。
    attachments: {} as never,
    createAgent: async () => ({
      agent,
      commands: emptyCommandPoint(),
      subagentKinds: [{ name: 'worker', description: '做事' }],
      dispose: async () => {},
      attachSessions: (sessions) => {
        log = () => sessions.root.events;
        return { detach: async () => {} };
      },
    }),
  });
  opened.push(handler);
  let nextId = 1;
  const post = async (thread: string, method: string, params: unknown) => {
    const response = await handler.handle(
      loopbackRequest(`http://declaration.test/threads/${thread}/commands/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: nextId++, method, params }),
      }),
    );
    return (await response.json()) as {
      type: string;
      error?: string;
      message?: string;
      result?: { value: Record<string, unknown> };
    };
  };
  return { post, log: () => log?.() ?? [] };
}

describe('queue.update：action 裡多一格就拒，排著的那一件不動', () => {
  it('remove 帶 text 與 bogus：回 invalid_argument、指名兩格；對照：只送 kind 就移除', async () => {
    const hold = gate();
    const { agent } = scriptedAgent([{ hold: hold.opened }]);
    const { post, log } = wire(agent);
    const thread = 'declaration-queue-remove';
    await post(thread, 'run.start', { assistant_id: 'agent', input: said('開始') });
    await expect.poll(() => log().some((event) => event.type === 'turn/start')).toBe(true);
    const queued = await post(thread, 'run.start', {
      assistant_id: 'agent',
      input: said('排著的'),
    });
    const itemId = queued.result!.value['run_id'] as string;

    const rejected = await post(thread, 'queue.update', {
      item_id: itemId,
      action: { kind: 'remove', text: 'x', bogus: 1 },
    });
    expect(rejected).toMatchObject({
      type: 'error',
      error: 'invalid_argument',
      message: `queue.update 不收這些欄位："action.text"、"action.bogus"${NOT_DECLARED}`,
    });

    expect(
      await post(thread, 'queue.update', { item_id: itemId, action: { kind: 'remove' } }),
    ).toMatchObject({ type: 'success', result: { value: { accepted: true } } });
    hold.open();
  });

  it('edit 多一格：回 invalid_argument；對照：同一個 edit 少那一格照收', async () => {
    const hold = gate();
    const { agent } = scriptedAgent([{ hold: hold.opened }]);
    const { post, log } = wire(agent);
    const thread = 'declaration-queue-edit';
    await post(thread, 'run.start', { assistant_id: 'agent', input: said('開始') });
    await expect.poll(() => log().some((event) => event.type === 'turn/start')).toBe(true);
    const queued = await post(thread, 'run.start', {
      assistant_id: 'agent',
      input: said('排著的'),
    });
    const itemId = queued.result!.value['run_id'] as string;

    expect(
      await post(thread, 'queue.update', {
        item_id: itemId,
        action: { kind: 'edit', text: '改過', bogus: 1 },
      }),
    ).toMatchObject({
      type: 'error',
      error: 'invalid_argument',
      message: `queue.update 不收這些欄位："action.bogus"${NOT_DECLARED}`,
    });
    expect(
      await post(thread, 'queue.update', {
        item_id: itemId,
        action: { kind: 'edit', text: '改過' },
      }),
    ).toMatchObject({ type: 'success' });
    hold.open();
  });

  it('既有的訊息照舊：kind 不認得時回原本那句', async () => {
    const { agent } = scriptedAgent();
    const { post } = wire(agent);

    expect(
      await post('declaration-queue-pin', 'queue.update', {
        item_id: 'q-1',
        action: { kind: 'pin', bogus: 1 },
      }),
    ).toMatchObject({
      error: 'invalid_argument',
      message: 'queue.update 的 action 要是 edit、remove 或 steer',
    });
  });
});

describe('run.start：巢狀物件裡多一格就拒，那句話沒進佇列', () => {
  it('mention 多一格：回 invalid_argument、指名；對照：少那一格照收', async () => {
    const { agent, ran } = scriptedAgent();
    const { post } = wire(agent);

    expect(
      await post('declaration-mention', 'run.start', {
        assistant_id: 'agent',
        input: said('嗨'),
        mention: { kind: 'subagent', name: 'worker', bogus: 1 },
      }),
    ).toMatchObject({
      type: 'error',
      error: 'invalid_argument',
      message: `run.start 不收這些欄位："mention.bogus"${NOT_DECLARED}`,
    });
    expect(ran).toHaveLength(0);

    expect(
      await post('declaration-mention', 'run.start', {
        assistant_id: 'agent',
        input: said('嗨'),
        mention: { kind: 'subagent', name: 'worker' },
      }),
    ).toMatchObject({ type: 'success' });
    await expect.poll(() => ran.length).toBe(1);
  });

  it('附件多一格：回 invalid_argument、指名；對照：少那一格走到收據那一道', async () => {
    const { agent, ran } = scriptedAgent();
    const { post } = wire(agent);
    const thread = 'declaration-attachment';

    expect(
      await post(thread, 'run.start', {
        assistant_id: 'agent',
        input: said('嗨'),
        attachments: [{ type: 'file', receiptId: 'r-1', size: 3 }],
      }),
    ).toMatchObject({
      error: 'invalid_argument',
      message: `run.start 不收這些欄位："attachments.0.size"${NOT_DECLARED}`,
    });
    expect(
      await post(thread, 'run.start', {
        assistant_id: 'agent',
        input: said('嗨'),
        attachments: [{ type: 'file', receiptId: 'r-1' }],
      }),
    ).toMatchObject({
      error: 'invalid_argument',
      message: '收據 r-1 不存在、已經用過，或不是這條 thread 發的',
    });
    expect(ran).toHaveLength(0);
  });

  it('既有的訊息照舊：mention 的 kind 不對時回原本那句', async () => {
    const { agent } = scriptedAgent();
    const { post } = wire(agent);

    expect(
      await post('declaration-mention-kind', 'run.start', {
        assistant_id: 'agent',
        input: said('嗨'),
        mention: { kind: 'tool', name: 'worker', bogus: 1 },
      }),
    ).toMatchObject({
      error: 'invalid_argument',
      message: 'run.start 的 mention 要是 { kind: "subagent", name }，name 為非空字串',
    });
  });
});

describe('slash.run：附件多一格就拒', () => {
  it('回 invalid_argument、指名；對照：少那一格照常交給執行器', async () => {
    const { agent } = scriptedAgent();
    const { post } = wire(agent);
    const thread = 'declaration-slash';

    expect(
      await post(thread, 'slash.run', {
        line: '/nothing',
        attachments: [{ type: 'file', receiptId: 'r-1', size: 3 }],
      }),
    ).toMatchObject({
      error: 'invalid_argument',
      message: `slash.run 不收這些欄位："attachments.0.size"${NOT_DECLARED}`,
    });
    expect(
      await post(thread, 'slash.run', {
        line: '/nothing',
        attachments: [{ type: 'file', receiptId: 'r-1' }],
      }),
    ).toMatchObject({ type: 'success' });
  });
});

describe('input.respond：缺宣告要的 namespace 就拒，中斷照樣掛著', () => {
  it('回 invalid_argument、指名位置；對照：補上 namespace 就收下', async () => {
    const { agent } = scriptedAgent([{ interrupt: 'i-1' }]);
    const { post, log } = wire(agent);
    const thread = 'declaration-respond';
    await post(thread, 'run.start', { assistant_id: 'agent', input: said('開始') });
    await expect.poll(() => log().some((event) => event.type === 'turn/end')).toBe(true);
    const response = { decisions: [{ type: 'approve' }] };

    expect(await post(thread, 'input.respond', { interrupt_id: 'i-1', response })).toMatchObject({
      error: 'invalid_argument',
      message: 'input.respond 的 params 不合協定的宣告',
    });
    expect(
      await post(thread, 'input.respond', { namespace: [], interrupt_id: 'i-1', response }),
    ).toMatchObject({ type: 'success', result: { value: { accepted: true } } });
  });
});

interface Vector {
  readonly name: string;
  readonly method: RpcMethod;
  readonly params: unknown;
}

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../packages/nexus-wire/rpc-param-vectors.json', import.meta.url),
    'utf8',
  ),
) as { readonly invalid: readonly Vector[] };

describe('rpc-param-vectors.json 的 invalid 向量送進真的 handler', () => {
  it.each(vectors.invalid.map((vector) => [vector.name, vector] as const))(
    '%s：不受理',
    async (_name, vector) => {
      const { agent, ran } = scriptedAgent();
      const { post } = wire(agent);

      const answer = await post('declaration-vector', vector.method, vector.params);

      expect(answer.type).toBe('error');
      expect(ran).toHaveLength(0);
    },
  );
});
