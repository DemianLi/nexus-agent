/**
 * 一列改成會在 `apply` 掉的設定：寫入口當場拒收，開著的 serve 不受影響。出貨的行程模式。
 *
 * 量具是一顆 v2 插件（組合模式只收這一種），設定沒有 `ok: true` 時 `apply` 拋錯。樹自己怎麼判掉了的列，與繞過寫入口的那一條，
 * 在 `plugin-tree-new-failure.test.ts`。
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin, PluginChangeRejected } from './plugin-change.js';
import { journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import type { JournalRecord } from './plugin-journal.js';
import { sayOrError as say } from './serve-under-test.fixture.js';
import { describeShipped, startShippedServe } from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

let running: ShippedServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

const REASON = '故意在 apply 裡壞掉';

/** 暫存目錄裡一顆插件 `probe`：`ok` 不是 `true` 就在 `apply` 拋。 */
function probe(): { readonly dir: string; readonly module: string } {
  const dir = temps.tempDir('nexus-tree-new-failure-', { mode: 0o700 });
  const module = join(dir, 'probe.mjs');
  writeFileSync(
    module,
    `import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
const Config = z.strictObject({ ok: z.boolean() });
export const manifest = {
  id: 'probe', version: '1.0.0', owner: 't', contract: 'v2',
  provides: [], consumes: [{ token: 'tools', range: '^2.0.0' }],
  config: Config, reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
};
export function apply(_handles, config) {
  if (config.ok !== true) throw new Error(${JSON.stringify(REASON)});
}
`,
    { mode: 0o600 },
  );
  chmodSync(module, 0o600);
  return { dir, module };
}

type Failed = Extract<JournalRecord, { op: 'failed' }>;

function failedOf(dir: string): Failed[] {
  return (readJournal(journalPathOf(dir))?.records ?? []).filter(
    (entry): entry is Failed => entry.op === 'failed',
  );
}

describeShipped('serve：樹上那一列在 apply 掉', () => {
  // 寫入口試掛這一筆（#2073），樹上那一列在 apply 掉就當場拒收。
  it('寫入口當場拒收：紀錄裡沒有被接受的那一筆，thread 照常', async () => {
    const p = probe();
    const env = { [HARNESS_HOME_ENV]: p.dir };
    seedHomePatch(
      p.dir,
      `- insert:\n    - id: probe\n      name: 'file://${p.module}'\n      config:\n        ok: true\n`,
    );
    const server = (await startShippedServe({
      argv: ['--port', '0'],
      log: () => {},
      env,
    })) as ShippedServe;
    running = server;
    expect(await say(server, 'warm')).toBeUndefined();

    const error = await changePlugin(
      { op: 'config-set', id: 'probe', config: { ok: false } },
      { env },
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(PluginChangeRejected);
    expect((error as Error).message).toContain('"probe"（apply）');
    expect((error as Error).message).toContain(REASON);
    const records = readJournal(journalPathOf(p.dir))?.records ?? [];
    expect(records.map((record) => record.op)).toEqual(['patch', 'rejected']);

    for (const thread of ['a', 'b']) expect(await say(server, thread)).toBeUndefined();
    await server.warmed(3);
    expect(failedOf(p.dir)).toEqual([]);
  });
});
