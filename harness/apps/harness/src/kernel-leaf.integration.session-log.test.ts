import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldTurn } from './fixtures.js';
import { BIN } from './kernel-composition-testkit.js';
import { startPaired, type Paired } from './kernel-paired.testkit.js';

let paired: Paired | undefined;

afterEach(async () => {
  await paired?.close();
  paired = undefined;
});

async function oneTurn(
  compositionLogRoot: 'same-as-leaf' | 'different-from-leaf',
): Promise<Paired> {
  const started = await startPaired({ turns: [{ content: '好' }], compositionLogRoot });
  paired = started;
  const events = await started.client.openEvents(started.thread);
  await started.client.runStart(started.thread, '嗨');
  await foldTurn(events);
  await events.return?.(undefined);
  return started;
}

async function written(dir: string): Promise<string> {
  const root = join(dir, 'logs');
  const names = await readdir(root, { recursive: true }).catch(() => []);
  const logs = names.filter((name) => name.endsWith('.jsonl'));
  return (await Promise.all(logs.map((name) => readFile(join(root, name), 'utf8')))).join('');
}

describe.skipIf(BIN === undefined)('組合行程寫會話日誌的接線（#2571）', () => {
  it('根相同：一輪跑完，事件落在葉子解出的根底下', async () => {
    const { dir } = await oneTurn('same-as-leaf');
    await vi.waitFor(async () => expect(await written(dir)).toContain('"turn/end"'), 10_000);
  }, 120_000);

  it('組合行程的根是別處：它拒收，葉子也不自己寫', async () => {
    const { dir, leafLog } = await oneTurn('different-from-leaf');
    await vi.waitFor(() => expect(leafLog()).toContain('會話日誌寫入被拒'), 10_000);
    expect(await written(dir)).not.toContain('"turn/start"');
  }, 120_000);
});
