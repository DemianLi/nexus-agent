/**
 * 會話註冊表：**它就是「三個消費者不用有人記得重接」那件事本身**。
 *
 * 所以這一檔驗的重點不是 Map 的行為，是三件會讓消費者漏掉一份會話的事：訂閱當下有沒有
 * 補歷史、新開的那份有沒有**在 `open()` 回傳前**就通知出去、退訂之後會不會還在收。
 */

import { describe, expect, it } from 'vitest';
import { SessionRegistry } from './session-registry.js';
import type { SessionEntry } from './session-registry.js';
import type { SessionAddress } from './session-address.js';

const WORKER: SessionAddress = { kind: 'subagent', runId: 'tools:worker-1' };
const OTHER: SessionAddress = { kind: 'subagent', runId: 'tools:worker-2' };

/** 只收身分，斷言讀起來短一點。 */
function kindsOf(seen: readonly SessionEntry[]): string[] {
  return seen.map((entry) =>
    entry.address.kind === 'root' ? 'root' : `subagent:${entry.address.runId}`,
  );
}

describe('SessionRegistry', () => {
  it('建構完就有 root——「一份會話都沒有」不是一個表達得出來的狀態', () => {
    const sessions = new SessionRegistry('thread-1');
    expect(sessions.list()).toHaveLength(1);
    expect(sessions.root.sessionId).toBe('thread-1');
  });

  it('同一個身分開兩次是同一份', () => {
    const sessions = new SessionRegistry('thread-1');
    expect(sessions.open(WORKER)).toBe(sessions.open(WORKER));
    expect(sessions.list()).toHaveLength(2);
  });

  it('subagent 的 id 掛在 root 底下——血緣讀得出來', () => {
    const sessions = new SessionRegistry('thread-1');
    expect(sessions.open(WORKER).sessionId).toBe('thread-1/tools:worker-1');
  });

  it('`get` 不會順手開一份', () => {
    const sessions = new SessionRegistry('thread-1');
    expect(sessions.get(WORKER)).toBeUndefined();
    expect(sessions.list()).toHaveLength(1);
  });

  it('訂閱當下先補歷史，再收後續，而且不重送', () => {
    const sessions = new SessionRegistry('thread-1');
    sessions.open(WORKER);
    const seen: SessionEntry[] = [];
    sessions.observe((entry) => seen.push(entry));
    expect(kindsOf(seen)).toEqual(['root', 'subagent:tools:worker-1']);
    sessions.open(OTHER);
    expect(kindsOf(seen)).toEqual(['root', 'subagent:tools:worker-1', 'subagent:tools:worker-2']);
  });

  /**
   * **這一條是訂閱者能不能信任這張表的關鍵。**
   *
   * 呼叫 `open()` 的人（模型工具）拿到日誌的下一件事就是往裡面寫。通知要是排到下一個
   * tick，那一筆會落在每一位訂閱者掛上之前——遙測漏掉它、參與者的折疊
   * 從第二筆才開始。**兩種都是靜默的。**
   */
  it('新開的那份在 `open()` 回傳之前就通知出去了', () => {
    const sessions = new SessionRegistry('thread-1');
    const seen: SessionEntry[] = [];
    sessions.observe((entry) => seen.push(entry));
    seen.length = 0;
    const log = sessions.open(WORKER);
    // 同步：這一行在 `open()` 回來之後、任何 await 之前。
    expect(seen).toHaveLength(1);
    expect(seen[0]?.log).toBe(log);
  });

  it('退訂之後不再收，而且退訂是冪等的', () => {
    const sessions = new SessionRegistry('thread-1');
    const seen: SessionEntry[] = [];
    const stop = sessions.observe((entry) => seen.push(entry));
    seen.length = 0;
    stop();
    stop();
    sessions.open(WORKER);
    expect(seen).toEqual([]);
  });

  it('兩位訂閱者都收得到，順序照掛上去的順序', () => {
    const sessions = new SessionRegistry('thread-1');
    const order: string[] = [];
    sessions.observe(() => order.push('first'));
    sessions.observe(() => order.push('second'));
    order.length = 0;
    sessions.open(WORKER);
    expect(order).toEqual(['first', 'second']);
  });

  /**
   * **訂閱者拋錯不吞。**
   *
   * 它跑在 `open()` 的呼叫堆疊上，而那多半是某顆工具的第一次寫入。吞掉的話，「這份會話
   * 沒有被任何人接上」會變成一個沒有徵兆的狀態——正是這張表要消滅的東西。接住它是各
   * 消費者自己的事（三個 runner 都各自圍堵參與者）。
   */
  it('訂閱者拋錯往外拋，不變成一行 warn', () => {
    const sessions = new SessionRegistry('thread-1');
    // 掃歷史那一趟先放行，要驗的是**後來開的那一份**。
    let armed = false;
    sessions.observe(() => {
      if (armed) throw new Error('接不上');
    });
    armed = true;
    expect(() => sessions.open(WORKER)).toThrow(/接不上/u);
  });
});

describe('耐久檢查點的入口（#599）', () => {
  it('一位排空者都沒有：立刻 resolve，回 false', async () => {
    const sessions = new SessionRegistry('root-1');
    expect(await sessions.flush(sessions.root)).toBe(false);
  });

  it('每一位排空者都被問到同一份，全部排完才 resolve', async () => {
    const sessions = new SessionRegistry('root-1');
    const worker = sessions.open(WORKER);
    const asked: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    sessions.onFlush(async (log) => {
      asked.push(`a:${log.sessionId}`);
      await slow;
    });
    sessions.onFlush((log) => {
      asked.push(`b:${log.sessionId}`);
      return Promise.resolve();
    });
    let settled = false;
    const pending = sessions.flush(worker).then((participated) => {
      settled = true;
      return participated;
    });
    await Promise.resolve();
    expect(asked).toEqual(['a:root-1/tools:worker-1', 'b:root-1/tools:worker-1']);
    expect(settled).toBe(false);
    release();
    expect(await pending).toBe(true);
  });

  it('排空者拒絕就往外拋，不接', async () => {
    const sessions = new SessionRegistry('root-1');
    sessions.onFlush(() => Promise.reject(new Error('磁碟滿了')));
    await expect(sessions.flush(sessions.root)).rejects.toThrow('磁碟滿了');
  });

  it('退訂之後不再被問，退訂冪等', async () => {
    const sessions = new SessionRegistry('root-1');
    let asked = 0;
    const off = sessions.onFlush(() => {
      asked += 1;
      return Promise.resolve();
    });
    off();
    off();
    expect(await sessions.flush(sessions.root)).toBe(false);
    expect(asked).toBe(0);
  });
});

describe('SessionRegistry：子代理從落盤接回來（#1271）', () => {
  const stored = {} as never;
  function earlierOf(address: SessionAddress) {
    const origin = new SessionRegistry('thread-1');
    const log = origin.open(address);
    log.append('turn/start', { kind: 'message', text: '重啟前' });
    log.append('turn/end', {});
    return log.events;
  }

  it('以上一個行程的事件為 seed；訂閱者在 open() 回傳前就拿到 resume 把手', () => {
    const sessions = new SessionRegistry('thread-1');
    const seen: SessionEntry[] = [];
    sessions.observe((entry) => seen.push(entry));
    const events = earlierOf(WORKER);
    const log = sessions.open(WORKER, { events, stored });
    expect(log.events.slice(0, 2).map((event) => event.type)).toEqual(['turn/start', 'turn/end']);
    expect(log.events.at(-1)?.type).toBe('session/end-seed');
    const entry = seen.find((each) => each.address.kind === 'subagent');
    expect(entry?.resume).toEqual({ events, stored });
    // root 沒有 resume，行為同改動之前。
    expect(seen.find((each) => each.address.kind === 'root')?.resume).toBeUndefined();
  });

  it('這個身分已經開著還硬要接回來是呼叫端的 bug：拋，不靜靜忽略（同一份落盤會有兩個寫者）', () => {
    const sessions = new SessionRegistry('thread-1');
    sessions.open(WORKER);
    expect(() => sessions.open(WORKER, { events: earlierOf(OTHER), stored })).toThrow(/已經開著/);
  });

  it('沒帶 resume 的 open 不受影響：開過的回同一份、新的是空的', () => {
    const sessions = new SessionRegistry('thread-1');
    expect(sessions.open(OTHER).events).toEqual([]);
    expect(sessions.open(OTHER)).toBe(sessions.open(OTHER));
  });
});

/** #1895：觀察者拋錯時，這次剛放進去的那一筆要撤掉。 */
describe('SessionRegistry：觀察者拋錯就撤掉那一筆', () => {
  const stored = {} as never;
  const boom = new Error('接不上');

  /** 兩份子會話先開好，再掛兩位觀察者；第二位對 `WORKER` 的前 `failures` 次通知拋。 */
  function setup(failures: number) {
    const sessions = new SessionRegistry('thread-1');
    sessions.open(OTHER);
    const first: SessionEntry[] = [];
    const last: SessionEntry[] = [];
    sessions.observe((entry) => first.push(entry));
    let left = failures;
    sessions.observe((entry) => {
      if (entry.address.kind === 'subagent' && entry.address.runId === 'tools:worker-1') {
        if (left-- > 0) throw boom;
      }
    });
    sessions.observe((entry) => last.push(entry));
    first.length = 0;
    last.length = 0;
    return { sessions, first, last };
  }

  it('原錯往外拋；那一筆撤掉，root 與其他子代理的還在', () => {
    const { sessions, last } = setup(1);
    let thrown: unknown;
    try {
      sessions.open(WORKER);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(boom);
    expect(sessions.get(WORKER)).toBeUndefined();
    expect(kindsOf(sessions.list())).toEqual(['root', 'subagent:tools:worker-2']);
    expect(last).toEqual([]);
  });

  it('第二次開是新的一份，每一位都收到通知；第三次回同一份、不再通知', () => {
    const { sessions, first, last } = setup(1);
    expect(() => sessions.open(WORKER)).toThrow(boom);
    const second = sessions.open(WORKER);
    expect(second).not.toBe(first[0]?.log);
    expect(first.map((entry) => entry.log)).toEqual([first[0]?.log, second]);
    expect(last.map((entry) => entry.log)).toEqual([second]);
    expect(sessions.open(WORKER)).toBe(second);
    expect(first).toHaveLength(2);
    expect(last).toHaveLength(1);
  });

  it('帶 resume 的也一樣：第二次帶 resume 開得起來，開著之後再帶照舊拋', () => {
    const { sessions, last } = setup(1);
    const resume = { events: [], stored };
    expect(() => sessions.open(WORKER, resume)).toThrow(boom);
    const log = sessions.open(WORKER, resume);
    expect(last.map((entry) => [entry.log, entry.resume])).toEqual([[log, resume]]);
    expect(() => sessions.open(WORKER, resume)).toThrow(/已經開著/);
    expect(sessions.get(WORKER)).toBe(log);
  });
});
