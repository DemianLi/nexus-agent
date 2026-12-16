import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { createWireClient } from './client.js';
import type { Event, RpcMethod } from './protocol.js';
import { UPLINK_RESULT_SCHEMAS } from './uplink-result-schema.js';
import { readChannelFrame, readCommandResponse } from './wire-parse.js';

interface Vector {
  readonly name: string;
  readonly method: RpcMethod;
  readonly result: unknown;
}

const vectors: { readonly valid: readonly Vector[] } = JSON.parse(
  readFileSync(new URL('../uplink-result-vectors.json', import.meta.url), 'utf8'),
);

const METHODS = Object.keys(UPLINK_RESULT_SCHEMAS) as RpcMethod[];

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

const success = (id: unknown, result: unknown) => ({ type: 'success', id, result });

describe('readCommandResponse：每支命令的回應照結果表驗（#3324）', () => {
  it.each(vectors.valid.map((vector) => [vector.name, vector.method, vector.result] as const))(
    '合格的「%s」原樣交出、不記警告',
    (_name, method, result) => {
      expect(readCommandResponse(method, 4, success(4, result))).toEqual(success(4, result));
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each(METHODS)('%s 的結果形狀不對：invalid_response，記一筆警告', (method) => {
    for (const result of [{}, null, { ok: true, value: { unexpected: Symbol.name } }, 'ok']) {
      expect(readCommandResponse(method, 4, success(4, result)), JSON.stringify(result)).toEqual({
        type: 'error',
        id: 4,
        error: 'invalid_response',
        message: expect.stringContaining(`${method} 的結果形狀不對`),
      });
    }
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('成功回應的編號對不上、type 不認得、body 不是物件：invalid_response，訊息講是哪一種', () => {
    const accepted = { ok: true, value: { accepted: true } };
    const cases: [unknown, string][] = [
      [success(5, accepted), '回應編號 5 對不上 4'],
      [success(undefined, accepted), '回應編號 undefined 對不上 4'],
      [{ type: 'nope', id: 4, result: accepted }, '回應 type 是 "nope"'],
      [{ id: 4, result: accepted }, '回應 type 是 undefined'],
      ['x', '回應不是物件'],
      [null, '回應不是物件'],
      [[], '回應不是物件'],
    ];
    for (const [body, message] of cases) {
      expect(readCommandResponse('run.cancel', 4, body), JSON.stringify(body)).toEqual({
        type: 'error',
        id: 4,
        error: 'invalid_response',
        message: `run.cancel 的${message}`,
      });
    }
  });

  it('結果形狀不對的訊息帶出錯的位置；整個結果就不對時只講原因', () => {
    const at = (result: unknown) => {
      const response = readCommandResponse('run.start', 4, success(4, result));
      return response.type === 'error' ? response.message : '';
    };
    expect(at({ ok: true, value: { run_id: 7 } })).toMatch(
      /^run\.start 的結果形狀不對（value\.run_id：[^）]+）$/,
    );
    expect(at('ok')).toMatch(/^run\.start 的結果形狀不對（[^：（）]+）$/);
  });

  it('錯誤回應：編號是送出去的那個或 null 才收；error 或 message 不是字串是 invalid_response', () => {
    const refused = (id: unknown) => ({
      type: 'error',
      id,
      error: 'not_supported',
      message: '沒開',
    });
    expect(readCommandResponse('run.cancel', 4, refused(4))).toEqual(refused(4));
    expect(readCommandResponse('run.cancel', 4, refused(null))).toEqual(refused(null));
    for (const body of [
      refused(5),
      { type: 'error', id: 4, message: '沒說碼' },
      { type: 'error', id: 4, error: 'not_supported' },
    ]) {
      expect(readCommandResponse('run.cancel', 4, body), JSON.stringify(body)).toMatchObject({
        error: 'invalid_response',
      });
    }
  });

  it('結果多出沒宣告的欄位：剝掉後收下、記一筆警告', () => {
    const result = { ok: true, value: { accepted: true, future: 1 } };
    expect(readCommandResponse('run.cancel', 4, success(4, result))).toEqual(
      success(4, { ok: true, value: { accepted: true } }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('剝掉後收下'));
  });
});

describe('readChannelFrame：四個核心 channel 的 data（#3324）', () => {
  const frame = (method: string, data: unknown) =>
    ({ type: 'event', method, params: { namespace: [], data } }) as unknown as Event;
  const valid: Record<string, unknown> = {
    messages: { event: 'message-finish', id: 'm-1' },
    tools: { event: 'tool-suspended', tool_call_id: 'c-1' },
    lifecycle: { event: 'running', graph_name: 'root' },
    'input.requested': {
      interrupt_id: 'i-1',
      payload: { kind: 'approval', actionRequests: [{ name: 'bash' }], reviewConfigs: [] },
    },
  };

  it.each(Object.keys(valid))(
    '%s：合格的原樣交出；形狀不對、null、陣列都丟掉並記警告',
    (method) => {
      const good = frame(method, valid[method]);
      expect(readChannelFrame(good, '測試')).toBe(good);
      for (const data of [null, {}, [], 'x', { event: 'nope' }]) {
        expect(readChannelFrame(frame(method, data), '測試'), JSON.stringify(data)).toBeUndefined();
      }
      expect(warn).toHaveBeenCalledTimes(5);
    },
  );

  it('不認得的 method 丟掉並記警告', () => {
    expect(readChannelFrame(frame('values', {}), '測試')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('寬鬆模式剝掉多的欄位，但不把認得的種類改判成別支', () => {
    const approval = valid['input.requested'] as { payload: object };
    const extra = { ...approval, payload: { ...approval.payload, future: 1 } };
    expect(readChannelFrame(frame('input.requested', extra), '測試')?.params.data).toStrictEqual(
      approval,
    );
    // 少了 `reviewConfigs` 的核准：剝掉 `kind` 就像沒有 `kind` 的舊形狀，不能落過去。
    const broken = { interrupt_id: 'i-1', payload: { kind: 'approval', actionRequests: [] } };
    expect(readChannelFrame(frame('input.requested', broken), '測試')).toBeUndefined();
    // 被中止的收尾多一格：還是被中止的那一支，不剝成一般的收尾。
    const aborted = { event: 'completed', graph_name: 'root', aborted: true };
    expect(
      readChannelFrame(frame('lifecycle', { ...aborted, future: 1 }), '測試')?.params.data,
    ).toStrictEqual(aborted);
  });
});

describe('readChannelFrame：custom 框照名字→酬載表驗（#4167）', () => {
  const frame = (data: unknown) =>
    ({ type: 'event', method: 'custom', params: { namespace: [], data } }) as unknown as Event;
  const customVectors: { readonly valid: readonly { name: string; frame: Event }[] } = JSON.parse(
    readFileSync(new URL('../custom-frame-vectors.json', import.meta.url), 'utf8'),
  );

  it.each(customVectors.valid.map((vector) => [vector.name, vector.frame] as const))(
    '合格的「%s」原樣交出、不記警告',
    (_name, good) => {
      expect(readChannelFrame(good, '測試')).toBe(good);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('名字不在表上：跳過那一框，記一筆警告', () => {
    const cases: unknown[] = [
      { name: 'future-frame', payload: {} },
      { payload: {} },
      { name: 7 },
      // 不是字串、轉成字串卻是表上的鍵：`Object.hasOwn` 會把它轉成 "title"
      { name: ['title'], payload: { title: 't' } },
    ];
    for (const data of cases) {
      expect(readChannelFrame(frame(data), '測試'), JSON.stringify(data)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(cases.length);
    expect(warn.mock.calls[0]?.[0]).toContain('custom 名字 "future-frame" 不認得');
  });

  it('data 不是物件、酬載形狀不對：丟掉那一框，記一筆警告，不拋', () => {
    const cases: unknown[] = [
      null,
      [],
      'x',
      { name: 'title' },
      { name: 'title', payload: null },
      { name: 'title', payload: {} },
      { name: 'plan', payload: { active: 'yes' } },
      { name: 'subagent/status', payload: { items: [{ runId: 'bg-1', status: 'done' }] } },
    ];
    for (const data of cases) {
      expect(readChannelFrame(frame(data), '測試'), JSON.stringify(data)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(cases.length);
    expect(warn.mock.calls[6]?.[0]).toMatch(/custom "plan" 酬載形狀不對（active：/);
  });

  it('多出沒宣告的欄位（data 那一層或酬載裡）：剝掉後收下、記一筆警告', () => {
    const goal = { id: 'g-1', revision: 1, activation: 'armed' };
    expect(
      readChannelFrame(
        frame({ name: 'goal/activation', payload: { goal: { ...goal, future: 1 } } }),
        '測試',
      )?.params.data,
    ).toStrictEqual({ name: 'goal/activation', payload: { goal } });
    expect(
      readChannelFrame(frame({ name: 'title', payload: { title: '月報' }, future: 1 }), '測試')
        ?.params.data,
    ).toStrictEqual({ name: 'title', payload: { title: '月報' } });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('custom "goal/activation" 有沒宣告的欄位');
  });
});

describe('client 在進折疊器之前丟掉 data 不對的框（#3324）', () => {
  const page = (events: unknown[]) => ({
    events,
    firstSeq: 0,
    throughSeq: 0,
    hasMore: false,
    legacy: false,
  });
  const lifecycle = (data: unknown) => ({
    type: 'event',
    method: 'lifecycle',
    params: { namespace: [], data },
  });

  it('歷史頁：data 不對的那一筆丟掉、記警告，其他照常交出，不拋', async () => {
    const good = lifecycle({ event: 'running', graph_name: 'root' });
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async () =>
        Response.json({ type: 'success', result: page([good, lifecycle(null), good]) }),
    });
    const outcome = await client.threadHistory('t');
    expect(outcome).toEqual({ kind: 'ok', result: page([good, good]) });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('歷史頁 events[1]'));
  });

  it('全域下行：input-requested 帶的事件 data 不對，那一顆丟掉；其他種類照常', async () => {
    const requested = (data: unknown) => ({
      type: 'input-requested',
      threadId: 't',
      event: { type: 'event', method: 'input.requested', params: { namespace: [], data } },
    });
    const good = requested({
      interrupt_id: 'i-1',
      payload: { kind: 'approval', actionRequests: [{ name: 'bash' }], reviewConfigs: [] },
    });
    const status = { type: 'status', threadId: 't', running: true };
    const text = [good, requested(null), status]
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
      .join('');
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async () => new Response(text, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const got: unknown[] = [];
    for await (const frame of await client.openThreadFeed()) got.push(frame);
    expect(got).toEqual([good, status]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
