/**
 * `beginFirstToken` 交出的函式自己的契約。經真的假端點走兩個 loop 的那一半在
 * `harness/apps/harness/src/first-token.test.ts`。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { beginFirstToken, openModelCall } from './model-call-scope.js';
import { SessionLog } from './session-log.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('beginFirstToken', () => {
  it('空字串不算；之後只有第一段非空的記一次，時刻是它到的時刻', async () => {
    vi.useFakeTimers();
    const log = new SessionLog('a');
    const call = openModelCall(log, () => log.append('model/start', {}).seq);
    await call.run(async () => {
      const note = beginFirstToken()!;
      vi.setSystemTime(1_000);
      note('');
      vi.setSystemTime(2_000);
      note('甲');
      vi.setSystemTime(3_000);
      note('乙');
    });
    expect(log.events.filter((event) => event.type === 'model/first-token')).toMatchObject([
      { time: 2_000, ignorable: true, data: { modelCall: 0 } },
    ]);
  });

  it('不在模型呼叫的範圍裡交回 undefined', () => {
    expect(beginFirstToken()).toBeUndefined();
  });
});
