/**
 * **serve 的每條 thread 真的接上了參與者與遙測**
 *
 * `AttachSessions` 是一個必填的口；這個檔守**行為**那一半：走 `runServe`，插一顆探針，跑一輪，看探針的回音真的出來。
 *
 * 突變（量過）：拿掉 `session-attach.ts` 的 `attachSession(sessions, backgroundPort)` 或 `attachTelemetry(sessions)` 其中一行，
 * 對應那一條紅。
 *
 * **零憑證、零外部連線**：模型是出貨的假腳本。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { joinedSessions, probeSink, resetProbeSink } from './serve-session-wiring.fixture.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

const PATCH = new URL('./serve-session-wiring.patch.yml', import.meta.url).pathname;

let running: RunningServe | undefined;

beforeEach(() => {
  resetProbeSink();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.close();
  running = undefined;
});

async function oneTurn(threadId: string) {
  running = await runServe({
    argv: ['--port', '0', '--patch', PATCH],
    log: () => undefined,
    env: {},
  });
  const client = await serveClient(running as RunningServe);
  const events = await client.openEvents(threadId);
  await client.runStart(threadId, '嗨');
  await foldTurn(events);
}

describe('serve 的 thread 接上了會話消費者', () => {
  it('參與者：這條 thread 的日誌交到了探針手上', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await oneTurn('wiring-participant');
    expect(joinedSessions).toContain('wiring-participant');
  });

  it(
    '遙測：這條 thread 的記錄進了後端，號是 threadId',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await oneTurn('wiring-telemetry');
      const ledger = probeSink.records.filter((record) => record.channel === 'ledger');
      // 前提：真的有記錄，下面的「全是這條 thread」才有東西可量。
      expect(ledger.length).toBeGreaterThan(0);
      expect(new Set(ledger.map((record) => record.attributes['session.id']))).toEqual(
        new Set(['wiring-telemetry']),
      );
      expect(ledger.map((record) => record.attributes['event.type'])).toContain('turn/start');
    },
  );
});
