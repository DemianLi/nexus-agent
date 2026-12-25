import { PairClient } from '@nexus/host-bridge';
import { plugin as echoPlugin } from '@nexus/plugin-echo';
import { leafShapeOf } from '@nexus/sdk/v2';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN, Composition, pause, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import type { AnyLeafPlugin, KernelLeaf, LeafReportBody } from './kernel-leaf.js';
import { kernelManifestOf, kernelTreeDocument } from './kernel-tree.js';
import { manifest as echoManifest } from '@nexus/plugin-echo';
import { LeafTree } from './leaf-tree.js';
import type { KernelSink } from './leaf-tree.js';

interface LeafOptions {
  readonly plugins?: Readonly<Record<string, AnyLeafPlugin>>;
  readonly hold?: boolean;
}

class Leaf {
  readonly tree = new LeafTree();
  readonly held: LeafReportBody[] = [];
  readonly sent: LeafReportBody[] = [];
  readonly logs: string[] = [];
  holding: boolean;
  client!: PairClient;
  kernel!: KernelLeaf;
  #sink!: KernelSink;

  private constructor(hold: boolean) {
    this.holding = hold;
  }

  static async join(socketPath: string, options: LeafOptions = {}): Promise<Leaf> {
    const leaf = new Leaf(options.hold === true);
    const bind = leaf.tree.bindKernelSink.bind(leaf.tree);
    leaf.tree.bindKernelSink = (sink) => {
      leaf.#sink = sink;
      bind(sink);
    };
    leaf.kernel = createKernelLeaf(
      leaf.tree,
      async (body) => {
        if (leaf.holding) {
          leaf.held.push(body);
          return;
        }
        await leaf.client.call('report', { ...body });
        leaf.sent.push(body);
      },
      (rows) => leaf.client.call('tree', { rows: rows as never }),
      (line) => leaf.logs.push(line),
      options.plugins ?? { echo: leafShapeOf(echoPlugin) },
    );
    leaf.client = await PairClient.connect({
      socketPath,
      startupDeadlineMs: 20_000,
      register: { tools: [], hooks: [] },
      methods: leaf.kernel.methods(),
    });
    return leaf;
  }

  /** 送一份跟期望樹檔一樣的 `tree`：列沒變，回覆一到葉子才把登記接上樹。 */
  async takeOver(): Promise<void> {
    await this.#sink.commit(treeWithEcho().rows, []);
  }

  tools(): readonly string[] {
    return this.tree.kernelTools('echo');
  }

  async release(): Promise<void> {
    this.holding = false;
    for (const body of this.held.splice(0)) {
      await this.client.call('report', { ...body });
      this.sent.push(body);
    }
  }

  async resend(body: LeafReportBody): Promise<void> {
    await this.client.call('report', { ...body });
  }

  close(): void {
    this.client.close();
  }
}

const echoV2 = leafShapeOf(echoPlugin);

function observed(events: string[]): Record<string, AnyLeafPlugin> {
  return {
    echo: {
      config: echoV2.config,
      apply: (handles: never, config: never, signal: AbortSignal) => {
        events.push('apply');
        signal.addEventListener('abort', () => events.push('abort'));
        return echoV2.apply(handles, config, signal);
      },
    },
  };
}

function treeWithEcho(): ReturnType<typeof kernelTreeDocument> {
  return {
    ...kernelTreeDocument(),
    rows: [{ manifest: kernelManifestOf(echoManifest), config: {} }],
  };
}

describe.skipIf(BIN === undefined)(
  '核心掛列：真的組合行程加真的葉子薄層（#3444）',
  { timeout: 60_000 },
  () => {
    const composition: Composition[] = [];
    const leaves: Leaf[] = [];

    afterEach(async () => {
      for (const leaf of leaves.splice(0)) leaf.close();
      for (const one of composition.splice(0)) await one.stop();
    });

    async function start(tree: unknown): Promise<Composition> {
      const one = await Composition.start(tree);
      composition.push(one);
      return one;
    }

    async function join(one: Composition, options?: LeafOptions): Promise<Leaf> {
      const leaf = await Leaf.join(one.pairSocket, options);
      leaves.push(leaf);
      return leaf;
    }

    it('echo 經新路掛上：內核發 begin、apply，薄層把 echo 的工具登進樹，報 applied', async () => {
      const one = await start(treeWithEcho());
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });

      await until(
        '葉子掛上 echo',
        () => leaf.sent.some((body) => body.outcome === 'applied'),
        () => `${one.log()}\n${leaf.logs.join('\n')}`,
      );
      expect(leaf.tools()).toEqual([]);
      await leaf.takeOver();
      expect(leaf.tools()).toEqual(['echo']);
      expect(events).toEqual(['apply']);
      await until(
        '葉子的 applied 被收下',
        () => leaf.sent.some((body) => body.outcome === 'applied'),
        () => one.log(),
      );
      await until(
        '內核判 echo 起來了',
        () => /echo.*Active/.test(one.log()),
        () => one.log(),
      );
      expect(one.log()).not.toMatch(/echo.*Failed/);
    });

    it('unload：監督行程關 stdin，內核對葉子發 dispose，薄層 abort signal、撤回工具、報 disposed，組合行程結束', async () => {
      const one = await start(treeWithEcho());
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });
      await until(
        'echo 掛上',
        () => leaf.sent.some((body) => body.outcome === 'applied'),
        () => one.log(),
      );
      await leaf.takeOver();
      expect(leaf.tools()).toEqual(['echo']);

      one.closeStdin();

      await until(
        '工具被撤回',
        () => leaf.tools().length === 0,
        () => `${one.log()}\n${leaf.logs.join('\n')}`,
      );
      expect(events).toEqual(['apply', 'abort']);
      await until(
        '葉子的 disposed 被收下',
        () => leaf.sent.some((body) => body.outcome === 'disposed'),
        () => one.log(),
      );
      expect(await one.exitCode()).toBe(0);
    });

    it('missing：內核這一側沒有 echo 依賴的 tools，那一列停在等待，葉子收不到 apply，不拋也不卡住', async () => {
      const one = await start({ ...treeWithEcho(), host: [] });
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });

      await until(
        '葉子握手成功',
        () => /葉子握手成功/.test(one.log()),
        () => one.log(),
      );
      await pause(1_500);
      expect(events).toEqual([]);
      expect(one.log()).not.toMatch(/echo.*(Active|Failed|ApplyFailed)/);
      expect(leaf.tools()).toEqual([]);
      expect(leaf.sent).toEqual([]);
      expect(one.exited).toBe(false);
    });

    it('過時回報：舊世代送來的 failed 被內核丟掉，新世代的那一列照樣起來', async () => {
      const one = await start(treeWithEcho());
      const first = await join(one, { hold: true });
      await until(
        '第一個葉子收到 apply',
        () => first.held.length === 1,
        () => `${one.log()}\n${first.logs.join('\n')}`,
      );
      const old = first.held[0];
      if (old === undefined) throw new Error('沒有扣到回報');
      first.close();
      await until(
        '內核看到橋斷了、換世代',
        () => /葉子斷線，換到世代/.test(one.log()),
        () => one.log(),
      );

      one.announceLeaf();
      const second = await join(one, { hold: true });
      await until(
        '第二個葉子收到 apply',
        () => second.held.length === 1,
        () => `${one.log()}\n${second.logs.join('\n')}`,
      );
      const current = second.held[0];
      if (current === undefined) throw new Error('沒有扣到回報');
      expect(current.era).toBeGreaterThan(old.era);

      await second.resend({ ...old, outcome: 'failed', message: '舊世代的回報' });
      await second.release();

      await until(
        '內核判 echo 起來了',
        () => /echo.*Active/.test(one.log()),
        () => one.log(),
      );
      expect(one.log()).not.toMatch(/echo.*Failed/);
      await second.takeOver();
      expect(second.tools()).toEqual(['echo']);
    });
  },
);
