/** 補貼路由的門、參數與狀態碼；工作本身是假的。從 serve 起量的見 `label-backfill-serve.test.ts`。 */

import { LABEL_BACKFILL_PATH, LABEL_BACKFILL_PREVIEW_PATH } from '@nexus/wire';
import type { AccountRole } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import type { LabelBackfill, StartResult } from './label-backfill-job.js';
import { createLabelBackfillRoutes, isLabelBackfillPath } from './label-backfill-routes.js';

const HOST = 'localhost:8787';
const STATUS = { enabled: true, job: null };
const PLAN = {
  state: 'ready',
  conversations: [{ threadId: 'secret', turnSeqs: [1] }],
  unlabeled: 1,
  relabel: 2,
  deleted: 3,
  open: 4,
  unreadable: 5,
  addedVersion: 9,
};

function setup(answer: { start?: StartResult; stopped?: boolean; plan?: object } = {}) {
  const calls: unknown[][] = [];
  const routes = createLabelBackfillRoutes({
    authenticate: (headers) => {
      const role = headers.get('x-role') as AccountRole | null;
      return role === null
        ? undefined
        : { kind: 'account', accountId: role, role, loginId: `login-${role}` };
    },
    backfill: {
      status: () => STATUS,
      plan: async (...args: unknown[]) => {
        calls.push(['plan', ...args]);
        return answer.plan ?? PLAN;
      },
      start: async (...args: unknown[]) => {
        calls.push(['start', ...args]);
        return answer.start ?? { ok: true };
      },
      stop: async (id: string, { accountId }: { accountId: string }) => {
        calls.push(['stop', id, accountId]);
        return answer.stopped ?? true;
      },
    } as unknown as LabelBackfill,
    timeZone: 'Asia/Taipei',
  });
  const call = async (
    path: string,
    init: RequestInit = {},
    role: string | null = 'buyer-admin',
  ) => {
    const response = await routes.handle(
      new Request(`http://${HOST}${path}`, {
        ...init,
        headers: {
          host: HOST,
          'content-type': 'application/json',
          ...(role !== null && { 'x-role': role }),
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
    );
    const text = await response.text();
    const isJson = response.headers.get('content-type')?.includes('json') === true;
    return {
      status: response.status,
      body: isJson ? (JSON.parse(text) as unknown) : text,
      response,
    };
  };
  const post = (body: unknown, role?: string) =>
    call(LABEL_BACKFILL_PATH, { method: 'POST', body: JSON.stringify(body) }, role);
  const preview = (query: string) => call(`${LABEL_BACKFILL_PREVIEW_PATH}?${query}`);
  return { calls, call, post, preview };
}

const START = { action: 'start', askedBefore: 5, expected: 3 };

describe('門', () => {
  it('只認這兩條路徑', () => {
    expect(isLabelBackfillPath(LABEL_BACKFILL_PATH)).toBe(true);
    expect(isLabelBackfillPath(LABEL_BACKFILL_PREVIEW_PATH)).toBe(true);
    expect(isLabelBackfillPath(`${LABEL_BACKFILL_PATH}/x`)).toBe(false);
  });

  it('不信任的來源、沒登入、一般使用者：403、401、403，什麼都不做', async () => {
    const { call, calls } = setup();
    const evil = { headers: { origin: 'http://evil.example' } };
    expect((await call(LABEL_BACKFILL_PATH, evil)).status).toBe(403);
    expect((await call(LABEL_BACKFILL_PATH, {}, null)).status).toBe(401);
    expect(await call(LABEL_BACKFILL_PATH, {}, 'user')).toMatchObject({
      status: 403,
      body: { error: 'forbidden' },
    });
    expect(calls).toEqual([]);
  });

  it('方法不對 405，說得出可以用哪些；沒帶 JSON 的 content-type 415', async () => {
    const { call, calls } = setup();
    const status = await call(LABEL_BACKFILL_PATH, { method: 'DELETE' });
    expect([status.status, status.response.headers.get('allow')]).toEqual([405, 'GET, POST']);
    const preview = await call(LABEL_BACKFILL_PREVIEW_PATH, { method: 'POST', body: '{}' });
    expect([preview.status, preview.response.headers.get('allow')]).toEqual([405, 'GET']);
    const headers = { 'content-type': 'text/plain' };
    expect((await call(LABEL_BACKFILL_PATH, { headers })).status).toBe(415);
    const body = JSON.stringify(START);
    expect((await call(LABEL_BACKFILL_PATH, { method: 'POST', headers, body })).status).toBe(415);
    expect(calls).toEqual([]);
  });

  it('看狀態', async () => {
    expect(await setup().call(LABEL_BACKFILL_PATH)).toMatchObject({ status: 200, body: STATUS });
  });
});

describe('預覽', () => {
  it('日期照時區換成 [開始, 隔天)；只回題數，沒有對話的 id', async () => {
    const { preview, calls } = setup();
    const { status, body } = await preview('from=2026-12-23&to=2026-12-24&askedBefore=77');
    expect(status).toBe(200);
    expect(body).toEqual({
      state: 'ready',
      unlabeled: 1,
      relabel: 2,
      deleted: 3,
      open: 4,
      unreadable: 5,
    });
    const from = Date.parse('2026-12-23T00:00:00+08:00');
    const to = Date.parse('2026-12-25T00:00:00+08:00');
    expect(calls).toEqual([['plan', { from, to }, 77]]);
    await preview('askedBefore=77');
    expect(calls[1]).toEqual(['plan', {}, 77]);
  });

  it('還在整理原樣回', async () => {
    const plan = { state: 'building', done: 1, total: 2 };
    expect((await setup({ plan }).preview('askedBefore=1')).body).toEqual(plan);
  });

  it.each([
    'from=2026-12-23',
    'askedBefore=x',
    'askedBefore=-1',
    'askedBefore=1&from=2026-02-30',
    'askedBefore=1&from=2026-12-24&to=2026-12-23',
    'askedBefore=1&user=alice',
  ])('參數不對（%s）：400，不查', async (query) => {
    const { preview, calls } = setup();
    expect(await preview(query)).toMatchObject({ status: 400, body: { error: 'invalid' } });
    expect(calls).toEqual([]);
  });

  it('開始與結束同一天可以', async () => {
    expect((await setup().preview('askedBefore=1&from=2026-12-23&to=2026-12-23')).status).toBe(200);
  });
});

describe('開始與停止', () => {
  it('開始：範圍、截止時間、題數與按的人都交過去，回狀態', async () => {
    const { post, calls } = setup();
    expect(await post({ ...START, from: '2026-12-23' })).toMatchObject({
      status: 200,
      body: STATUS,
    });
    expect(calls).toEqual([
      [
        'start',
        {
          range: { from: Date.parse('2026-12-23T00:00:00+08:00') },
          askedBefore: 5,
          expected: 3,
          actor: expect.objectContaining({ accountId: 'buyer-admin' }) as unknown,
        },
      ],
    ]);
  });

  it.each([
    ['busy', 409, { error: 'busy', status: STATUS }],
    ['changed', 409, { error: 'changed' }],
    ['nothing', 409, { error: 'nothing' }],
    ['disabled', 409, { error: 'disabled' }],
    ['not_ready', 503, { error: 'not_ready' }],
    ['unavailable', 503, { error: 'unavailable' }],
  ] as const)('沒有開始（%s）：%i', async (error, status, body) => {
    expect(await setup({ start: { ok: false, error } }).post(START)).toMatchObject({
      status,
      body,
    });
  });

  it('停止：回狀態；已經不在做的回 409 與現在的狀態', async () => {
    const { post, calls } = setup();
    expect(await post({ action: 'stop', id: 'j' })).toMatchObject({ status: 200, body: STATUS });
    expect(calls).toEqual([['stop', 'j', 'buyer-admin']]);
    expect(await setup({ stopped: false }).post({ action: 'stop', id: 'j' })).toMatchObject({
      status: 409,
      body: { error: 'not_running', status: STATUS },
    });
  });

  it('本文不對：400，不做', async () => {
    const { post, call, calls } = setup();
    for (const body of [
      {},
      { action: 'start' },
      { ...START, expected: 0 },
      { ...START, user: 'alice' },
      { ...START, from: '2026-02-30' },
      { action: 'stop' },
    ]) {
      expect(await post(body), JSON.stringify(body)).toMatchObject({
        status: 400,
        body: { error: 'invalid' },
      });
    }
    expect((await call(LABEL_BACKFILL_PATH, { method: 'POST', body: '{' })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
