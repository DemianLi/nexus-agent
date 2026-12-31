/**
 * 對話行程那一側的每輪標籤內部路由（#3950）：per-thread 模式下前台驗完權限、記完稽核，經 `label-correct`、`label-backfill` 交給持有寫租約的行程。
 * single 模式的前台直接叫同一個寫者（`served.turnLabels`），由 `turn-label-serve.test.ts` 從 `runServe` 起量。
 */

import { SessionAlreadyOwnedError, SessionLogTooLargeError } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { foldTurn, loopbackRequest, until, useCleanup } from '../fixtures.js';
import {
  BASE,
  gate,
  JSON_HEADERS,
  openLine,
  PLAIN_SCRIPT,
  rig,
  T,
} from '../idle-eviction.fixture.js';
import type { Rig } from '../idle-eviction.fixture.js';
import { internalThreadPath, ThreadCapacityError, ThreadDeletedError } from '../wire-handler.js';

const { defer } = useCleanup();

function post(r: Rig, threadId: string, action: 'label-correct' | 'label-backfill', body: unknown) {
  return r.handler.handle(
    loopbackRequest(`${BASE}${internalThreadPath(threadId, action)}`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

async function askOnce(r: Rig, threadId: string): Promise<void> {
  const line = await openLine(r, threadId);
  expect((await r.client.runStart(threadId, '請假怎麼請？')).type).toBe('success');
  await foldTurn(line.events);
  await line.close();
}

const CORRECTION = { topics: ['policy'], status: 'answered', topicsVersion: 1, by: 'dev' };

describe('對話行程的 label-correct', () => {
  it('只收那一題的 turnSeq：寫下更正、回寫下的標籤；別的 seq 回 turn_not_found', async () => {
    const r = rig({ boundThread: () => 't' });
    defer(() => r.handler.close());
    r.extras.set('t', { script: PLAIN_SCRIPT });
    await askOnce(r, 't');
    const accepted: number[] = [];
    for (let turnSeq = 0; turnSeq < 40; turnSeq += 1) {
      const response = await post(r, 't', 'label-correct', { ...CORRECTION, turnSeq });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: boolean; error?: string };
      if (body.ok) accepted.push(turnSeq);
      else expect(body.error).toBe('turn_not_found');
    }
    expect(accepted).toHaveLength(1);
    const response = await post(r, 't', 'label-correct', {
      turnSeq: accepted[0],
      status: 'partial',
      topicsVersion: 1,
      by: 'dev',
    });
    // 只給一格：另一格取上一筆更正。
    expect(await response.json()).toEqual({
      ok: true,
      label: { turnSeq: accepted[0], topic: 'policy', status: 'partial', topicsVersion: 1 },
    });
    // 本來就開著的 thread 不撤。
    expect(r.evicted).toEqual([]);
  }, 60_000);

  it('為這一次才載進來的 thread，用完而且閒著就當場撤出', async () => {
    const r = rig({
      boundThread: () => 't',
      storedAccess: async (threadId) => (threadId === 't' ? { profile: 'full' } : undefined),
    });
    defer(() => r.handler.close());
    r.extras.set('t', { script: PLAIN_SCRIPT });
    await askOnce(r, 't');
    r.advance(T);
    await r.handler.sweepIdle();
    expect(r.evicted).toEqual(['t']);
    await post(r, 't', 'label-correct', { ...CORRECTION, turnSeq: 0 });
    expect(r.evicted).toEqual(['t', 't']);
    expect(r.handler.threadCount()).toBe(0);
  }, 60_000);

  it('本文不對回 400，不是 POST 回 405，不是綁著的 thread 回 404', async () => {
    const r = rig({ boundThread: () => 't' });
    defer(() => r.handler.close());
    expect((await post(r, 't', 'label-correct', { turnSeq: 1 })).status).toBe(400);
    expect((await post(r, 't', 'label-correct', '不是 JSON')).status).toBe(400);
    expect((await post(r, 't', 'label-backfill', { turnSeqs: 'a' })).status).toBe(400);
    const get = await r.handler.handle(
      loopbackRequest(`${BASE}${internalThreadPath('t', 'label-correct')}`, { method: 'GET' }),
    );
    expect(get.status).toBe(405);
    const getBackfill = await r.handler.handle(
      loopbackRequest(`${BASE}${internalThreadPath('t', 'label-backfill')}`, { method: 'GET' }),
    );
    expect(getBackfill.status).toBe(405);
    const postActivity = await r.handler.handle(
      loopbackRequest(`${BASE}${internalThreadPath('t', 'activity')}`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ from: 0, to: 1 }),
      }),
    );
    expect(postActivity.status).toBe(405);
    expect((await post(r, 'other', 'label-correct', { ...CORRECTION, turnSeq: 0 })).status).toBe(
      404,
    );
  });

  it('label-backfill：這一列沒開（沒有標籤掛件）回 unavailable', async () => {
    const r = rig({ boundThread: () => 't' });
    defer(() => r.handler.close());
    r.extras.set('t', { script: PLAIN_SCRIPT });
    await askOnce(r, 't');
    const response = await post(r, 't', 'label-backfill', { turnSeqs: [0] });
    expect(await response.json()).toEqual({ ok: false, error: 'unavailable' });
  }, 60_000);

  it('磁碟上找不到的 thread：thread_not_found，不當成載入失敗', async () => {
    const r = rig({ boundThread: () => 't', storedAccess: async () => undefined });
    defer(() => r.handler.close());
    const response = await post(r, 't', 'label-correct', { ...CORRECTION, turnSeq: 0 });
    expect(await response.json()).toEqual({ ok: false, error: 'thread_not_found' });
    expect(r.warnings).toEqual([]);
    expect(r.created).toEqual([]);
  });

  it('handler 關掉之後到的更正與補標：不再載回 thread，當找不到', async () => {
    let read = 0;
    const r = rig({
      boundThread: () => 't',
      storedAccess: async (threadId) => {
        read += 1;
        return threadId === 't' ? { profile: 'full' } : undefined;
      },
    });
    r.extras.set('t', { script: PLAIN_SCRIPT });
    await r.handler.close();
    const correct = await post(r, 't', 'label-correct', { ...CORRECTION, turnSeq: 0 });
    expect(await correct.json()).toEqual({ ok: false, error: 'thread_not_found' });
    const backfill = await post(r, 't', 'label-backfill', { turnSeqs: [0] });
    expect(await backfill.json()).toEqual({ ok: false, error: 'thread_not_found' });
    expect(r.created).toEqual([]);
    expect(read).toBe(0);
  });

  it.each([
    ['label-correct', { ...CORRECTION, turnSeq: 0 }],
    ['label-backfill', { turnSeqs: [0] }],
  ] as const)(
    '%s 讀擁有者途中 handler 關了：不再載回 thread，當找不到',
    async (action, body) => {
      const reading = gate();
      let entered = 0;
      let backfilled = 0;
      const r = rig({
        boundThread: () => 't',
        storedAccess: async () => {
          entered += 1;
          await reading.promise;
          return { profile: 'full' };
        },
      });
      r.extras.set('t', {
        script: PLAIN_SCRIPT,
        attachTurnLabels: () => ({
          detach: Object.assign(() => Promise.resolve(), { busy: () => false }),
          halt: () => undefined,
          backfill: async () => {
            backfilled += 1;
          },
        }),
      });
      const response = post(r, 't', action, body);
      await until(() => entered === 1);
      await r.handler.close();
      reading.open();
      expect(await (await response).json()).toEqual({ ok: false, error: 'thread_not_found' });
      expect(r.created).toEqual([]);
      expect(backfilled).toBe(0);
    },
    60_000,
  );

  it('同一條 thread 兩次補標重疊：先做完的那次不撤，另一次還在用', async () => {
    const r = rig({
      boundThread: () => 't',
      storedAccess: async (threadId) => (threadId === 't' ? { profile: 'full' } : undefined),
    });
    defer(() => r.handler.close());
    const holds = [gate(), gate()];
    let entered = 0;
    r.extras.set('t', {
      script: PLAIN_SCRIPT,
      attachTurnLabels: () => ({
        detach: Object.assign(() => Promise.resolve(), { busy: () => false }),
        halt: () => undefined,
        backfill: async (_order, onTurn) => {
          const hold = holds[entered];
          entered += 1;
          await hold?.promise;
          onTurn(0, 'labeled');
        },
      }),
    });
    await askOnce(r, 't');
    r.advance(T);
    await r.handler.sweepIdle();
    expect(r.evicted).toEqual(['t']);
    const first = post(r, 't', 'label-backfill', { turnSeqs: [0] });
    const second = post(r, 't', 'label-backfill', { turnSeqs: [0] });
    await until(() => entered === 2);
    holds[0]?.open();
    expect(await (await first).text()).toBe('{"turnSeq":0,"outcome":"labeled"}\n{"ok":true}\n');
    expect(r.evicted).toEqual(['t']);
    expect(r.handler.threadCount()).toBe(1);
    holds[1]?.open();
    expect(await (await second).text()).toContain('{"ok":true}');
  }, 60_000);

  it.each([
    ['會變的：名額滿', new ThreadCapacityError(1, 1), 'unavailable'],
    ['會變的：別的寫入者握著', new SessionAlreadyOwnedError('t'), 'unavailable'],
    ['會變的：日誌額度被佔滿', new SessionLogTooLargeError('t', 'busy', 1, 1, 1), 'unavailable'],
    ['會變的：正在刪除', new ThreadDeletedError('t', 'deleting'), 'unavailable'],
    ['會變的：已刪除', new ThreadDeletedError('t', 'deleted'), 'unavailable'],
    ['日誌單份太大', new SessionLogTooLargeError('t', 'too-large', 2, 1, 0), 'cannot_open'],
    ['工作區搬過、日誌壞了', new Error('接不回來'), 'cannot_open'],
  ] as const)('載入不了，%s：補貼與更正各回什麼', async (_name, failure, error) => {
    const r = rig({
      boundThread: () => 't',
      storedAccess: async () => ({ profile: 'full' }),
      createAgent: () => Promise.reject(failure),
    });
    defer(() => r.handler.close());
    const backfill = await post(r, 't', 'label-backfill', { turnSeqs: [0] });
    expect(await backfill.json()).toEqual({ ok: false, error });
    // 更正不分這兩種：管理員看到的都是「連不到那條對話」。
    const correct = await post(r, 't', 'label-correct', { ...CORRECTION, turnSeq: 0 });
    expect(await correct.json()).toEqual({ ok: false, error: 'unavailable' });
  });

  it.each([
    ['檔頭壞了', new Error('header 不是 JSON'), 'cannot_open'],
    ['日誌額度被佔滿', new SessionLogTooLargeError('t', 'busy', 1, 1, 1), 'unavailable'],
  ] as const)('擁有者讀不了，%s：跟載入不了分得一樣', async (_name, failure, error) => {
    const r = rig({ boundThread: () => 't', storedAccess: () => Promise.reject(failure) });
    defer(() => r.handler.close());
    const backfill = await post(r, 't', 'label-backfill', { turnSeqs: [0] });
    expect(await backfill.json()).toEqual({ ok: false, error });
    expect(r.created).toEqual([]);
  });
});
