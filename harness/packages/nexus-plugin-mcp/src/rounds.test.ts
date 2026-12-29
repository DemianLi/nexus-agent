/** 每輪開頭那一位的狀態機：等多久、同時幾個 `open`、什麼時候生效、關掉之後留不留東西。連線是假的，時間用假的時鐘。 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { McpRounds, McpServerRow, ROUND_WAIT_MS } from './rounds.js';
import type { McpConnection, McpOpening } from './rounds.js';
import type { McpApproval } from './approval.js';
import {
  AnnouncedStates,
  MCP_SERVER_STATE_MARKER,
  MCP_SERVER_STATE_SOURCE,
  serverStateMarkOf,
  serverStateMessage,
} from '@nexus/tools';
import type { McpAnnouncedState } from '@nexus/tools';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function connection(...names: string[]): McpConnection & { off: boolean; disposed: number } {
  const made = {
    off: false,
    disposed: 0,
    tools: names.map((name) => ({ name }) as never),
    rawNameOf: new Map(names.map((name) => [name, name.split('__').at(-1)!])),
    source: { instructions: '', request: () => Promise.resolve(undefined) },
    hidden: () => made.off,
    dispose: () => {
      made.disposed += 1;
      return Promise.resolve();
    },
  };
  return made;
}

/** 一台還沒連上的；每次 `open` 由測試決定什麼時候、怎麼落定。 */
function waiting(name: string, approval: McpApproval = { default: 'allow' }) {
  const opens: ((opening: McpOpening) => void)[] = [];
  const warnings: string[] = [];
  const open = (signal: AbortSignal) =>
    new Promise<McpOpening>((resolve) => {
      opens.push(resolve);
      signal.addEventListener('abort', () => {
        resolve({ kind: 'waiting', state: 'not-connected' });
      });
    });
  const warn = (message: string) => void warnings.push(message);
  const row = new McpServerRow(name, warn, { state: 'not-connected', open }, approval);
  return { row, opens, warnings };
}

const never = new AbortController().signal;
const free = (): undefined => undefined;
const failed: McpOpening = { kind: 'waiting', state: 'not-connected' };

function logged(server: string, state: McpAnnouncedState, source = MCP_SERVER_STATE_SOURCE) {
  return {
    type: 'user/message',
    data: {
      source: { kind: 'plugin', plugin: source },
      message: { data: { additional_kwargs: { [MCP_SERVER_STATE_MARKER]: { server, state } } } },
    },
  };
}

/** 掛好這幾台，並過了「掛載時才剛試過」的那一段。 */
async function mounted(...rows: McpServerRow[]): Promise<McpRounds> {
  const rounds = new McpRounds();
  for (const row of rows) rounds.add(row);
  await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
  return rounds;
}

/** 一輪開頭落定了沒。 */
function begin(rounds: McpRounds, signal = never) {
  const seen: { round?: Awaited<ReturnType<McpRounds['begin']>>; settled: boolean } = {
    settled: false,
  };
  const done = rounds.begin({ signal, problemWith: free }).then((round) => {
    if (round !== undefined) seen.round = round;
    seen.settled = true;
  });
  return { seen, done };
}

describe('一輪開頭', () => {
  it('幾台一起等，總共 2 秒；到了不取消，下一輪沿用同一個 open，晚到的到那時才生效', async () => {
    const [a, b] = [waiting('a'), waiting('b')];
    const rounds = await mounted(a.row, b.row);
    const first = begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS - 1);
    expect(first.seen.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.seen.settled).toBe(true);
    expect(first.seen.round?.tools).toEqual([]);

    const up = connection('mcp__a__x');
    a.opens[0]!({ kind: 'up', connection: up });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.row.state).toBe('not-connected');
    expect(a.row.lateTools).toEqual([]);

    const second = begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    expect(second.seen.round?.tools).toEqual(up.tools);
    expect(a.opens).toHaveLength(1);
    expect(b.opens).toHaveLength(1);
  });

  it('全部落定就不等滿；上一輪留下的那次失敗了、還有時間就再開一次，沒時間就不開', async () => {
    const { row, opens } = waiting('a');
    const rounds = await mounted(row);
    const first = begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    const second = begin(rounds);
    await vi.advanceTimersByTimeAsync(500);
    opens[0]!(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toHaveLength(2);
    opens[1]!({ kind: 'up', connection: connection('mcp__a__x') });
    await second.done;
    expect(second.seen.round?.tools).toHaveLength(1);
    expect(first.seen.round?.tools).toEqual([]);

    const other = waiting('b');
    rounds.add(other.row);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    void begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    void begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    other.opens[0]!(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(other.opens).toHaveLength(1);
  });

  it('上一輪留下的那次在這一輪落定：開到了、或再試也不會好，都不再開', async () => {
    for (const opening of [
      { kind: 'up', connection: connection('mcp__a__x') },
      { kind: 'broken' },
    ] as const) {
      const { row, opens } = waiting('a');
      const rounds = await mounted(row);
      void begin(rounds);
      await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
      const second = begin(rounds);
      opens[0]!(opening);
      await second.done;
      expect(opens).toHaveLength(1);
      expect(row.state).toBe(opening.kind === 'up' ? 'available' : 'unavailable');
    }
  });

  it('兩個同時等著的，上一次失敗之後只再開一次', async () => {
    const { row, opens } = waiting('a');
    void row.seek(never);
    void row.seek(never);
    void row.seek(never);
    opens[0]!(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toHaveLength(2);
  });

  it('掛載時才剛試過的第一輪不再試；隔久了、或第二輪就試', async () => {
    const [fresh, stale] = [waiting('a'), waiting('b')];
    const rounds = new McpRounds();
    rounds.add(fresh.row);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS - 1);
    const first = begin(rounds);
    await first.done;
    expect(fresh.opens).toHaveLength(0);
    void begin(rounds);
    expect(fresh.opens).toHaveLength(1);
    void begin(await mounted(stale.row));
    expect(stale.opens).toHaveLength(1);
  });

  it('按停止：馬上回、什麼都不生效；一開始就停了的連 open 都不叫', async () => {
    const { row, opens } = waiting('a');
    const rounds = await mounted(row);
    const stop = new AbortController();
    const stopped = begin(rounds, stop.signal);
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await stopped.done;
    expect(stopped.seen.round).toBeUndefined();
    const again = begin(rounds, stop.signal);
    await again.done;
    expect(opens).toHaveLength(1);
  });

  it('藏起來與放回來到下一輪開頭才換；中途補上的藏起來時從清單拿掉', async () => {
    const present = connection('mcp__m__x');
    const { row, opens } = waiting('a');
    const atMount = new McpServerRow('m', () => undefined, present, { default: 'allow' });
    const rounds = await mounted(atMount, row);
    const first = begin(rounds);
    const late = connection('mcp__a__x');
    opens[0]!({ kind: 'up', connection: late });
    await first.done;
    expect(first.seen.round?.tools).toEqual(late.tools);
    present.off = true;
    late.off = true;
    expect([atMount.state, row.state]).toEqual(['available', 'available']);
    const second = begin(rounds);
    await second.done;
    expect([atMount.state, row.state]).toEqual(['unavailable', 'unavailable']);
    expect(second.seen.round?.tools).toEqual([]);
    late.off = false;
    const third = begin(rounds);
    await third.done;
    expect(third.seen.round?.tools).toEqual(late.tools);
  });

  it('後來又補一台：排在先補的後面，不管掛載的先後', async () => {
    const [a, b] = [waiting('a'), waiting('b')];
    const rounds = await mounted(a.row, b.row);
    const first = begin(rounds);
    a.opens[0]!(failed);
    b.opens[0]!({ kind: 'up', connection: connection('mcp__b__x') });
    await first.done;
    const second = begin(rounds);
    a.opens[1]!({ kind: 'up', connection: connection('mcp__a__x') });
    await second.done;
    expect(second.seen.round?.tools.map(({ name }) => name)).toEqual(['mcp__b__x', 'mcp__a__x']);
  });

  it('列了兩次、或宿主說補不了：整台不補、收掉、不再試', async () => {
    for (const [names, problem] of [
      [['mcp__a__x', 'mcp__a__x'], undefined],
      [['mcp__a__x', 'mcp__a__y'], '轉不成工具'],
    ] as const) {
      const { row, opens, warnings } = waiting('a');
      const rounds = await mounted(row);
      const up = connection(...names);
      const round = rounds.begin({ signal: never, problemWith: () => problem });
      opens[0]!({ kind: 'up', connection: up });
      expect((await round)?.tools).toEqual([]);
      expect(row.state).toBe('unavailable');
      expect(up.disposed).toBe(1);
      expect(warnings.join()).toContain(problem ?? '列了兩次');
      await rounds.begin({ signal: never, problemWith: free });
      expect(opens).toHaveLength(1);
    }
  });

  it('還沒連上的，狀態跟著最近一次 open', async () => {
    const { row, opens } = waiting('a');
    const rounds = await mounted(row);
    const first = begin(rounds);
    opens[0]!({ kind: 'waiting', state: 'unavailable' });
    await first.done;
    expect(row.state).toBe('unavailable');
  });

  it('再試也不會好的那一種：之後不再開', async () => {
    const { row, opens } = waiting('a');
    const rounds = await mounted(row);
    const first = begin(rounds);
    opens[0]!({ kind: 'broken' });
    await first.done;
    await begin(rounds).done;
    expect(row.state).toBe('unavailable');
    expect(opens).toHaveLength(1);
  });
});

describe('核准規則', () => {
  it('跟著登記換：補上之前比前綴，補上之後比名字；掛載時就有的放行，再試也不會好的不列', async () => {
    const { row, opens } = waiting('a', { default: 'ask' });
    const made = (name: string, start: McpConnection | 'broken') =>
      new McpServerRow(name, () => undefined, start, { default: 'ask' });
    const rounds = await mounted(row, made('m', connection('mcp__m__x')), made('gone', 'broken'));
    const mountedRow = { match: { kind: 'names', names: ['mcp__m__x'] }, decision: 'pass' };
    expect(rounds.gateRules().rules).toEqual([
      mountedRow,
      expect.objectContaining({ match: { kind: 'prefix', prefix: 'mcp__a__' }, decision: 'ask' }),
    ]);
    const round = begin(rounds);
    opens[0]!({ kind: 'up', connection: connection('mcp__a__x') });
    await round.done;
    expect(rounds.gateRules().rules).toEqual([
      expect.objectContaining({
        match: { kind: 'names', names: ['mcp__a__x'] },
        decision: 'ask',
        reason: [expect.stringContaining('MCP server a 的工具 x ')],
      }),
      { match: { kind: 'names', names: ['mcp__a__x'] }, decision: 'pass' },
      mountedRow,
    ]);
  });
});

describe('對話關掉', () => {
  it('進行中的 open 放棄、開到的收掉，之後不再開', async () => {
    const { row, opens } = waiting('a');
    const rounds = await mounted(row);
    void begin(rounds);
    await vi.advanceTimersByTimeAsync(ROUND_WAIT_MS);
    const pending = row.dispose();
    await pending;
    await row.seek(never);
    expect(opens).toHaveLength(1);
  });

  it('關掉之後才開到的、開到還沒生效的、已經補上的，都收掉', async () => {
    const late = connection('mcp__a__x');
    let land = (): void => undefined;
    const open = () =>
      new Promise<McpOpening>(
        (resolve) => (land = () => resolve({ kind: 'up', connection: late })),
      );
    const retry = { state: 'not-connected', open } as const;
    const stubborn = new McpServerRow('a', () => undefined, retry, { default: 'allow' });
    void stubborn.seek(never);
    const closing = stubborn.dispose();
    land();
    await closing;
    expect(late.disposed).toBe(1);

    for (const adopted of [false, true]) {
      const { row, opens } = waiting('b');
      const up = connection('mcp__b__x');
      const seeking = row.seek(never);
      opens[0]!({ kind: 'up', connection: up });
      await seeking;
      if (adopted) row.adopt(free);
      await row.dispose();
      expect(up.disposed).toBe(1);
    }
  });

  it('掛載時就連上的不在這裡收', async () => {
    const present = connection('mcp__m__x');
    await new McpServerRow('m', () => undefined, present, { default: 'allow' }).dispose();
    expect(present.disposed).toBe(0);
  });
});

describe('告訴模型的狀態', () => {
  const now = (...pairs: [string, 'not-connected' | 'unavailable' | 'available'][]) =>
    new Map(pairs);

  it('跟最後講過的不同才講；沒講過的當作可用；清掉只看設定，不看這次掛上了哪幾台', () => {
    const states = new AnnouncedStates();
    expect(states.outdated(now(['a', 'available'], ['b', 'not-connected']))).toEqual([
      { server: 'b', state: 'not-connected' },
    ]);
    for (const [server, state] of [
      ['b', 'not-connected'],
      ['gone', 'unavailable'],
      ['fine', 'not-connected'],
      ['fine', 'available'],
    ] as const) {
      states.advance(logged(server, state));
    }
    expect(states.outdated(now(['b', 'not-connected']))).toEqual([]);
    expect(states.removed(new Set(['b', 'gone']))).toEqual([]);
    expect(states.removed(new Set(['b']))).toEqual([{ server: 'gone', state: 'removed' }]);
    states.advance(logged('gone', 'removed'));
    expect(states.removed(new Set(['b']))).toEqual([]);
    expect(states.outdated(now(['b', 'available'], ['gone', 'available']))).toEqual([
      { server: 'b', state: 'available' },
      { server: 'gone', state: 'available' },
    ]);
  });

  it('只認自己寫的、形狀對的記號', () => {
    expect(serverStateMarkOf(logged('a', 'removed'))).toEqual({ server: 'a', state: 'removed' });
    expect(serverStateMarkOf(logged('a', 'available', 'other'))).toBeUndefined();
    expect(serverStateMarkOf(logged('a', 'constructor' as never))).toBeUndefined();
    expect(serverStateMarkOf(logged(1 as never, 'available'))).toBeUndefined();
    const own = logged('a', 'available');
    expect(serverStateMarkOf({ ...own, type: 'assistant/message' })).toBeUndefined();
    expect(
      serverStateMarkOf({ ...own, data: { ...own.data, source: { kind: 'user' } } }),
    ).toBeUndefined();
  });

  it('訊息與記號的字面：畫面讀記號，改了要跟著改', () => {
    expect(serverStateMessage({ server: 'crm', state: 'available' })).toEqual({
      content:
        'MCP server "crm" is available. Its tools can be called from now on. ' +
        'Earlier replies saying that it was not connected or unavailable are out of date.',
      additionalKwargs: { nexus_mcp_server_state: { server: 'crm', state: 'available' } },
    });
    for (const state of ['not-connected', 'unavailable', 'removed'] as const) {
      expect(serverStateMessage({ server: 'crm', state }).content).not.toMatch(/can be called/u);
    }
  });
});
