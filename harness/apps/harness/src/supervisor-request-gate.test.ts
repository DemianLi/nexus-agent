/**
 * per-thread 的模型請求並行閘：監督行程那一側用記下送出的框、手動回 `granted`／`timed-out` 代替。
 * 計數與隊伍的語意在 Rust 那側（`supervisor/gate.rs`）測；這裡測取、還、取消、逾時與控制通道斷了的收尾。
 */

import { describe, expect, it } from 'vitest';

import { LocalCapacityError } from './request-gate.js';
import { SupervisorRequestGate } from './supervisor-request-gate.js';
import type { GateReport } from './supervisor-request-gate.js';

function attached(limit = 2): {
  gate: SupervisorRequestGate;
  sent: GateReport[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const gate = new SupervisorRequestGate((line) => warnings.push(line));
  const sent: GateReport[] = [];
  gate.attach((report) => sent.push(report), limit);
  return { gate, sent, warnings };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SupervisorRequestGate', () => {
  it('上限 0（出廠）當場給、不送任何框', async () => {
    const { gate, sent } = attached(0);
    const release = await gate.acquire();
    release();
    expect(sent).toEqual([]);
    expect(gate.limit).toBe(0);
  });

  it('還沒收到 hello 前當場給、不送框', async () => {
    const gate = new SupervisorRequestGate();
    const release = await gate.acquire();
    release();
    expect(gate.limit).toBe(0);
  });

  it('送 acquire、等 granted 才給；還名額只送一次 release', async () => {
    const { gate, sent } = attached();
    let granted = false;
    const pending = gate.acquire().then((release) => {
      granted = true;
      return release;
    });
    await settle();
    expect(sent).toEqual([{ type: 'acquire', request: 1 }]);
    expect(granted).toBe(false);
    gate.onCommand({ type: 'granted', request: 1 });
    const release = await pending;
    release();
    release();
    expect(sent).toEqual([
      { type: 'acquire', request: 1 },
      { type: 'release', request: 1 },
    ]);
  });

  it('等待中被中止：送 cancel、以訊號的原因拒絕；晚到的 granted 不理', async () => {
    const { gate, sent } = attached();
    const controller = new AbortController();
    const pending = gate.acquire(controller.signal);
    const reason = new Error('turn aborted');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    gate.onCommand({ type: 'granted', request: 1 });
    expect(sent).toEqual([
      { type: 'acquire', request: 1 },
      { type: 'cancel', request: 1 },
    ]);
  });

  it('已經中止的訊號當場拒絕、不送框', async () => {
    const { gate, sent } = attached();
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    await expect(gate.acquire(controller.signal)).rejects.toThrow('gone');
    expect(sent).toEqual([]);
  });

  it('timed-out：拋 LocalCapacityError（訊息同 single）並寫一行日誌，請求沒有送出', async () => {
    const { gate, warnings } = attached(8);
    const pending = gate.acquire();
    gate.onCommand({
      type: 'timed-out',
      request: 1,
      waitedMs: 60_000,
      active: 8,
      waiting: 2,
      limit: 8,
    });
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalCapacityError);
    expect((error as LocalCapacityError).code).toBe('LOCAL_CAPACITY');
    expect(warnings).toEqual([`[模型請求] ${(error as Error).message}`]);
  });

  it('控制通道斷了：沒有訊號的拒絕；有訊號的等中止；之後不再送 acquire、不在本地放行', async () => {
    const { gate, sent } = attached();
    const controller = new AbortController();
    const withSignal = gate.acquire(controller.signal);
    const withoutSignal = gate.acquire();
    gate.close();
    await expect(withoutSignal).rejects.toBeInstanceOf(LocalCapacityError);
    await expect(gate.acquire()).rejects.toBeInstanceOf(LocalCapacityError);

    let settled = false;
    void withSignal.then(
      () => (settled = true),
      () => (settled = true),
    );
    const later = new AbortController();
    const laterPending = gate.acquire(later.signal);
    await settle();
    expect(settled).toBe(false);
    expect(sent.filter((report) => report.type === 'acquire')).toHaveLength(2);

    const reason = new Error('shutdown');
    controller.abort(reason);
    later.abort(reason);
    await expect(withSignal).rejects.toBe(reason);
    await expect(laterPending).rejects.toBe(reason);
    expect(sent.filter((report) => report.type === 'cancel')).toEqual([]);
  });
});
