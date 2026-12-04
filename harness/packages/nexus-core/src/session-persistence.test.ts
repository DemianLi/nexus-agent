/**
 * 持久化協調器：批次窗口、補送、**圍堵翻面**、暫停與重試、註冊表接線。
 *
 * 對應 [#172](https://github.com/DemianLi/nexus-agent/issues/172) 的驗收句。最要緊的是
 * 「圍堵翻面」那一組——它擋的是把
 * {@link ./session-telemetry-coordinator.ts | 遙測協調器} 照抄一份、於是耐久失敗變成
 * 一行沒有人聽得見的 warn（[#170](https://github.com/DemianLi/nexus-agent/issues/170) 的形狀）。
 */

import { describe, expect, it, vi } from 'vitest';

import { buildForkSeed, SessionLog, SessionLogOffset } from './session-log.js';
import { SessionRegistry } from './session-registry.js';
import {
  attachSessionPersistence,
  MAX_PERSISTENCE_WINDOW_MS,
  SessionPersistenceCoordinator,
} from './session-persistence.js';
import { SESSION_LOG_FORMAT_VERSION } from './session-store.js';
import type { SessionEvent } from './session-log.js';
import type {
  SessionHeaderBuildMetadata,
  SessionStore,
  StoredSession,
  StoredSessionHeader,
} from './session-store.js';

/** 協調器只寫不讀：唯讀的兩個方法一被叫就是錯。 */
const NO_READS: Pick<SessionStore, 'list' | 'open'> = {
  list: () => Promise.reject(new Error('協調器不該列會話')),
  open: () => Promise.reject(new Error('協調器不該唯讀打開')),
};

/** 記下每一次呼叫的假把手，`fail` 打開之後每一次 `append` 都拒絕。 */
function fakeStored(): StoredSession & {
  readonly written: SessionEvent[];
  readonly batches: number[];
  flushes: number;
  closes: number;
  fail: Error | undefined;
} {
  const written: SessionEvent[] = [];
  const batches: number[] = [];
  return {
    written,
    batches,
    flushes: 0,
    closes: 0,
    fail: undefined as Error | undefined,
    append(events: readonly SessionEvent[]): Promise<void> {
      if (this.fail !== undefined) return Promise.reject(this.fail);
      batches.push(events.length);
      written.push(...events);
      return Promise.resolve();
    },
    // **`fail` 只影響 `append`，不影響這裡**，而且是刻意的：這樣「flush 響亮地拒絕」
    // 那幾條就只有一條路徑到得了——排空失敗。後端自己的 flush 也拒的話，那些斷言會
    // 因為錯的理由變綠（實測：把排空的失敗吞掉，它們照樣過）。
    flush(): Promise<void> {
      this.flushes += 1;
      return Promise.resolve();
    },
    close(): Promise<void> {
      this.closes += 1;
      return Promise.resolve();
    },
  };
}

/** 記一筆 `turn/start`。內容不重要，這裡驗的是搬運不是投影。 */
function turn(log: SessionLog): SessionEvent {
  return log.append('turn/start', { kind: 'message', text: 'p' });
}

describe('批次窗口', () => {
  it('flush 之前不必等窗口——排空到停穩再要後端寫下去', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored });
    turn(log);
    turn(log);
    expect(stored.written).toHaveLength(0);
    await coordinator.flush();
    expect(stored.written.map((event) => event.seq)).toEqual([0, 1]);
    expect(stored.flushes).toBe(1);
    // 兩顆一批：窗口是批次化的，不是逐筆寫。
    expect(stored.batches).toEqual([2]);
  });

  it('建構之前就有的事件會被補送——`subscribe` 不補發歷史', async () => {
    const log = new SessionLog('s');
    turn(log);
    turn(log);
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored });
    turn(log);
    await coordinator.flush();
    expect(stored.written.map((event) => event.seq)).toEqual([0, 1, 2]);
  });

  it('窗口到期會自己寫，不必有人叫 flush', async () => {
    vi.useFakeTimers();
    try {
      const log = new SessionLog('s');
      const stored = fakeStored();
      new SessionPersistenceCoordinator({ log, stored, windowMs: 5 });
      turn(log);
      await vi.advanceTimersByTimeAsync(10);
      expect(stored.written).toHaveLength(1);
      // **後續事件加入但不重置截止時間**——所以第二顆在同一個窗口之後也寫得出去。
      expect(stored.flushes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('圍堵翻面', () => {
  it('背景寫入被拒：事件保留、自動路徑暫停、一行 warn，而且 append 沒有拋到日誌那側', async () => {
    vi.useFakeTimers();
    try {
      const stored = fakeStored();
      const warn = vi.fn();
      const onListenerError = vi.fn();
      const logWithSpy = new SessionLog('s', { onListenerError });
      const coordinator = new SessionPersistenceCoordinator({
        log: logWithSpy,
        stored,
        warn,
        windowMs: 5,
      });
      stored.fail = new Error('磁碟滿了');
      turn(logWithSpy);
      await vi.advanceTimersByTimeAsync(10);

      expect(stored.written).toHaveLength(0);
      // 保留：那一筆還在佇列裡，順序不動。
      expect(coordinator.pending).toBe(1);
      expect(coordinator.paused).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('磁碟滿了');
      // **這一格是重點**：耐久失敗不能長得像「一個壞掉的觀察者」。`SessionLog` 那條
      // `Promise.resolve(returned).catch(...)` 的路徑一次都不該被走到。
      expect(onListenerError).not.toHaveBeenCalled();

      // 暫停之後不再開新窗口：又記一筆也不會再試。
      turn(logWithSpy);
      await vi.advanceTimersByTimeAsync(100);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(coordinator.pending).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('顯式 flush 響亮地拒絕——這是耐久失敗唯一的出口', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored, warn: () => {} });
    stored.fail = new Error('磁碟滿了');
    turn(log);
    await expect(coordinator.flush()).rejects.toThrow('磁碟滿了');
  });

  it('下一次 flush 會重試，而且補得回暫停期間積下來的每一筆', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored, warn: () => {} });
    stored.fail = new Error('磁碟滿了');
    turn(log);
    await expect(coordinator.flush()).rejects.toThrow('磁碟滿了');
    turn(log);
    stored.fail = undefined;
    await coordinator.flush();
    expect(stored.written.map((event) => event.seq)).toEqual([0, 1]);
    expect(coordinator.paused).toBe(false);
    expect(coordinator.pending).toBe(0);
  });

  it('dispose 也響亮——收尾時吞掉寫入失敗就是靜默的資料遺失', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored, warn: () => {} });
    stored.fail = new Error('磁碟滿了');
    turn(log);
    await expect(coordinator.dispose()).rejects.toThrow('磁碟滿了');
    // 拒絕歸拒絕，把手還是要放掉。
    expect(stored.closes).toBe(1);
  });

  it('乾淨收尾：最後一次 flush 寫掉剩下的，然後關把手', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored });
    turn(log);
    await coordinator.dispose();
    expect(stored.written).toHaveLength(1);
    expect(stored.closes).toBe(1);
    // 冪等。
    await coordinator.dispose();
    expect(stored.closes).toBe(1);
  });
});

describe('分叉的 root（#1580）', () => {
  function seededRoot(): SessionEvent[] {
    const source = new SessionLog('src');
    source.append('turn/start', { kind: 'message', text: '一' });
    source.append('turn/end', {});
    return buildForkSeed(source.events, 1);
  }

  function storeInto(headers: StoredSessionHeader[], handle = fakeStored()): SessionStore {
    return {
      ...NO_READS,
      create: (header) => {
        headers.push(header);
        return handle;
      },
      resume: () => Promise.reject(new Error('這一條不續接')),
    };
  }

  it('給了 rootLineage：root 的 header 帶來源與 isSeeded，seed 從 0 整份寫出去', async () => {
    const headers: StoredSessionHeader[] = [];
    const handle = fakeStored();
    const sessions = new SessionRegistry('child', { rootSeed: seededRoot() });
    const persistence = attachSessionPersistence(sessions, storeInto(headers, handle), {
      rootLineage: { parentSession: 'src', isSeeded: true },
    });
    await persistence.flush();
    expect(headers).toEqual([
      expect.objectContaining({ id: 'child', parentSession: 'src', isSeeded: true }),
    ]);
    expect(headers[0]?.origin).toBeUndefined();
    expect(handle.written.map((event) => event.seq)).toEqual(
      sessions.root.events.map((event) => event.seq),
    );
    expect(handle.written[0]?.seq).toBe(0);
    await persistence.dispose();
  });

  it('切點與 rootLineage 對不上就在寫之前拒：帶標記沒給、給了沒帶標記', () => {
    expect(() =>
      attachSessionPersistence(
        new SessionRegistry('child', { rootSeed: seededRoot() }),
        storeInto([]),
      ),
    ).toThrow(/rootLineage/u);
    expect(() =>
      attachSessionPersistence(new SessionRegistry('plain'), storeInto([]), {
        rootLineage: { parentSession: 'src', isSeeded: true },
      }),
    ).toThrow(/inherited/u);
  });
});

// 這兩條量的是「磁碟上沒寫」，不量訂閱與排空者有沒有退掉：退掉之後協調器已經 disposed、`byLog` 也清了，
// 留著的 listener 對磁碟沒有可觀察的差別（#1580 刀 2a 審查的不擋項）。
describe('丟掉（#1580：還沒發佈的分叉子 thread 組裝失敗）', () => {
  it('只關把手、不排空：窗口到期不寫，之後進來的事件也沒寫出去，再 dispose 是 no-op', async () => {
    vi.useFakeTimers();
    try {
      const log = new SessionLog('s');
      const stored = fakeStored();
      const coordinator = new SessionPersistenceCoordinator({ log, stored, windowMs: 5 });
      turn(log);
      await coordinator.abandon();
      turn(log);
      await vi.advanceTimersByTimeAsync(50);
      expect(stored.written).toEqual([]);
      expect(stored.flushes).toBe(0);
      expect(stored.closes).toBe(1);
      await coordinator.dispose();
      expect(stored.written).toEqual([]);
      expect(stored.closes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('接在註冊表上：每一份都丟；呼叫之後窗口到期、全域排空都不寫，這一點當下就成立，不等關把手', async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionRegistry('root-abandon');
      const stored = fakeStored();
      let release!: () => void;
      const closing = new Promise<void>((resolve) => {
        release = resolve;
      });
      // 關把手卡住：丟棄的同步那一半（退訂、取消窗口）不能排在它後面。
      stored.close = () => {
        stored.closes += 1;
        return closing;
      };
      const store: SessionStore = {
        ...NO_READS,
        create: () => stored,
        resume: () => Promise.reject(new Error('這一條不續接')),
      };
      const persistence = attachSessionPersistence(sessions, store, { windowMs: 5 });
      turn(sessions.root);
      const abandoning = persistence.abandon();
      turn(sessions.root);
      await vi.advanceTimersByTimeAsync(50);
      await sessions.flush(sessions.root);
      expect(stored.written).toEqual([]);
      release();
      await abandoning;
      expect(stored.closes).toBe(1);
      await persistence.dispose();
      expect(stored.written).toEqual([]);
      expect(stored.closes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('接在註冊表上', () => {
  it('root 與 subagent 各一份，subagent 的 header 帶血緣', async () => {
    const sessions = new SessionRegistry('root-1');
    const headers: StoredSessionHeader[] = [];
    const handles: ReturnType<typeof fakeStored>[] = [];
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        headers.push(header);
        const stored = fakeStored();
        handles.push(stored);
        return stored;
      },
      resume() {
        return Promise.reject(new Error('這一條不續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store, { cwd: '/w' });
    // **後來才出生的那一份也自動有**——subagent 的日誌是懶建的。
    const child = sessions.open({ kind: 'subagent', runId: 'r9' });
    child.append('model/start', {});
    sessions.root.append('turn/start', { kind: 'message', text: 'p' });
    await persistence.flush();

    expect(headers.map((header) => header.id)).toEqual(['root-1', 'root-1/r9']);
    expect(headers[0]?.parentSession).toBeUndefined();
    expect(headers[1]?.parentSession).toBe('root-1');
    // 新建的子代理一律寫 `origin`（#1579）；root 不寫，也都不寫 `isSeeded`（沒給 `rootLineage`，見「分叉的 root」那一組）。
    expect(headers.map((header) => header.origin)).toEqual([undefined, 'subagent']);
    expect(headers.some((header) => 'isSeeded' in header)).toBe(false);
    expect(headers.every((header) => header.version === SESSION_LOG_FORMAT_VERSION)).toBe(true);
    expect(headers.every((header) => header.cwd === '/w')).toBe(true);
    expect(handles[0]?.written).toHaveLength(1);
    expect(handles[1]?.written).toHaveLength(1);

    await persistence.dispose();
    expect(handles.every((handle) => handle.closes === 1)).toBe(true);
  });

  /**
   * **格式 45 守衛（#1301）：`compaction/summary` 的 `beforeCall` 從這一版開始。** 舊版讀到有這個欄位的日誌，會拿
   * `messagesBefore + 1` 去對一筆其實是 `messagesBefore` 的事件，整串推不出來——所以寫出 `beforeCall` 的版本必須
   * 讓舊版的 `SessionFormatUnsupportedError` 擋下。有人把版本號改回去，這條當場紅。
   */
  it('寫得出 compaction/summary 的 beforeCall 的版本，至少是 45', () => {
    expect(SESSION_LOG_FORMAT_VERSION).toBeGreaterThanOrEqual(45);
  });

  /**
   * 工作區根（[#504](https://github.com/DemianLi/nexus-agent/issues/504)）。**缺席與空字串
   * 不是同一件事**：續接的守衛對「沒記」放行、對記下來的值逐字比，所以沒給的時候那一格
   * 必須整個不在，不能是 `undefined` 以外的任何東西。
   */
  it('給了根：每一份 header 都帶；沒給：一份都沒有那一格', async () => {
    function headersFor(options: { readonly workspaceRoot?: string }) {
      const sessions = new SessionRegistry('root-w');
      const headers: StoredSessionHeader[] = [];
      const store: SessionStore = {
        ...NO_READS,
        create(header) {
          headers.push(header);
          return fakeStored();
        },
        resume() {
          return Promise.reject(new Error('這一條不續接'));
        },
      };
      const persistence = attachSessionPersistence(sessions, store, { cwd: '/w', ...options });
      sessions.open({ kind: 'subagent', runId: 'r1' });
      return { headers, persistence };
    }

    const given = headersFor({ workspaceRoot: '/ws' });
    expect(given.headers.map((header) => header.workspaceRoot)).toEqual(['/ws', '/ws']);
    await given.persistence.dispose();

    const omitted = headersFor({});
    expect(omitted.headers).toHaveLength(2);
    // `toBeUndefined` 也會被 `{ workspaceRoot: undefined }` 滿足，所以問的是鍵在不在。
    expect(omitted.headers.every((header) => !('workspaceRoot' in header))).toBe(true);
    await omitted.persistence.dispose();
  });

  /**
   * 建置版本、插件清單、設定雜湊與模型型錄 id（[#1025](https://github.com/DemianLi/nexus-agent/issues/1025)）。
   * 前三格是這個行程的性質，每一份新建的 header 都帶；模型只進 root——subagent 可能被選模型政策換掉。
   */
  it('建置那三格每一份都帶，模型型錄 id 只進 root；沒給就一格都沒有', async () => {
    const metadata = {
      build: { commit: 'a'.repeat(40), dirty: false },
      plugins: [
        { name: '@nexus/core/approval-gate', id: 'approval-gate', disabled: false },
        { name: '#settings/x', disabled: true },
      ],
      configHash: 'hmac-sha256:0123456789abcdef',
    } as const;
    function headersFor(options: Parameters<typeof attachSessionPersistence>[2]) {
      const sessions = new SessionRegistry('root-b');
      const headers: StoredSessionHeader[] = [];
      const store: SessionStore = {
        ...NO_READS,
        create(header) {
          headers.push(header);
          return fakeStored();
        },
        resume() {
          return Promise.reject(new Error('這一條不續接'));
        },
      };
      const persistence = attachSessionPersistence(sessions, store, options);
      sessions.open({ kind: 'subagent', runId: 'r1' });
      return { headers, persistence };
    }

    const given = headersFor({
      buildMetadata: metadata,
      rootModelEntryId: 'harness/vendor/model-a',
    });
    expect(given.headers.map((header) => header.id)).toEqual(['root-b', 'root-b/r1']);
    for (const header of given.headers) {
      expect(header.build).toEqual(metadata.build);
      expect(header.plugins).toEqual(metadata.plugins);
      expect(header.configHash).toBe(metadata.configHash);
    }
    expect(given.headers[0]?.modelEntryId).toBe('harness/vendor/model-a');
    expect('modelEntryId' in given.headers[1]!).toBe(false);
    await given.persistence.dispose();

    const omitted = headersFor({});
    expect(omitted.headers).toHaveLength(2);
    for (const key of ['build', 'plugins', 'configHash', 'modelEntryId']) {
      expect(omitted.headers.every((header) => !(key in header))).toBe(true);
    }
    await omitted.persistence.dispose();

    // 雜湊算不出來（金鑰檔讀不到）時只少那一格，其餘照帶。
    const { configHash: _dropped, ...withoutHash } = metadata;
    const unhashed = headersFor({ buildMetadata: withoutHash });
    expect(unhashed.headers.every((header) => header.build !== undefined)).toBe(true);
    expect(unhashed.headers.every((header) => !('configHash' in header))).toBe(true);
    await unhashed.persistence.dispose();
  });
});

describe('批次窗口一路轉發', () => {
  /**
   * **這是 {@link attachSessionPersistence} 自己的契約，不是呼叫端的。**
   * `harness/apps/harness` 那兩個消費點有自己的驗收（`settings/startup.test.ts`），但工廠「收了就要
   * 轉發給每一份協調器」這件事該在這裡紅——突變驗過：拿掉轉發那一行，這一條就是紅的。
   *
   * **兩臂，不是只驗慢的那一臂**：只看「設大了就不寫」的話，一個根本沒在寫的工廠也會綠。
   */
  function drive(options: { readonly windowMs?: number }): {
    stored: ReturnType<typeof fakeStored>;
    persistence: ReturnType<typeof attachSessionPersistence>;
  } {
    const sessions = new SessionRegistry('root-window');
    const stored = fakeStored();
    const store: SessionStore = {
      ...NO_READS,
      create() {
        return stored;
      },
      resume() {
        return Promise.reject(new Error('這一條不續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store, options);
    sessions.root.append('turn/start', { kind: 'message', text: '一' });
    return { stored, persistence };
  }

  it('給了大窗口就還沒寫；沒給就用預設的十毫秒，早就寫完了', async () => {
    const fast = drive({});
    await new Promise((resolve) => setTimeout(resolve, 80));
    // 前提：預設窗口底下這段等待綽綽有餘。沒有這一行，下面那句可能只是「這個工廠不寫東西」。
    expect(fast.stored.written.length).toBeGreaterThan(0);
    await fast.persistence.dispose();

    const slow = drive({ windowMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(slow.stored.written).toEqual([]);
    // 而且它不是**永遠**不寫：dispose 排空之後那一筆就在了。
    await slow.persistence.dispose();
    expect(slow.stored.written.length).toBeGreaterThan(0);
  });
});

describe('續接：只寫還沒存的後綴', () => {
  /**
   * [#251](https://github.com/DemianLi/nexus-agent/issues/251) 的門 A。seed 那幾筆是從把手讀回來
   * 的，再送一次會跟已存的撞號——所以協調器要從已存筆數之後開始送，而第一筆就是那顆
   * `session/end-seed`。
   */
  it('seed 那幾筆不再送，第一筆是 `session/end-seed`，後面照常接', async () => {
    const earlier = new SessionLog('root-r');
    earlier.append('turn/start', { kind: 'message', text: '一' });
    earlier.append('turn/end', {});
    const sessions = new SessionRegistry('root-r', { rootSeed: earlier.events });
    const resumed = fakeStored();
    const created: string[] = [];
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        created.push(header.id);
        return fakeStored();
      },
      resume() {
        return Promise.reject(new Error('協調器不該自己去續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store, {
      resumedRoot: { stored: resumed, storedCount: SessionLogOffset(earlier.length) },
    });
    sessions.root.append('turn/start', { kind: 'message', text: '二' });
    await persistence.flush();

    expect(resumed.written.map((event) => [event.seq, event.type])).toEqual([
      [2, 'session/end-seed'],
      [3, 'turn/start'],
    ]);
    // root 走的是續寫的把手，**沒有**替它 `create` 一份新的。
    expect(created).toEqual([]);
    // subagent 是這個行程新出生的，照常 `create`。
    sessions.open({ kind: 'subagent', runId: 'r1' }).append('model/start', {});
    await persistence.dispose();
    expect(created).toEqual(['root-r/r1']);
  });

  /**
   * **續接不回填工作區根**（[#504](https://github.com/DemianLi/nexus-agent/issues/504)）。
   * 機制不是一道判斷，是 root 那條路整個不用這裡建的 header——所以一份 13 以前寫的日誌
   * 接回來之後，`version` 會被後端升到這一版（那是 `jsonl-session-store.ts` 覆寫的），
   * 但**不會**長出這一格。subagent 那些是這個行程新生的，照常帶這一次的根。
   *
   * 這一條釘的是**不要「順手修好」成回填**：補進去等於替續接線以下那些更早的事件宣稱
   * 一個沒人驗證過的錨。
   */
  it('續接不回填：root 沒有新 header，只有 subagent 那一份帶這一次的根', async () => {
    const earlier = new SessionLog('root-r');
    earlier.append('turn/start', { kind: 'message', text: '一' });
    const sessions = new SessionRegistry('root-r', { rootSeed: earlier.events });
    const headers: StoredSessionHeader[] = [];
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        headers.push(header);
        return fakeStored();
      },
      resume() {
        return Promise.reject(new Error('協調器不該自己去續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store, {
      resumedRoot: { stored: fakeStored(), storedCount: SessionLogOffset(earlier.length) },
      workspaceRoot: '/今天的根',
      // #1025：這一次的建置與模型同樣碰不到 root 那一份。
      buildMetadata: { build: { commit: 'b'.repeat(40), dirty: true }, plugins: [] },
      rootModelEntryId: 'harness/vendor/today',
    });
    // root 一份 header 都沒建——這一次的根碰不到那一份已存的日誌。
    expect(headers).toEqual([]);
    sessions.open({ kind: 'subagent', runId: 'r1' });
    expect(headers.map((header) => [header.id, header.workspaceRoot])).toEqual([
      ['root-r/r1', '/今天的根'],
    ]);
    // 續接之後新生的 subagent 帶的是這一次的建置，沒有模型型錄 id。
    expect(headers[0]?.build).toEqual({ commit: 'b'.repeat(40), dirty: true });
    expect('modelEntryId' in headers[0]!).toBe(false);
    await persistence.dispose();
  });

  /**
   * **續接的 root 記下這一次實際載入的清單**（[#1138](https://github.com/DemianLi/nexus-agent/issues/1138)）。
   * header 沿用最初那一份，所以換了插件版本續接的 thread 要靠這一顆才讀得出現在跑哪一版。
   */
  describe('session/resumed', () => {
    const metadata = {
      build: { commit: 'c'.repeat(40), dirty: false },
      plugins: [{ name: 'file:///v2/plugin.mjs', id: 'versioned-probe', disabled: false }],
      configHash: 'hmac-sha256:0123456789abcdef',
    } as const;

    function resume(
      seed: readonly SessionEvent[],
      buildMetadata: SessionHeaderBuildMetadata | undefined,
    ): {
      sessions: SessionRegistry;
      stored: ReturnType<typeof fakeStored>;
      flush(): Promise<void>;
    } {
      const sessions = new SessionRegistry('root-r', { rootSeed: seed });
      const stored = fakeStored();
      const persistence = attachSessionPersistence(
        sessions,
        {
          ...NO_READS,
          create: () => fakeStored(),
          resume: () => Promise.reject(new Error('不續接')),
        },
        {
          resumedRoot: { stored, storedCount: SessionLogOffset(seed.length) },
          ...(buildMetadata !== undefined && { buildMetadata }),
        },
      );
      return { sessions, stored, flush: () => persistence.flush() };
    }

    function earlierTurn(): readonly SessionEvent[] {
      const log = new SessionLog('root-r');
      log.append('turn/start', { kind: 'message', text: '一' });
      log.append('turn/end', {});
      return log.events;
    }

    it('接在 end-seed 之後落盤，帶 ignorable，內容是這一次的清單', async () => {
      const run = resume(earlierTurn(), metadata);
      await run.flush();

      expect(run.stored.written.map((event) => event.type)).toEqual([
        'session/end-seed',
        'session/resumed',
      ]);
      const event = run.stored.written[1]!;
      expect(event.data).toEqual(metadata);
      expect(event.ignorable).toBe(true);
    });

    it('入口沒給建置資料就不寫（不是每一種入口都算得出來）', async () => {
      const run = resume(earlierTurn(), undefined);
      await run.flush();
      expect(run.stored.written.map((event) => event.type)).toEqual(['session/end-seed']);
    });

    it('空轉的續接不讓日誌長：同樣內容不疊，也不多疊一顆 end-seed', async () => {
      const first = resume(earlierTurn(), metadata);
      await first.flush();
      const afterFirst = first.sessions.root.events;
      expect(afterFirst.map((event) => event.type)).toEqual([
        'turn/start',
        'turn/end',
        'session/end-seed',
        'session/resumed',
      ]);

      const second = resume(afterFirst, metadata);
      await second.flush();
      expect(second.stored.written).toEqual([]);
      expect(second.sessions.root.length).toBe(afterFirst.length);
    });

    it('內容變了才再記一顆：換了版本就多一顆，end-seed 仍只有一顆', async () => {
      const first = resume(earlierTurn(), metadata);
      await first.flush();
      const v3: SessionHeaderBuildMetadata = {
        ...metadata,
        plugins: [{ name: 'file:///v3/plugin.mjs', id: 'versioned-probe', disabled: false }],
      };

      const second = resume(first.sessions.root.events, v3);
      await second.flush();
      expect(second.stored.written.map((event) => event.type)).toEqual(['session/resumed']);
      expect(second.stored.written[0]?.data).toEqual(v3);
      expect(second.sessions.root.events.filter((e) => e.type === 'session/end-seed')).toHaveLength(
        1,
      );
    });

    it('新建的會話不寫：header 就是它', async () => {
      const sessions = new SessionRegistry('root-n');
      const created = fakeStored();
      const persistence = attachSessionPersistence(
        sessions,
        { ...NO_READS, create: () => created, resume: () => Promise.reject(new Error('不續接')) },
        { buildMetadata: metadata },
      );
      sessions.root.append('turn/start', { kind: 'message', text: '一' });
      await persistence.flush();
      expect(created.written.map((event) => event.type)).toEqual(['turn/start']);
    });
  });

  /** 反例：已存筆數不給的話，seed 那兩筆會被重送——撞號就是這個樣子。 */
  it('反例：不給已存筆數就從 seq 0 重送一次', async () => {
    const earlier = new SessionLog('root-r');
    earlier.append('turn/start', { kind: 'message', text: '一' });
    earlier.append('turn/end', {});
    const log = new SessionLog('root-r', { seed: earlier.events });
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored });
    await coordinator.flush();
    expect(stored.written.map((event) => event.seq)).toEqual([0, 1, 2]);
    await coordinator.dispose();
  });

  it('已存筆數比日誌還長就拒絕——那不是續接，是接錯了檔', () => {
    const log = new SessionLog('root-r');
    expect(
      () =>
        new SessionPersistenceCoordinator({
          log,
          stored: fakeStored(),
          storedCount: SessionLogOffset(1),
        }),
    ).toThrow(/已存筆數 1 對不上日誌長度 0/);
  });

  it('已存筆數只收 SessionLogOffset：裸的 number 與事件位置都過不了型別', () => {
    const log = new SessionLog('root-b');
    const first = log.append('turn/start', { kind: 'message', text: 'hi' });
    new SessionPersistenceCoordinator({
      log,
      stored: fakeStored(),
      // @ts-expect-error 長度要先收成 SessionLogOffset
      storedCount: log.events.length,
    });
    // @ts-expect-error 事件位置不是筆數
    new SessionPersistenceCoordinator({ log, stored: fakeStored(), storedCount: first.seq });
  });
});

describe('註冊表上的排空者（#599）', () => {
  function assemble() {
    const sessions = new SessionRegistry('root-1');
    const handles = new Map<string, ReturnType<typeof fakeStored>>();
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        const stored = fakeStored();
        handles.set(header.id, stored);
        return stored;
      },
      resume: () => Promise.reject(new Error('這一條不續接')),
    };
    // 窗口開到上限：這裡看得到的寫入只可能來自排空者。
    const persistence = attachSessionPersistence(sessions, store, {
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
    });
    return { sessions, handles, persistence };
  }

  it('`sessions.flush(log)` 只排空那一份，別份照舊等窗口', async () => {
    const { sessions, handles } = assemble();
    const child = sessions.open({ kind: 'subagent', runId: 'r9' });
    child.append('model/start', {});
    sessions.root.append('turn/start', { kind: 'message', text: 'p' });

    expect(await sessions.flush(child)).toBe(true);
    expect(handles.get('root-1/r9')!.written).toHaveLength(1);
    expect(handles.get('root-1/r9')!.flushes).toBe(1);
    expect(handles.get('root-1')!.written).toHaveLength(0);
    expect(handles.get('root-1')!.flushes).toBe(0);
  });

  it('寫入被拒時，排空者響亮地拒絕——同顯式 flush', async () => {
    const { sessions, handles } = assemble();
    sessions.root.append('turn/start', { kind: 'message', text: 'p' });
    handles.get('root-1')!.fail = new Error('磁碟滿了');
    await expect(sessions.flush(sessions.root)).rejects.toThrow('磁碟滿了');
  });

  it('收掉之後排空者退下：不再碰已經關掉的把手', async () => {
    const { sessions, handles, persistence } = assemble();
    sessions.root.append('turn/start', { kind: 'message', text: 'p' });
    await persistence.dispose();
    const root = handles.get('root-1')!;
    const flushes = root.flushes;
    expect(await sessions.flush(sessions.root)).toBe(false);
    expect(root.flushes).toBe(flushes);
  });

  it('不是這一組接上的日誌就不理', async () => {
    const { sessions } = assemble();
    const stranger = new SessionLog('elsewhere');
    stranger.append('turn/start', { kind: 'message', text: 'p' });
    // 有一位排空者（所以是 true），它不認得這一份，什麼都不做、也不拋。
    expect(await sessions.flush(stranger)).toBe(true);
  });
});

describe('可忽略旗標（#507）', () => {
  it('append 帶 { ignorable: true } 的那一筆，連旗標一起交給後端；沒帶的不多出這個鍵', async () => {
    const log = new SessionLog('s');
    const stored = fakeStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored });
    log.append('turn/end', {});
    log.append('llm/retry-started', { retryId: 'r-1', retry: 1, waitedMs: 0 }, { ignorable: true });
    await coordinator.flush();

    expect(stored.written.map((event) => 'ignorable' in event)).toEqual([false, true]);
    expect(stored.written[1]?.ignorable).toBe(true);
  });
});

describe('子代理冷復活：執行期接回來的日誌往原檔續寫（#1271）', () => {
  it('帶 resume 開的子代理不 create，走續寫的把手：只寫還沒存的後綴，第一筆是 end-seed', async () => {
    const earlier = new SessionLog('root-r/bg-1');
    earlier.append('turn/start', { kind: 'message', text: '重啟前' });
    earlier.append('turn/end', {});
    const sessions = new SessionRegistry('root-r');
    const resumed = fakeStored();
    const created: string[] = [];
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        created.push(header.id);
        return fakeStored();
      },
      resume() {
        return Promise.reject(new Error('協調器不該自己去續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store);
    const log = sessions.open(
      { kind: 'subagent', runId: 'bg-1' },
      { events: earlier.events, stored: resumed },
    );
    log.append('turn/start', { kind: 'message', text: '重啟後' });
    await persistence.flush();

    expect(resumed.written.map((event) => [event.seq, event.type])).toEqual([
      [2, 'session/end-seed'],
      [3, 'turn/start'],
    ]);
    // 這個子代理沒有替它 `create` 新的一份；root 是這個行程新出生的，照常 create。
    expect(created).toEqual(['root-r']);
    await persistence.dispose();
  });

  it('沒帶 resume 的子代理照舊 create；兩種並存互不干擾', async () => {
    const earlier = new SessionLog('root-r/bg-1');
    earlier.append('turn/start', { kind: 'message', text: '重啟前' });
    const sessions = new SessionRegistry('root-r');
    const created: string[] = [];
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        created.push(header.id);
        return fakeStored();
      },
      resume() {
        return Promise.reject(new Error('協調器不該自己去續接'));
      },
    };
    const persistence = attachSessionPersistence(sessions, store);
    sessions.open(
      { kind: 'subagent', runId: 'bg-1' },
      { events: earlier.events, stored: fakeStored() },
    );
    sessions.open({ kind: 'subagent', runId: 'bg-new' }).append('model/start', {});
    await persistence.dispose();
    expect(created).toEqual(['root-r', 'root-r/bg-new']);
  });
});

/**
 * 一條 thread 底下有好幾份會話日誌（root 加子代理）：**其中一份寫不下去，其餘照 flush、照收尾**，最後一次把錯報出來
 * （[#1511](https://github.com/DemianLi/nexus-agent/issues/1511)）。
 *
 * 以前全域 flush／dispose 逐一 await、遇到第一個錯就停：子代理那份收尾失敗，排在它後面的 root 就漏收——
 * 不做最後一次 flush、不關檔、不放寫租約。
 */
describe('一份失敗、其餘照收（#1511）', () => {
  /**
   * 多兩種行為的假把手：`close` 可以失敗或被攔住，而且**close 開始之後 `flush` 會拒絕**（同 `jsonl-session-store.ts` 關檔之後的樣子）。
   * 現成的 `fakeStored` 在 close 之後 `flush` 不拒絕，拿它量「關到一半的跳過」會因為錯的理由變綠。
   */
  function richStored() {
    const base = fakeStored();
    const extra = {
      closeFail: undefined as Error | undefined,
      closeGate: undefined as Promise<void> | undefined,
      closing: false,
    };
    const rich = Object.assign(base, extra, {
      flush(): Promise<void> {
        if (rich.closing) return Promise.reject(new Error('把手已經關掉了'));
        rich.flushes += 1;
        return Promise.resolve();
      },
      async close(): Promise<void> {
        rich.closing = true;
        rich.closes += 1;
        await rich.closeGate;
        if (rich.closeFail !== undefined) throw rich.closeFail;
      },
    });
    return rich;
  }

  function assemble(children: readonly string[]) {
    const sessions = new SessionRegistry('root-1');
    const handles = new Map<string, ReturnType<typeof richStored>>();
    const store: SessionStore = {
      ...NO_READS,
      create(header) {
        const stored = richStored();
        handles.set(header.id, stored);
        return stored;
      },
      resume: () => Promise.reject(new Error('這一條不續接')),
    };
    const persistence = attachSessionPersistence(sessions, store, {
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
      warn: () => {},
    });
    // 依序開：協調器的順序是 root、再來是這些子代理，root 永遠第一。
    const logs = children.map((runId) => sessions.open({ kind: 'subagent', runId }));
    for (const log of [sessions.root, ...logs]) turn(log);
    return { sessions, handles, persistence };
  }

  it('1 全域 flush：中間那份失敗，排在它後面的照 flush；拒絕成 AggregateError，指名那一份與原因', async () => {
    const { handles, persistence } = assemble(['a', 'b', 'c']);
    handles.get('root-1/b')!.fail = new Error('磁碟滿了');

    const error: unknown = await persistence.flush().then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AggregateError);
    const aggregate = error as AggregateError;
    expect(aggregate.errors).toHaveLength(1);
    expect(aggregate.message).toContain('root-1/b');
    expect(aggregate.message).toContain('磁碟滿了');
    // root、a、c 都被 flush 過，事件都寫進去了；c 排在失敗那份後面。
    for (const id of ['root-1', 'root-1/a', 'root-1/c']) {
      expect(handles.get(id)!.flushes, id).toBe(1);
      expect(handles.get(id)!.written, id).toHaveLength(1);
    }
  });

  it('1b 兩份都失敗：兩個都報，message 兩個會話 id 都在', async () => {
    const { handles, persistence } = assemble(['a', 'b']);
    handles.get('root-1/a')!.fail = new Error('磁碟滿了');
    handles.get('root-1/b')!.fail = new Error('權限不對');

    const error = await persistence.flush().then(
      () => undefined,
      (caught: unknown) => caught as AggregateError,
    );

    expect(error?.errors).toHaveLength(2);
    expect(error?.message).toContain('root-1/a');
    expect(error?.message).toContain('權限不對');
  });

  it('2 dispose 收完每一份：一份子代理失敗，root 在內每個把手都關過一次', async () => {
    const { sessions, handles, persistence } = assemble(['a', 'b', 'c']);
    handles.get('root-1/b')!.fail = new Error('磁碟滿了');

    const error = await persistence.dispose().then(
      () => undefined,
      (caught: unknown) => caught as AggregateError,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors).toHaveLength(1);
    expect(error?.message).toContain('root-1/b');
    expect(error?.message).toContain('磁碟滿了');
    for (const id of ['root-1', 'root-1/a', 'root-1/b', 'root-1/c']) {
      expect(handles.get(id)!.closes, id).toBe(1);
    }
    // 收尾完成：排空者退下，不碰已關的把手。
    const root = handles.get('root-1')!;
    const flushes = root.flushes;
    expect(await sessions.flush(sessions.root)).toBe(false);
    expect(root.flushes).toBe(flushes);
  });

  it('2b dispose 之後 coordinators 清掉：再 dispose 一次是 no-op，不重關', async () => {
    const { handles, persistence } = assemble(['a']);
    handles.get('root-1/a')!.fail = new Error('磁碟滿了');
    await expect(persistence.dispose()).rejects.toBeInstanceOf(AggregateError);
    await persistence.dispose();
    for (const id of ['root-1', 'root-1/a']) expect(handles.get(id)!.closes, id).toBe(1);
  });

  it('3 單一協調器：flush 與 close 都失敗，兩個錯都留（flush 在前）', async () => {
    const log = new SessionLog('s');
    const stored = richStored();
    const coordinator = new SessionPersistenceCoordinator({ log, stored, warn: () => {} });
    stored.fail = new Error('磁碟滿了');
    stored.closeFail = new Error('關檔失敗');
    turn(log);

    const error = await coordinator.dispose().then(
      () => undefined,
      (caught: unknown) => caught as AggregateError,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors.map((e: Error) => e.message)).toEqual(['磁碟滿了', '關檔失敗']);
    expect(error?.message).toContain('磁碟滿了');
    expect(error?.message).toContain('關檔失敗');
  });

  it('3b 只有 close 失敗：拒絕的就是那個錯本身；只有 flush 失敗也是（不包）', async () => {
    const closeOnly = richStored();
    closeOnly.closeFail = new Error('關檔失敗');
    const a = new SessionPersistenceCoordinator({
      log: new SessionLog('a'),
      stored: closeOnly,
      warn: () => {},
    });
    await expect(a.dispose()).rejects.toBe(closeOnly.closeFail);

    const flushOnly = richStored();
    flushOnly.fail = new Error('磁碟滿了');
    const logB = new SessionLog('b');
    const b = new SessionPersistenceCoordinator({ log: logB, stored: flushOnly, warn: () => {} });
    turn(logB);
    await expect(b.dispose()).rejects.toBe(flushOnly.fail);
    expect(flushOnly.closes).toBe(1);
  });

  it('4 收尾途中的全域 flush：卡在某一份的 close 上，flush 不拋「把手已經關掉了」', async () => {
    const { handles, persistence } = assemble(['a']);
    let release: () => void = () => undefined;
    handles.get('root-1/a')!.closeGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const disposing = persistence.dispose();
    // 倒著收：a 先收，卡在 close；它的旗標已經是 disposed。
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    expect(handles.get('root-1/a')!.closing).toBe(true);

    await expect(persistence.flush()).resolves.toBeUndefined();

    release();
    await disposing;
  });
});

describe('rootHeader()（#1599：搜尋拿它跟盤上那份比）', () => {
  function recordingStore(headers: StoredSessionHeader[]): SessionStore {
    return {
      ...NO_READS,
      create(header) {
        headers.push(header);
        return fakeStored();
      },
      resume() {
        return Promise.reject(new Error('協調器不該自己去續接'));
      },
    };
  }

  it('新建的 root：就是交給 store.create 的那一份；之後生的 subagent 不蓋掉它', async () => {
    const headers: StoredSessionHeader[] = [];
    const sessions = new SessionRegistry('root-h');
    const persistence = attachSessionPersistence(sessions, recordingStore(headers), {
      cwd: '/專案',
    });
    sessions.open({ kind: 'subagent', runId: 'r1' });
    expect(headers.map((header) => header.id)).toEqual(['root-h', 'root-h/r1']);
    expect(persistence.rootHeader()).toBe(headers[0]);
    await persistence.dispose();
  });

  it('續接的 root：是讀回來的那一份，不是這裡另外建的；沒給就是 undefined', async () => {
    const earlier = new SessionLog('root-h');
    earlier.append('turn/start', { kind: 'message', text: '一' });
    const stored: StoredSessionHeader = {
      version: SESSION_LOG_FORMAT_VERSION,
      id: 'root-h',
      createdAt: 1_000,
      cwd: '/專案',
    };
    const sessions = new SessionRegistry('root-h', { rootSeed: earlier.events });
    const persistence = attachSessionPersistence(sessions, recordingStore([]), {
      cwd: '/專案',
      resumedRoot: {
        stored: fakeStored(),
        storedCount: SessionLogOffset(earlier.length),
        header: stored,
      },
    });
    sessions.open({ kind: 'subagent', runId: 'r1' });
    expect(persistence.rootHeader()).toBe(stored);
    await persistence.dispose();

    const bare = attachSessionPersistence(
      new SessionRegistry('root-h', { rootSeed: earlier.events }),
      recordingStore([]),
      { resumedRoot: { stored: fakeStored(), storedCount: SessionLogOffset(earlier.length) } },
    );
    expect(bare.rootHeader()).toBeUndefined();
    await bare.dispose();
  });
});

describe('flushPending()（#2689：搜尋前請活著的對話排空）', () => {
  function recordingStore(handles: Map<string, ReturnType<typeof fakeStored>>): SessionStore {
    return {
      ...NO_READS,
      create(header) {
        const stored = fakeStored();
        handles.set(header.id, stored);
        return stored;
      },
      resume() {
        return Promise.reject(new Error('這一條不續接'));
      },
    };
  }

  it('有待寫事件的寫出去；沒有的連後端的 flush 都不叫（後端會替沒寫過的會話建空檔）', async () => {
    const handles = new Map<string, ReturnType<typeof fakeStored>>();
    const sessions = new SessionRegistry('root-p');
    const persistence = attachSessionPersistence(sessions, recordingStore(handles), {
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
    });
    sessions.open({ kind: 'subagent', runId: 'quiet' });
    turn(sessions.root);
    await persistence.flushPending();

    expect(handles.get('root-p')?.written).toHaveLength(1);
    expect(handles.get('root-p')?.flushes).toBe(1);
    expect(handles.get('root-p/quiet')?.written).toHaveLength(0);
    expect(handles.get('root-p/quiet')?.flushes).toBe(0);

    // 寫完之後再叫一次：都沒有待寫的，後端一次都不再碰。
    await persistence.flushPending();
    expect(handles.get('root-p')?.flushes).toBe(1);
    await persistence.dispose();
  });

  it('後端收下了但還沒 flush 的也排；flush 失敗的下一次再排（#2571）', async () => {
    const handles = new Map<string, ReturnType<typeof fakeStored>>();
    const sessions = new SessionRegistry('root-u');
    const persistence = attachSessionPersistence(sessions, recordingStore(handles), {
      windowMs: 0,
    });
    turn(sessions.root);
    const root = handles.get('root-u')!;
    await vi.waitFor(() => expect(root.written.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(root.flushes).toBe(0);

    const working = root.flush;
    root.flush = () => Promise.reject(new Error('斷了'));
    await expect(persistence.flushPending()).rejects.toThrow(/會話 "root-u" flush 失敗/u);
    root.flush = working;
    await persistence.flushPending();
    expect(root.flushes).toBe(1);
    await persistence.flushPending();
    expect(root.flushes).toBe(1);
    await persistence.dispose();
  });

  it('一份寫不進去：其餘照寫，最後響亮地拒絕並指名是哪一份', async () => {
    const handles = new Map<string, ReturnType<typeof fakeStored>>();
    const sessions = new SessionRegistry('root-f');
    const persistence = attachSessionPersistence(sessions, recordingStore(handles), {
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
      warn: () => {},
    });
    const child = sessions.open({ kind: 'subagent', runId: 'ok' });
    turn(sessions.root);
    child.append('model/start', {});
    handles.get('root-f')!.fail = new Error('磁碟滿了');

    await expect(persistence.flushPending()).rejects.toThrow(/會話 "root-f" flush 失敗/u);
    expect(handles.get('root-f/ok')?.written).toHaveLength(1);
    handles.get('root-f')!.fail = undefined;
    await persistence.dispose();
  });
});
