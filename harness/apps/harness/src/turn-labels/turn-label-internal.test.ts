/**
 * 對話行程那一側的每輪標籤內部路由（#3950）：per-thread 模式下前台驗完權限、記完稽核，經 `label-correct`、`label-backfill` 交給持有寫租約的行程。
 * single 模式的前台直接叫同一個寫者（`served.turnLabels`），由 `turn-label-serve.test.ts` 從 `runServe` 起量。
 */

import { describe, expect, it } from 'vitest';

import { foldTurn, loopbackRequest, useCleanup } from '../fixtures.js';
import { BASE, JSON_HEADERS, openLine, PLAIN_SCRIPT, rig, T } from '../idle-eviction.fixture.js';
import type { Rig } from '../idle-eviction.fixture.js';
import { internalThreadPath } from '../wire-handler.js';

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

const CORRECTION = { topic: 'policy', status: 'answered', topicsVersion: 1, by: 'dev' };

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
    expect((await post(r, 't', 'label-backfill', { from: 'a', to: 1 })).status).toBe(400);
    const get = await r.handler.handle(
      loopbackRequest(`${BASE}${internalThreadPath('t', 'label-correct')}`, { method: 'GET' }),
    );
    expect(get.status).toBe(405);
    expect((await post(r, 'other', 'label-correct', { ...CORRECTION, turnSeq: 0 })).status).toBe(
      404,
    );
  });

  it('label-backfill：這一列沒開（沒有標籤掛件）回 unavailable', async () => {
    const r = rig({ boundThread: () => 't' });
    defer(() => r.handler.close());
    r.extras.set('t', { script: PLAIN_SCRIPT });
    await askOnce(r, 't');
    const response = await post(r, 't', 'label-backfill', { from: 0, to: Date.now() + 1 });
    expect(await response.json()).toEqual({ ok: false, error: 'unavailable' });
  }, 60_000);
});
