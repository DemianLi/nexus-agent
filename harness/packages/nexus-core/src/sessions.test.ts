/**
 * `sessions` 通道：註冊、撤銷，與接線的三道防護。
 */

import { HumanMessage } from '@langchain/core/messages';
import { describe, expect, it, vi } from 'vitest';

import { toLoggedMessage } from './logged-message.js';
import { createRegistry } from './registry.js';
import { SessionLog } from './session-log.js';
import { SessionRegistry } from './session-registry.js';
import { createSessionRunner } from './sessions.js';
import type { SessionEvent } from './session-log.js';
import type { SessionInstaller } from './sessions.js';

const ORIGIN = { id: 'p#0', name: 'p' };

function registryWith(...installers: SessionInstaller[]): ReturnType<typeof createRegistry> {
  const registry = createRegistry();
  const exit = registry.enter(ORIGIN);
  for (const installer of installers) registry.sessions.join(installer);
  exit();
  return registry;
}

/** 這一份測試檔驗的是 runner 本身，身分固定用 root。 */
const ROOT_ADDRESS = { kind: 'root' } as const;

describe('註冊', () => {
  it('apply 之外呼叫 join 會拋——沒有 origin 就指不出是誰', () => {
    const registry = createRegistry();
    expect(() => registry.sessions.join(() => undefined)).toThrow(/只能在 plugin 的 apply 裡/u);
  });

  it('註冊的參與者帶著是誰註冊的', () => {
    const installer: SessionInstaller = () => undefined;
    const registry = registryWith(installer);
    const entries = registry.sessions.installers();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.value).toBe(installer);
    expect(entries[0]?.origin).toEqual(ORIGIN);
  });

  it('undo 只撤銷那一次，而且冪等', () => {
    const registry = createRegistry();
    const exit = registry.enter(ORIGIN);
    const undoFirst = registry.sessions.join(() => undefined);
    registry.sessions.join(() => undefined);
    exit();
    expect(registry.sessions.installers()).toHaveLength(2);
    undoFirst();
    undoFirst();
    expect(registry.sessions.installers()).toHaveLength(1);
  });

  it('不具名——同一個 installer 掛兩次是兩位參與者，不是重名', () => {
    const installer: SessionInstaller = () => undefined;
    const registry = registryWith(installer, installer);
    expect(registry.sessions.installers()).toHaveLength(2);
  });
});

function attach(
  log: SessionLog,
  registry: ReturnType<typeof registryWith>,
  extra: { readonly warn?: (message: string) => void } = {},
) {
  return createSessionRunner({
    address: ROOT_ADDRESS,
    log,
    rootLog: log,
    installers: registry.sessions.installers(),
    ...extra,
  });
}

describe('接線', () => {
  it('交出去的日誌寫得動，而且寫進去的東西自己看得到', () => {
    const log = new SessionLog('s');
    const seen: SessionEvent[] = [];
    const registry = registryWith((subject) => {
      subject.observe((event) => seen.push(event));
      subject.log.append('turn/start', { kind: 'resume' });
    });
    attach(log, registry);
    expect(log.length).toBe(1);
    // 安裝當下寫的那一筆走的是重播那條路：observe 是先暫存、裝完才重播的。
    expect(seen.map((event) => event.type)).toEqual(['turn/start']);
  });

  it('安裝當下寫進去的那一筆，寫的人自己當場就看得到', () => {
    // **這一條釘的是 `observe()` 當場生效**，不是等這一輪裝完才一起掛上。暫存的話，
    // 一個安裝期就記東西的參與者（`@nexus/plugin-goal` 的服務就是這種形狀）讀回來會
    // 看到一份沒有那一筆的折疊——而它接著會拿那份折疊去做決定。
    const log = new SessionLog('s');
    let seenDuringInstall = 0;
    const registry = registryWith((subject) => {
      subject.observe(() => {
        seenDuringInstall += 1;
      });
      subject.log.append('turn/start', { kind: 'resume' });
      expect(seenDuringInstall).toBe(1);
    });
    attach(log, registry);
    expect(seenDuringInstall).toBe(1);
  });

  it('後裝的參與者看得到先裝的那位寫進去的東西', () => {
    const log = new SessionLog('s');
    const seen: string[] = [];
    const registry = registryWith(
      (subject) => {
        subject.log.append('turn/start', { kind: 'resume' });
      },
      (subject) => {
        subject.observe((event) => seen.push(event.type));
      },
    );
    attach(log, registry);
    expect(seen).toEqual(['turn/start']);
  });

  it('安裝當下先重播日誌裡已經有的，之後才收後續', () => {
    const log = new SessionLog('s');
    log.append('turn/start', { kind: 'message', text: '先來的' });
    const seen: string[] = [];
    const registry = registryWith((subject) => {
      subject.observe((event) => seen.push(event.type));
    });
    attach(log, registry);
    expect(seen).toEqual(['turn/start']);
    log.append('turn/end', {});
    expect(seen).toEqual(['turn/start', 'turn/end']);
  });

  it('裝到一半失敗就整個不算，其他參與者照裝', () => {
    const log = new SessionLog('s');
    const warn = vi.fn();
    const seen: string[] = [];
    const registry = registryWith(
      (subject) => {
        subject.observe(() => seen.push('壞掉的'));
        throw new Error('裝不起來');
      },
      (subject) => {
        subject.observe(() => seen.push('好的'));
      },
    );
    attach(log, registry, { warn });
    log.append('turn/end', {});
    expect(seen).toEqual(['好的']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/參與者安裝失敗/u);
  });

  it('安裝失敗的那位連已經收過事件的觀察者也一起拿掉', () => {
    const log = new SessionLog('s');
    log.append('turn/start', { kind: 'resume' });
    const warn = vi.fn();
    const seen: string[] = [];
    const registry = registryWith((subject) => {
      subject.observe((event) => seen.push(event.type));
      throw new Error('重播完才發現裝不起來');
    });
    attach(log, registry, { warn });
    // 重播那一筆它收到了——那是沒辦法收回的事實，所以斷言的是**之後**不再收。
    expect(seen).toEqual(['turn/start']);
    log.append('turn/end', {});
    expect(seen).toEqual(['turn/start']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('參與者拋錯被圍堵成一行 warn，後面的照樣收得到', () => {
    const log = new SessionLog('s');
    const warn = vi.fn();
    const seen: string[] = [];
    const registry = registryWith(
      (subject) => {
        subject.observe(() => {
          throw new Error('看壞了');
        });
      },
      (subject) => {
        subject.observe(() => seen.push('好的'));
      },
    );
    attach(log, registry, { warn });
    log.append('turn/end', {});
    expect(seen).toEqual(['好的']);
    expect(warn.mock.calls[0]?.[0]).toMatch(/參與者拋了/u);
  });

  it('detach 先退訂再倒著收 disposer，而且冪等', () => {
    const log = new SessionLog('s');
    const order: string[] = [];
    const seen: string[] = [];
    const registry = registryWith(
      (subject) => {
        subject.observe(() => seen.push('先'));
        return () => order.push('先');
      },
      () => () => order.push('後'),
    );
    const detach = attach(log, registry);
    detach();
    detach();
    expect(order).toEqual(['後', '先']);
    log.append('turn/end', {});
    expect(seen).toEqual([]);
  });

  it('一位參與者都沒有時不訂閱，detach 也是安全的', () => {
    const log = new SessionLog('s');
    const detach = createSessionRunner({
      address: ROOT_ADDRESS,
      log,
      rootLog: log,
      installers: [],
    });
    expect(() => detach()).not.toThrow();
    expect(() => log.append('turn/end', {})).not.toThrow();
  });
});

/**
 * **`forCall` 是模型工具那條線**——dsh 的 `exec.agent.session` 在我們這裡的對應物。
 *
 * 四格各驗一次，包含三格「找不到」。三格刻意不合成一個 `undefined`：三種要修的東西不
 * 一樣，併起來之後後兩種永遠會被讀成第一種。
 */
describe('forCall', () => {
  const inSubagent = { configurable: { checkpoint_ns: 'tools:parent|tools:self' } };
  const atRoot = { configurable: { checkpoint_ns: 'tools:self' } };

  it('沒綁註冊表就是 not-attached', () => {
    expect(createRegistry().sessions.forCall(atRoot)).toEqual({ kind: 'not-attached' });
  });

  it('綁了就挑得出 root 那一份', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    expect(registry.sessions.forCall(atRoot)).toEqual({
      kind: 'ok',
      address: { kind: 'root' },
      log: sessions.root,
    });
  });

  it('subagent 的那一份是**開出來的**——第一次問的時候才出生', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    expect(sessions.list()).toHaveLength(1);
    const found = registry.sessions.forCall(inSubagent);
    expect(found.kind).toBe('ok');
    expect(sessions.list()).toHaveLength(2);
    expect(found.kind === 'ok' && found.log).toBe(
      sessions.get({ kind: 'subagent', runId: 'tools:parent' }),
    );
  });

  it('認不出呼叫者時是 unknown-caller，**不猜成 root**', () => {
    const registry = createRegistry();
    registry.sessions.bind(new SessionRegistry('t'));
    expect(registry.sessions.forCall({})).toEqual({ kind: 'unknown-caller' });
  });

  /**
   * 一次組裝配多條 thread（`serve.ts` 那種共用組裝的用法）會走到這裡。
   * **綁的時候不拋**——照 `@nexus/plugin-goal` 對同一件事的做法，多了少了都由呼叫當場
   * 說出來，因為接線的時候真正的問題（挑不出來）還沒發生。
   */
  it('綁了兩張就是 ambiguous，而且綁的當下不拋', () => {
    const registry = createRegistry();
    const undoFirst = registry.sessions.bind(new SessionRegistry('t1'));
    registry.sessions.bind(new SessionRegistry('t2'));
    expect(registry.sessions.forCall(atRoot)).toEqual({ kind: 'ambiguous', count: 2 });
    // 解掉一張就又挑得出來了。
    undoFirst();
    expect(registry.sessions.forCall(atRoot).kind).toBe('ok');
  });

  it('解綁之後回到 not-attached，而且解綁是冪等的', () => {
    const registry = createRegistry();
    const undo = registry.sessions.bind(new SessionRegistry('t'));
    undo();
    undo();
    expect(registry.sessions.forCall(atRoot)).toEqual({ kind: 'not-attached' });
  });
});

/**
 * 前景子代理的目錄：圍堵在派出那顆呼叫上登記 `runId`，子日誌出生的那一刻在派它的那一份寫一顆 `subagent/catalog`。
 * 產品路徑上的那一條在 harness 的 `subagent-session-link.test.ts`；這裡釘登記表自己的規矩。
 */
describe('sessions.expectSpawn', () => {
  const inChild = { configurable: { checkpoint_ns: 'tools:spawn|tools:inner' } };
  const catalogs = (log: SessionLog) =>
    log.events.filter((event) => event.type === 'subagent/catalog').map((event) => event.data);

  it('登記過的 runId：子日誌出生時在派它的那一份寫一顆，之後再開不重寫', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1' });
    const found = registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toEqual([
      { childId: found.kind === 'ok' ? found.log.sessionId : '?', callId: 'c1', mode: 'one-shot' },
    ]);
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toHaveLength(1);
  });

  it('子日誌出生前就退掉登記（那顆呼叫沒派出子代理）：一顆都不寫', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    const release = registry.sessions.expectSpawn('tools:spawn', {
      parent: sessions.root,
      callId: 'c1',
    });
    release();
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toEqual([]);
  });

  it('沒登記的 runId 開出來的子日誌不寫', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    registry.sessions.expectSpawn('tools:other', { parent: sessions.root, callId: 'c1' });
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toEqual([]);
  });

  it('同一個 runId 再登記一次（核准中斷後 resume）：舊的那一格退掉不會帶走新的', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    const releaseOld = registry.sessions.expectSpawn('tools:spawn', {
      parent: sessions.root,
      callId: 'c1',
    });
    registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1' });
    releaseOld();
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toHaveLength(1);
  });

  it('派它的那一份不在開出子日誌的這張註冊表上（另一條 thread 的同名 runId）：不寫過去', () => {
    const registry = createRegistry();
    const mine = new SessionRegistry('t1');
    const other = new SessionRegistry('t2');
    registry.sessions.bind(mine);
    registry.sessions.bind(other);
    registry.sessions.expectSpawn('tools:spawn', { parent: mine.root, callId: 'c1' });
    other.open({ kind: 'subagent', runId: 'tools:spawn' });
    expect(catalogs(mine.root)).toEqual([]);
    expect(catalogs(other.root)).toEqual([]);
  });

  /**
   * #1702：目錄寫不進去就讓這次派出失敗，照 dsh（`catalog.ts:144` 直接拋）。寫在 `open` 回來之後，所以排在後面的訂閱者
   * （持久化）照樣接上；從查找拋出去，是子代理第一次查找那一步失敗。登記留著，下一次查找再試；子代理那句話排在目錄之後，目錄沒寫成就不寫。
   */
  it('目錄寫不進去：原錯從查找拋出去，訂閱者照樣接上，子日誌一顆都沒寫，下一次查找再試', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    const input = toLoggedMessage(new HumanMessage('去查一下'));
    registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1', input });
    const seen: SessionLog[] = [];
    sessions.observe(({ address, log }) => {
      if (address.kind === 'subagent') seen.push(log);
    });
    const boom = new Error('寫不進去');
    let rejecting = true;
    const real = sessions.root.append.bind(sessions.root);
    vi.spyOn(sessions.root, 'append').mockImplementation(((
      type: never,
      data: never,
      options: never,
    ) => {
      if (rejecting && type === 'subagent/catalog') throw boom;
      return real(type, data, options);
    }) as typeof sessions.root.append);

    expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
    expect(seen).toHaveLength(1);
    const child = seen[0]!;
    expect(catalogs(sessions.root)).toEqual([]);
    expect(child.events).toEqual([]);
    // 登記留著：下一次查找再拋，不會靜靜跳過。
    expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
    rejecting = false;
    const found = registry.sessions.forCall(inChild);
    expect(found.kind === 'ok' && found.log).toBe(child);
    expect(catalogs(sessions.root)).toEqual([
      { childId: child.sessionId, callId: 'c1', mode: 'one-shot' },
    ]);
    expect(child.events.map((event) => event.type)).toEqual(['user/message']);
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toHaveLength(1);
  });

  it('解綁之後開出來的子日誌不寫', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    const unbind = registry.sessions.bind(sessions);
    registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1' });
    unbind();
    sessions.open({ kind: 'subagent', runId: 'tools:spawn' });
    expect(catalogs(sessions.root)).toEqual([]);
  });

  it('排在後面的訂閱者第一次拋：重建的那一份照樣拿到目錄與那句話，各一顆（#1895）', () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    const input = toLoggedMessage(new HumanMessage('去查一下'));
    registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1', input });
    const boom = new Error('接不上');
    let rejecting = true;
    sessions.observe(({ address }) => {
      if (address.kind === 'subagent' && rejecting) throw boom;
    });
    expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
    expect(catalogs(sessions.root)).toEqual([]);
    rejecting = false;
    const found = registry.sessions.forCall(inChild);
    if (found.kind !== 'ok') throw new Error(`查不到：${found.kind}`);
    registry.sessions.forCall(inChild);
    expect(catalogs(sessions.root)).toEqual([
      { childId: found.log.sessionId, callId: 'c1', mode: 'one-shot' },
    ]);
    expect(found.log.events.map((event) => event.type)).toEqual(['user/message']);
  });

  /**
   * 子代理收到的那句話：寫在 `open` 回來之後，每一位訂閱者都已接好。排在 `bind` 後面的訂閱者代表持久化
   * （serve 與 CLI 都把它接在最後）：它被通知的時候還沒有那句話。
   *
   * 這裡沒有掛會寫事件的參與者，所以那句話是子日誌唯一的一顆。它跟委派政策事件的先後（政策在前，同 dsh）要真的參與者才量得到，
   * 釘在 `harness/apps/harness/src/subagent-sandbox.test.ts`：這個套件不能依賴插件套件。
   */
  describe('子代理收到的那句話', () => {
    const input = toLoggedMessage(new HumanMessage('去查一下'));

    /** 綁好、登記好，再接一位排在後面的訂閱者，回傳它看到的每一份子日誌。 */
    function wired() {
      const registry = createRegistry();
      const sessions = new SessionRegistry('t');
      registry.sessions.bind(sessions);
      registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1', input });
      const seen: { log: SessionLog; eventsWhenNotified: number }[] = [];
      sessions.observe(({ address, log }) => {
        if (address.kind === 'subagent') seen.push({ log, eventsWhenNotified: log.events.length });
      });
      return { registry, sessions, seen };
    }

    it('寫在每一位訂閱者之後，之後再查不重寫', () => {
      const { registry, seen } = wired();
      const found = registry.sessions.forCall(inChild);
      if (found.kind !== 'ok') throw new Error(`查不到：${found.kind}`);
      expect(seen).toEqual([{ log: found.log, eventsWhenNotified: 0 }]);
      expect(found.log.events.map((event) => [event.type, event.data])).toEqual([
        ['user/message', { message: input, source: { kind: 'user' } }],
      ]);
      registry.sessions.forCall(inChild);
      expect(found.log.events).toHaveLength(1);
    });

    /**
     * 這一句今天沒有真的拒收路徑（圍堵從字串造的訊息，過得了日誌那一關），所以用 spy 造。要釘的是兩件事：拋出去（這一步失敗），
     * 以及排在後面的訂閱者照樣被通知。
     */
    it('寫不進去：原錯從查找拋出去，排在後面的訂閱者照樣接上，下一次查找再試', () => {
      const { registry, sessions, seen } = wired();
      const boom = new Error('寫不進去');
      // 排在最後的訂閱者把子日誌的 `user/message` 弄成寫不進去：它跑完才輪到寫那一句。
      let rejecting = true;
      sessions.observe(({ address, log }) => {
        if (address.kind !== 'subagent') return;
        const real = log.append.bind(log);
        vi.spyOn(log, 'append').mockImplementation(((type: never, data: never, options: never) => {
          if (rejecting && type === 'user/message') throw boom;
          return real(type, data, options);
        }) as typeof log.append);
      });
      expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
      expect(seen).toHaveLength(1);
      const child = seen[0]!.log;
      expect(child.events).toEqual([]);
      // 登記留著：吞掉查找錯誤的呼叫端先碰到的話，下一個照樣再拋。
      expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
      rejecting = false;
      const found = registry.sessions.forCall(inChild);
      expect(found.kind === 'ok' && found.log).toBe(child);
      expect(child.events.map((event) => event.type)).toEqual(['user/message']);
    });

    it('沒帶輸入就不寫', () => {
      const registry = createRegistry();
      const sessions = new SessionRegistry('t');
      registry.sessions.bind(sessions);
      registry.sessions.expectSpawn('tools:spawn', { parent: sessions.root, callId: 'c1' });
      const found = registry.sessions.forCall(inChild);
      expect(found.kind === 'ok' && found.log.events).toEqual([]);
    });
  });
});

/** 註冊點上的耐久檢查點入口：plugin 手上那一面，後面是綁上來的註冊表。 */
describe('sessions.flush', () => {
  it('沒綁註冊表：立刻 resolve', async () => {
    await expect(createRegistry().sessions.flush(new SessionLog('x'))).resolves.toBeUndefined();
  });

  it('綁了：交給那一張註冊表的排空者', async () => {
    const registry = createRegistry();
    const sessions = new SessionRegistry('t');
    registry.sessions.bind(sessions);
    const asked: string[] = [];
    sessions.onFlush((log) => {
      asked.push(log.sessionId);
      return Promise.resolve();
    });
    await registry.sessions.flush(sessions.root);
    expect(asked).toEqual(['t']);
  });

  it('綁了兩張（forCall 挑不出來的那種）：每一張都問到，不漏排', async () => {
    const registry = createRegistry();
    const first = new SessionRegistry('t1');
    const second = new SessionRegistry('t2');
    registry.sessions.bind(first);
    registry.sessions.bind(second);
    const asked: string[] = [];
    for (const sessions of [first, second]) {
      sessions.onFlush((log) => {
        asked.push(`${sessions.root.sessionId}:${log.sessionId}`);
        return Promise.resolve();
      });
    }
    await registry.sessions.flush(first.root);
    expect(asked).toEqual(['t1:t1', 't2:t1']);
  });
});
