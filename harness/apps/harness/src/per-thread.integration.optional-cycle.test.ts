/**
 * per-thread 整合測試：部署方插入的插件依賴繞成一圈、圈上有選配的（[#4699](https://github.com/DemianLi/nexus-agent/issues/4699)）。
 * 經真的監督行程、組合行程與對話行程，新對話開得起來，serve 講得出哪一條沒接上。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ring, ringPatch } from './kernel-ring.fixture.js';
import type { RingRow } from './kernel-ring.fixture.js';
import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';

const { start, clientOf, temps } = usePerThread();

const SHAPES: readonly [string, readonly RingRow[], string, string][] = [
  [
    '互相選配',
    [ring('ring-a', 'ring-b'), ring('ring-b', 'ring-a')],
    'ring-b 的選配依賴 ring-a.svc',
    'ring-b → ring-a → ring-b',
  ],
  [
    '一必要一選配',
    [ring('ring-a', 'ring-b'), ring('ring-b', 'ring-a', false)],
    'ring-a 的選配依賴 ring-b.svc',
    'ring-a → ring-b → ring-a',
  ],
  [
    '三列的圈',
    [ring('ring-a', 'ring-b'), ring('ring-b', 'ring-c'), ring('ring-c', 'ring-a')],
    'ring-c 的選配依賴 ring-a.svc',
    'ring-c → ring-a → ring-b → ring-c',
  ],
];

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：選配依賴繞成一圈（#4699）',
  () => {
    it.each(SHAPES)(
      '%s：連開三條對話都答得出來，沒接上的那一條只講一次',
      async (_, rows, what, cycle) => {
        const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-ring-')));
        temps.trackTemp(dir);
        const running = await start(
          [{ content: '開起來了。' }],
          ringPatch(dir, rows),
          undefined,
          [],
          {
            composition: true,
          },
        );
        const client = await clientOf(await running.loginUrl(1));
        for (const thread of ['thread-ring-1', 'thread-ring-2', 'thread-ring-3']) {
          expect(replies(await turn(client, thread, '你好'))).toContain('開起來了。');
        }
        const told = (): string[] =>
          running
            .log()
            .split('\n')
            .filter((line) => line.includes('[清單]') && line.includes(cycle));
        await expect.poll(told).toHaveLength(1);
        expect(told()[0]).toContain(what);
        expect(running.log()).not.toContain('整棵樹逾時');
      },
      180_000,
    );
  },
);
