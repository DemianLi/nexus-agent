import * as systemPromptModule from '@nexus/plugin-system-prompt';
import { PairClient } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { RowVerdict, TreeRowInput } from './plugin-host.js';

interface Booted {
  readonly composition: Composition;
  readonly root: LeafRoot;
  readonly client: PairClient;
}

const booted: Booted[] = [];

afterEach(async () => {
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
});

async function boot(): Promise<Booted> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createLeafRoot();
  const holder: { client?: PairClient } = {};
  const kernel = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
    },
    async (rows, host) => {
      return holder.client?.call('tree', { rows: rows as never, host: host as never });
    },
    () => undefined,
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: kernel.methods(),
  });
  holder.client = client;
  await until(
    '葉子握手成功',
    () => composition.log().includes('葉子握手成功'),
    () => composition.log(),
  );
  const one = { composition, root, client };
  booted.push(one);
  return one;
}

const promptRow = (config: unknown, id = 'system-prompt'): TreeRowInput => ({
  id,
  module: '@nexus/plugin-system-prompt',
  disabled: false,
  config,
  provides: ['systemPrompt'],
  contract: 'v2',
  manifest: systemPromptModule.manifest,
  leafModule: systemPromptModule,
});

async function verdictOf(one: Booted, rows: readonly TreeRowInput[], id = 'system-prompt') {
  const snapshot = await one.root.tree.run(() =>
    one.root.tree.sync({ shipped: '', patches: [], rows }),
  );
  return snapshot.verdict(id);
}

function personaOf(verdict: RowVerdict): string {
  if (verdict.kind !== 'active') throw new Error(`不是 active：${JSON.stringify(verdict)}`);
  return JSON.stringify(verdict.systemPrompt ?? null);
}

describe.skipIf(BIN === undefined)(
  'system-prompt 那一列在內核上（真的內核、真的葉子薄層，#3801）',
  { timeout: 120_000 },
  () => {
    it('列在就有快照；換設定之後是新的那一份；停用是 off；拿掉就沒有', async () => {
      const one = await boot();
      expect(personaOf(await verdictOf(one, [promptRow({ personaPrefix: '你是甲。' })]))).toContain(
        '你是甲。',
      );

      const changed = personaOf(await verdictOf(one, [promptRow({ personaPrefix: '你是乙。' })]));
      expect(changed).toContain('你是乙。');
      expect(changed).not.toContain('你是甲。');

      const disabled = await verdictOf(one, [{ ...promptRow({}), disabled: true }]);
      expect(disabled).toEqual({ kind: 'off' });

      expect(await verdictOf(one, [])).toMatchObject({ kind: 'dropped' });
    });

    it('模板指到不存在的變數：那一列掉在 apply，訊息指名那個變數', async () => {
      const one = await boot();
      const verdict = await verdictOf(one, [promptRow({ personaPrefix: '{{modle}}' })]);
      expect(verdict).toMatchObject({ kind: 'dropped', stage: 'apply' });
      expect(JSON.stringify(verdict)).toContain('modle');
    });

    it('第二列 system-prompt：同一個服務的第二個提供者，掉在 apply；第一列照常', async () => {
      const one = await boot();
      const rows = [promptRow({ personaPrefix: '你是甲。' }), promptRow({}, 'system-prompt-2')];
      expect(personaOf(await verdictOf(one, rows))).toContain('你是甲。');
      const second = await verdictOf(one, rows, 'system-prompt-2');
      expect(second).toMatchObject({ kind: 'dropped', stage: 'apply' });
      expect(JSON.stringify(second)).toContain('已經由 system-prompt 提供');
    });
  },
);
