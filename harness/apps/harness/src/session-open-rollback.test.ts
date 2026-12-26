/**
 * 子會話建立失敗之後重建（#1895）：真的 JSONL 落盤接在註冊表上，驗前景子代理那條查找路。
 */

import { join } from 'node:path';
import { HumanMessage } from '@langchain/core/messages';
import {
  attachSessionPersistence,
  createRegistry,
  SessionRegistry,
  toLoggedMessage,
} from '@nexus/core';
import type { SessionStore } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { createJsonlSessionStore } from './jsonl-session-store.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temp = useTempDirs();

const RUN_ID = 'tools:spawn';
const CHILD = { kind: 'subagent', runId: RUN_ID } as const;
const inChild = { configurable: { checkpoint_ns: `${RUN_ID}|tools:inner` } };
const input = toLoggedMessage(new HumanMessage('去查一下'));

/** 照 serve 與 CLI 的接法：`bind` 在前、落盤接在最後；`reject` 回 `true` 時子日誌的 `create` 拋。 */
function wired(reject: () => boolean) {
  const jsonl = createJsonlSessionStore({ rootDir: join(temp.tempDir('nexus-rollback-'), 'logs') });
  const boom = new Error('建不了檔');
  const store: SessionStore = {
    ...jsonl,
    create(header) {
      if (header.id !== 't' && reject()) throw boom;
      return jsonl.create(header);
    },
  };
  const registry = createRegistry();
  const sessions = new SessionRegistry('t');
  registry.sessions.bind(sessions);
  const persistence = attachSessionPersistence(sessions, store);
  registry.sessions.expectSpawn(RUN_ID, { parent: sessions.root, callId: 'c1', input });
  return { jsonl, boom, registry, sessions, persistence };
}

describe('子會話建立失敗之後重建（#1895）', () => {
  it('落盤第一次建不了：第二次查找重建，目錄與第一句話各一顆，子日誌讀得回來', async () => {
    let failures = 1;
    const { jsonl, boom, registry, sessions, persistence } = wired(() => failures-- > 0);

    expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
    expect(sessions.get(CHILD)).toBeUndefined();

    const found = registry.sessions.forCall(inChild);
    if (found.kind !== 'ok') throw new Error(`查不到：${found.kind}`);
    registry.sessions.forCall(inChild);
    await persistence.dispose();

    const parent = await jsonl.resume('t');
    const child = await jsonl.resume(`t/${RUN_ID}`);
    try {
      expect(
        parent.events
          .filter((event) => event.type === 'subagent/catalog')
          .map((event) => event.data),
      ).toEqual([{ childId: `t/${RUN_ID}`, callId: 'c1', mode: 'one-shot' }]);
      expect(
        child.events.filter((event) => event.type === 'user/message').map((event) => event.data),
      ).toEqual([{ message: input, source: { kind: 'user' } }]);
    } finally {
      await parent.stored.close();
      await child.stored.close();
    }
  });

  it('落盤每次都建不了：每一次查找都拋同一個錯，拿不到沒落盤的日誌', async () => {
    const { boom, registry, sessions, persistence } = wired(() => true);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(() => registry.sessions.forCall(inChild)).toThrow(boom);
      expect(sessions.get(CHILD)).toBeUndefined();
    }
    expect(sessions.root.events.map((event) => event.type)).not.toContain('subagent/catalog');
    await persistence.dispose();
  });
});
