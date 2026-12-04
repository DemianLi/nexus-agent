/**
 * #2571 兩支量具量到的是宣稱的東西：延遲的終點在後端確認之後、位元組跟落盤的檔一致。
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createJsonlSessionStore, readSessionEntry } from '../jsonl-session-store.js';
import { eventLineBytes, summarizeEventBytes } from './session-event-bytes.js';
import { measureDurability } from './session-log-durability.js';

const WORKLOAD = { steps: 2, eventsPerBurst: 3, payloadBytes: 100, gapMs: 1, idleMs: 20 };

describe('append 到落盤確認的量具', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nexus-durability-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('每一顆都算到，而且算進了後端確認之前的那段時間', async () => {
    const inner = createJsonlSessionStore({ rootDir: root });
    const delayMs = 40;
    const slow: SessionStore = {
      ...inner,
      create: (header) => {
        const stored = inner.create(header);
        return {
          append: async (events) => {
            await stored.append(events);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          },
          flush: () => stored.flush(),
          close: () => stored.close(),
        };
      },
    };

    const result = await measureDurability({ store: slow, sessionId: 's', workload: WORKLOAD });

    expect(result.appended).toBe(12);
    expect(result.unconfirmed).toBe(0);
    expect(result.appendToDurableMs.n).toBe(12);
    expect(result.barrierWaitMs.n).toBe(2);
    // 計時器容許早一點點醒。
    expect(result.appendToDurableMs.p50).toBeGreaterThanOrEqual(delayMs - 5);
  });

  it('位元組分佈跟落盤的行一樣長', async () => {
    const store = createJsonlSessionStore({ rootDir: root });
    await measureDurability({ store, sessionId: 's', workload: WORKLOAD });
    const listed = await store.list();
    expect(listed.sessions).toHaveLength(1);
    const reader = await store.open('s', 'read');
    const events = await reader.read();

    const { all, byType } = summarizeEventBytes(events);

    const [logPath] = await findLogs(store);
    const lines = (await readFile(logPath!, 'utf8')).split('\n').filter((line) => line !== '');
    const onDisk = lines.slice(1).map((line) => Buffer.byteLength(line) + 1);
    expect(events.map(eventLineBytes)).toEqual(onDisk);
    expect(all.n).toBe(12);
    expect(all.max).toBe(Math.max(...onDisk));
    expect(byType.map(([type]) => type)).toEqual(['measure/payload']);
  });

  async function findLogs(store: ReturnType<typeof createJsonlSessionStore>): Promise<string[]> {
    const { readdir } = await import('node:fs/promises');
    const found: string[] = [];
    for (const entry of await readdir(store.directory, { withFileTypes: true })) {
      const session = await readSessionEntry(store.directory, entry);
      if (session !== undefined) found.push(session.logPath);
    }
    return found;
  }
});
