/**
 * `command/run` ↔ `command/done` 的跨筆關係（[#3537](https://github.com/DemianLi/nexus-agent/issues/3537)）：兩顆都是執行器寫的，
 * 這裡守執行器不寫壞。沒有執行期檢查，也不是讀盤的拒開規則：行程死在命令中途的日誌照樣要打得開。
 *
 * 四條：`commandId` 不重複；`command/done` 配得到還開著的那一次 `command/run`；一次一個（上一個沒落定不能開下一個）；
 * 日誌結尾不能懸著一次沒落定的 `command/run`。`session/end-seed` 之前沒落定的那一次屬於上一個行程，不算。
 *
 * 對兩份日誌跑：`fixtures/command-lifecycle.jsonl`（執行器寫出、續接過一次的日誌，當成重播的夾具）與這一版執行器現寫的。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { createRegistry, SessionLog } from '@nexus/core';
import type { CommandDefinition, SessionEvent } from '@nexus/core';

import { createCommandExecutor } from './executor.js';

function pairingProblems(events: readonly SessionEvent[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let open: string | undefined;
  for (const event of events) {
    if (event.type === 'session/end-seed') {
      open = undefined;
    } else if (event.type === 'command/run') {
      const { commandId } = event.data;
      if (seen.has(commandId)) problems.push(`seq ${event.seq}：重複的 commandId ${commandId}`);
      if (open !== undefined) problems.push(`seq ${event.seq}：${open} 還沒落定就開了下一個`);
      seen.add(commandId);
      open = commandId;
    } else if (event.type === 'command/done') {
      const { commandId } = event.data;
      if (commandId !== open) {
        problems.push(`seq ${event.seq}：command/done ${commandId} 配不到開著的 command/run`);
      } else {
        open = undefined;
      }
    }
  }
  if (open !== undefined) problems.push(`日誌結尾：${open} 沒有 command/done`);
  return problems;
}

const countOf = (events: readonly SessionEvent[], type: SessionEvent['type']): number =>
  events.filter((event) => event.type === type).length;

function fixtureEvents(): SessionEvent[] {
  const path = fileURLToPath(new URL('./fixtures/command-lifecycle.jsonl', import.meta.url));
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as SessionEvent);
}

/** 經 `SessionLog` 的 seed 重播：信封與資料不合格的夾具在這裡就拋。 */
const replayed = (events: readonly SessionEvent[]): readonly SessionEvent[] =>
  new SessionLog('command-lifecycle', { seed: events }).events;

describe('重播的命令日誌夾具', () => {
  it('每一次 command/run 都配得到自己的 command/done', () => {
    const events = replayed(fixtureEvents());
    // 防空轉：夾具裡沒有命令事件的話，下面那一句什麼都沒驗。
    expect(countOf(events, 'command/run')).toBe(5);
    expect(countOf(events, 'command/done')).toBe(4);
    expect(pairingProblems(events)).toEqual([]);
  });
});

describe('這一版執行器寫的日誌', () => {
  const commands = (...definitions: CommandDefinition[]) => {
    const registry = createRegistry();
    const leave = registry.enter({ id: 'alpha#0', name: 'alpha' });
    for (const definition of definitions) registry.commands.register(definition);
    leave();
    return registry.commands;
  };

  it('成功、回錯誤、拋錯、中止、不收附件，兩個執行器寫同一份日誌：配對都對得上', async () => {
    const abort = new AbortController();
    const registry = commands(
      { name: 'ok', description: '成功', handler: () => ({ kind: 'success' }) },
      { name: 'no', description: '失敗', handler: () => ({ kind: 'error', text: '不行' }) },
      {
        name: 'boom',
        description: '拋錯',
        handler: () => {
          throw new Error('炸了');
        },
      },
      {
        name: 'stop',
        description: '中止',
        handler: () => {
          abort.abort(new Error('收了'));
          return new Promise<never>(() => undefined);
        },
      },
    );
    const sessionLog = new SessionLog('live');
    const signal = new AbortController().signal;
    const first = createCommandExecutor({ commands: registry, sessionLog });
    await first.execute('/ok', signal);
    await first.execute('/no', signal);
    await expect(first.execute('/boom', signal)).rejects.toThrow('炸了');
    await expect(first.execute('/stop', abort.signal)).rejects.toThrow('收了');
    await first.execute('/ok', signal, { admit: () => Promise.reject(new Error('走不到')) });
    // 續接會重建執行器：兩個執行器的 commandId 不能撞。
    const second = createCommandExecutor({ commands: registry, sessionLog });
    await second.execute('/ok', signal);

    expect(countOf(sessionLog.events, 'command/run')).toBe(6);
    expect(countOf(sessionLog.events, 'command/done')).toBe(6);
    expect(pairingProblems(sessionLog.events)).toEqual([]);
  });
});

describe('這份檢查看得到缺陷', () => {
  const events = fixtureEvents();
  const nth = (type: SessionEvent['type'], index: number): SessionEvent =>
    events.filter((event) => event.type === type)[index]!;

  it('拿掉一筆 command/done：下一個 command/run 撞上還開著的那一次', () => {
    const dropped = nth('command/done', 0);
    expect(pairingProblems(events.filter((event) => event !== dropped))).toEqual([
      expect.stringContaining('還沒落定就開了下一個'),
    ]);
  });

  it('拿掉一筆 command/run：它的 command/done 配不到開著的那一次', () => {
    const dropped = nth('command/run', 0);
    expect(pairingProblems(events.filter((event) => event !== dropped))).toEqual([
      expect.stringContaining('配不到開著的 command/run'),
    ]);
  });

  it('拿掉最後一筆 command/done：結尾懸著', () => {
    const dropped = nth('command/done', 3);
    expect(pairingProblems(events.filter((event) => event !== dropped))).toEqual([
      expect.stringContaining('沒有 command/done'),
    ]);
  });

  it('兩筆 command/run 用同一個 commandId', () => {
    const [first, second] = [nth('command/run', 0), nth('command/run', 1)];
    const reused = (first.data as { commandId: string }).commandId;
    const original = (second.data as { commandId: string }).commandId;
    const mutated = events.map((event) =>
      (event.data as { commandId?: string }).commandId === original
        ? ({ ...event, data: { ...(event.data as object), commandId: reused } } as SessionEvent)
        : event,
    );
    expect(pairingProblems(mutated)).toEqual([expect.stringContaining('重複的 commandId')]);
  });
});
