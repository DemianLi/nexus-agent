/**
 * 新契約的一致性套件（設計 `docs/design/plugin-contract-and-kernel.md` 14.2）：對 `contract: 'v2'` 的插件，
 * **走真的組合行程（Rust 內核）加真的葉子薄層（`KernelLeaf`）與真的橋**，不用替身。
 *
 * ## 格
 *
 * | check | 量什麼（14.2 的第幾項） |
 * | --- | --- |
 * | `contract` | `contract` 是 `'v2'`，不是就不跑（9.3：`v1-cordis` 走舊套件） |
 * | `manifest` | manifest 在場、通過 `validateManifest`；葉子的設定 schema 就是 manifest 的 `config`（1、5） |
 * | `handles` | 內核指名的 handle 與插件 `apply` 實際拿到的，正好是 `consumes` 加 `log`，宣告了 `subscribes` 的再加 `events`：只拿到宣告過的（1、6） |
 * | `config` | 設定裡有 schema 不認得的鍵，那一列報 `failed`、什麼都沒登記（5） |
 * | `config-form` | manifest 的設定 schema 產出的欄位清單跟 schema 一致，沒有已知缺口表以外的、表單帶不出來的限制（5；`kernel-conformance-config-form.ts`） |
 * | `hooks-schema` | 插件在 handle 與 `ToolThread` 上登記的 hook 回呼與值、訂閱的事件都在 manifest `hooks` 宣告，宣告的是 `HOOKS` 裡那一份；拿 target 給的樣本叫過回呼，樣本合輸入、交出的值合輸出（4、第 12 節；`kernel-conformance-hooks.ts`） |
 * | `unload` | 掛上後有活資源、報 `applied`、內核判 Active；卸載時 `signal` abort、活資源回到掛載前、報 `disposed`（2） |
 * | `missing` | 內核這一側沒有提供者時，那一列停在等待：不 apply、不拋、不卡住（3） |
 * | `stale` | 舊世代送來的 `failed` 被內核丟掉；新世代的世代號較大，那一列照樣起來而且有登記（7） |
 * | `stale-pointers` | 起來之後葉子斷線，內核換世代的當下沒有 ACTIVE 的 fiber、綁定或協定狀態指向舊世代（7、第 16 節 I1） |
 *
 * @module
 */

import { isDeepStrictEqual } from 'node:util';

import { PairClient } from '@nexus/host-bridge';
import { ManifestError, contractOf, validateManifest, versionIntervals } from '@nexus/sdk';
import type { Manifest } from '@nexus/sdk';

import { BIN, Composition, pause, until } from './kernel-composition-testkit.js';
import { configFormProblems } from './kernel-conformance-config-form.js';
import { recordHooks } from './kernel-conformance-hooks.js';
import type { HookFixtures, HookRecorder } from './kernel-conformance-hooks.js';
import { KernelLeaf } from './kernel-leaf.js';
import type { AnyLeafPlugin, HandleFactory, LeafReportBody } from './kernel-leaf.js';

import { kernelManifestOf } from './kernel-tree.js';

export type KernelConformanceCheck =
  | 'contract'
  | 'manifest'
  | 'handles'
  | 'config'
  | 'config-form'
  | 'hooks-schema'
  | 'unload'
  | 'missing'
  | 'stale'
  | 'stale-pointers';

export interface KernelConformanceFailure {
  readonly check: KernelConformanceCheck;
  readonly message: string;
}

export interface KernelConformanceResult {
  /** 套件有沒有對這顆插件跑過格子。`contract` 不是 `v2` 時是 `false`：那不是綠，是沒量。 */
  readonly ran: boolean;
  readonly failures: readonly KernelConformanceFailure[];
}

export interface KernelConformanceTarget {
  /** 錯誤訊息指名它。 */
  readonly row: string;
  /** 沒驗過的 manifest（`validateManifest` 在套件裡跑）。 */
  readonly manifest: unknown;
  /** 葉子薄層收的形狀：`config` 驗設定、`apply` 掛上。 */
  readonly plugin: AnyLeafPlugin;
  /** 這一列的設定；省略就給 `{}`。 */
  readonly config?: Record<string, unknown>;
  /**
   * 每一種 handle 的工廠（鍵是 manifest `consumes` 的 token）。登記出去的東西要經 `scope.defer` 交給這一列保管，
   * 卸載時薄層才收得回來。套件每起一個葉子叫它一次，拿一份新的狀態。
   */
  readonly bindings: () => {
    readonly handles: Readonly<Record<string, HandleFactory>>;
    /** 活資源的數量：登記處裡的東西。掛上後要比掛上前多，卸載後要回到掛載前；沒有變多就是量不到卸載，同樣不合格。 */
    readonly residue: () => number;
  } & HookFixtures;
}

export interface CompositionOverride {
  readonly bin?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface Mounted {
  readonly one: Composition;
  readonly leaf: TestLeaf;
  readonly residue: () => number;
  readonly events: string[];
  readonly given: string[][];
}

class TestLeaf {
  readonly held: LeafReportBody[] = [];
  readonly sent: LeafReportBody[] = [];
  readonly logs: string[] = [];
  holding: boolean;
  client!: PairClient;
  kernel!: KernelLeaf;

  private constructor(hold: boolean) {
    this.holding = hold;
  }

  static async join(
    socketPath: string,
    options: {
      readonly plugins: ConstructorParameters<typeof KernelLeaf>[0]['plugins'];
      readonly handles: Readonly<Record<string, HandleFactory>>;
      readonly hold?: boolean;
      readonly onProvide?: ConstructorParameters<typeof KernelLeaf>[0]['onProvide'];
    },
  ): Promise<TestLeaf> {
    const leaf = new TestLeaf(options.hold === true);
    leaf.kernel = new KernelLeaf({
      plugins: options.plugins,
      handles: options.handles,
      report: async (body) => {
        if (leaf.holding) {
          leaf.held.push(body);
          return;
        }
        await leaf.client.call('report', { ...body });
        leaf.sent.push(body);
      },
      log: (line) => leaf.logs.push(line),
      ...(options.onProvide !== undefined && { onProvide: options.onProvide }),
    });
    leaf.client = await PairClient.connect({
      socketPath,
      startupDeadlineMs: 20_000,
      register: { tools: [], hooks: [] },
      methods: leaf.kernel.methods(),
    });
    return leaf;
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

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function ownRowReached(
  log: string,
  id: string,
  ...states: readonly ('Active' | 'Failed')[]
): boolean {
  return new RegExp(`內核：${escape(id)} \\S+ → (?:${states.join('|')})`).test(log);
}

export function ownRowApplyFailed(log: string, id: string): boolean {
  return new RegExp(
    `內核：ApplyFailed \\{ fiber: FiberId \\{[^}\\n]*\\}, name: "${escape(id)}",`,
  ).test(log);
}

function countProvidedWhenNothingConsumed(
  manifest: Manifest,
  residue: () => number,
): {
  readonly residue: () => number;
  readonly onProvide?: ConstructorParameters<typeof KernelLeaf>[0]['onProvide'];
} {
  if (manifest.consumes.length > 0) return { residue };
  const provided = new Set<object>();
  return {
    residue: () => residue() + provided.size,
    onProvide: (scope, services) => {
      for (const service of services) {
        provided.add(service);
        scope.defer(() => {
          provided.delete(service);
        });
      }
    },
  };
}

async function mount(
  target: KernelConformanceTarget,
  manifest: Manifest,
  options: {
    readonly host: readonly { readonly name: string; readonly version: string }[];
    readonly config?: Record<string, unknown>;
    readonly hold?: boolean;
    readonly composition?: CompositionOverride;
    readonly tapHandles?: (
      handles: Readonly<Record<string, HandleFactory>>,
    ) => Readonly<Record<string, HandleFactory>>;
  },
  opened: { composition: Composition[]; leaves: TestLeaf[] },
): Promise<Mounted> {
  const bindings = target.bindings();
  const counted = countProvidedWhenNothingConsumed(manifest, bindings.residue);
  const events: string[] = [];
  const given: string[][] = [];
  const handles: Readonly<Record<string, HandleFactory>> = {
    log: () => ({ info: () => undefined }),
    ...bindings.handles,
  };
  const row = manifest.id;
  const plugins = {
    [row]: {
      config: target.plugin.config,
      ...(target.plugin.provides !== undefined && { provides: target.plugin.provides }),
      ...(target.plugin.subscribes !== undefined && { subscribes: target.plugin.subscribes }),
      apply: (given_: never, config: never, signal: AbortSignal) => {
        events.push('apply');
        given.push(Object.keys(given_ as object).sort());
        signal.addEventListener('abort', () => events.push('abort'));
        return target.plugin.apply(given_, config, signal);
      },
    },
  };
  const one = await Composition.start(
    {
      host: options.host,
      rows: [
        {
          manifest: kernelManifestOf(manifest),
          config: options.config ?? target.config ?? {},
        },
      ],
    },
    options.composition,
  );
  opened.composition.push(one);
  const leaf = await TestLeaf.join(one.pairSocket, {
    plugins,
    handles: options.tapHandles?.(handles) ?? handles,
    hold: options.hold,
    onProvide: counted.onProvide,
  });
  opened.leaves.push(leaf);
  return { one, leaf, residue: counted.residue, events, given };
}

/**
 * 對一顆 `contract: 'v2'` 的插件跑全部格子。
 *
 * @returns `ran` 與不合格的格子；`ran` 為真且 `failures` 為空才算全過。同一格可以報好幾條。
 */
export async function checkKernelConformance(
  target: KernelConformanceTarget,
  composition: CompositionOverride = {},
): Promise<KernelConformanceResult> {
  const failures: KernelConformanceFailure[] = [];
  const fail = (check: KernelConformanceCheck, message: string): void => {
    failures.push({ check, message: `列 ${target.row}：${message}` });
  };

  let manifest: Manifest;
  try {
    manifest = validateManifest(target.manifest, target.row);
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    fail('manifest', error.message);
    return { ran: false, failures };
  }
  if (contractOf(manifest) !== 'v2') {
    fail(
      'contract',
      `manifest 的 contract 是 ${contractOf(manifest)}，不是 'v2'：新套件不跑，它走舊的 checkConformance`,
    );
    return { ran: false, failures };
  }
  if (BIN === undefined) throw new Error('NEXUS_COMPOSITION_BIN 沒設：新套件要真的組合行程');

  if (target.plugin.config !== manifest.config) {
    fail('manifest', '葉子收的 config 不是 manifest.config 同一個物件：schema 不能有第二份');
  }
  if (!isDeepStrictEqual(target.plugin.subscribes ?? [], manifest.subscribes ?? [])) {
    fail('manifest', '葉子收的 subscribes 跟 manifest.subscribes 不一樣');
  }
  for (const problem of configFormProblems(manifest.id, manifest.config)) {
    fail('config-form', problem);
  }

  const consumed = manifest.consumes.map((consume) => consume.token);
  const hosted: { readonly name: string; readonly version: string }[] = [];
  for (const { token, range } of manifest.consumes) {
    const lowest = versionIntervals(range)?.[0]?.[0];
    if (lowest === undefined) {
      fail('manifest', `consumes 的 ${token} 寫的範圍 ${range} 什麼版本都不收`);
      return { ran: false, failures };
    }
    hosted.push({ name: token, version: lowest.join('.') });
  }
  const opened = { composition: [] as Composition[], leaves: [] as TestLeaf[] };
  const guard = (check: KernelConformanceCheck, run: () => Promise<void>) =>
    run().catch((error: unknown) => {
      fail(check, error instanceof Error ? error.message : String(error));
    });

  try {
    await guard('unload', async () => {
      const m = await mount(target, manifest, { host: hosted, composition }, opened);
      const before = m.residue();
      await until(
        '葉子報 applied 或 failed',
        () => m.leaf.sent.some((body) => body.outcome !== 'disposed'),
        () => `${m.one.log()}\n${m.leaf.logs.join('\n')}`,
      );
      const failed = m.leaf.sent.find((body) => body.outcome === 'failed');
      if (failed !== undefined) {
        fail('unload', `掛不上來：${failed.message ?? '(沒有訊息)'}`);
        return;
      }
      await until(
        '內核判這一列起來了',
        () => ownRowReached(m.one.log(), manifest.id, 'Active'),
        () => m.one.log(),
      );

      const subscribes = (manifest.subscribes?.length ?? 0) > 0 ? ['events'] : [];
      const wanted = [...consumed, 'log', ...subscribes].sort();
      if (JSON.stringify(m.given[0]) !== JSON.stringify(wanted)) {
        fail(
          'handles',
          `apply 拿到的 handle 是 [${(m.given[0] ?? []).join('、')}]，要正好是 consumes 加 log（有訂閱的再加 events）：[${wanted.join('、')}]`,
        );
      }

      const during = m.residue();
      if (during <= before) {
        fail(
          'unload',
          `掛上之後活資源沒有變多（${String(before)} → ${String(during)}），量不到卸載`,
        );
        return;
      }
      m.one.closeStdin();
      await until(
        '葉子的 disposed 被收下',
        () => m.leaf.sent.some((body) => body.outcome === 'disposed'),
        () => `${m.one.log()}\n${m.leaf.logs.join('\n')}`,
      );
      if (!m.events.includes('abort')) fail('unload', '卸載時沒有 abort signal');
      const after = m.residue();
      if (after !== before)
        fail('unload', `卸載後活資源是 ${String(after)}，掛載前是 ${String(before)}`);
      const code = await m.one.exitCode();
      if (code !== 0) fail('unload', `組合行程結束碼是 ${String(code)}，要 0`);
    });

    await guard('config', async () => {
      const m = await mount(
        target,
        manifest,
        { host: hosted, composition, config: { ...(target.config ?? {}), __不認得的鍵__: 1 } },
        opened,
      );
      await until(
        '那一列報 failed',
        () => m.leaf.sent.some((body) => body.outcome === 'failed'),
        () => `${m.one.log()}\n${m.leaf.logs.join('\n')}`,
      );
      if (m.events.includes('apply')) fail('config', '設定不合 schema，apply 卻被呼叫了');
      if (m.residue() !== 0)
        fail('config', `設定不合 schema，卻留下 ${String(m.residue())} 份登記`);
    });

    await guard('hooks-schema', async () => {
      let recorder!: HookRecorder;
      let fixtures: HookFixtures = {};
      const m = await mount(
        {
          ...target,
          bindings: () => {
            const bindings = target.bindings();
            fixtures = bindings;
            return bindings;
          },
        },
        manifest,
        {
          host: hosted,
          composition,
          tapHandles: (handles) => (recorder = recordHooks(handles)).handles,
        },
        opened,
      );
      await until(
        '葉子報 applied 或 failed',
        () => m.leaf.sent.length > 0,
        () => `${m.one.log()}\n${m.leaf.logs.join('\n')}`,
      );
      const failed = m.leaf.sent.find((body) => body.outcome === 'failed');
      if (failed !== undefined) {
        fail('hooks-schema', `掛不上來，量不到 hook：${failed.message ?? '(沒有訊息)'}`);
        return;
      }
      for (const problem of await recorder.verify(manifest, fixtures)) {
        fail('hooks-schema', problem);
      }
    });

    if (consumed.length > 0) {
      await guard('missing', async () => {
        const m = await mount(target, manifest, { host: [], composition }, opened);
        await until(
          '葉子握手成功',
          () => /葉子握手成功/.test(m.one.log()),
          () => m.one.log(),
        );
        await pause(1_500);
        if (m.events.length > 0)
          fail('missing', `缺提供者卻呼叫了 apply（${m.events.join('、')}）`);
        if (
          ownRowReached(m.one.log(), manifest.id, 'Active', 'Failed') ||
          ownRowApplyFailed(m.one.log(), manifest.id)
        ) {
          fail('missing', `缺提供者時內核判了 Active 或 Failed：${m.one.log()}`);
        }
        if (m.leaf.sent.length > 0) fail('missing', '缺提供者卻有回報');
        if (m.residue() !== 0) fail('missing', `缺提供者卻留下 ${String(m.residue())} 份登記`);
        if (m.one.exited) fail('missing', '缺提供者讓組合行程結束了');
      });
    }

    await guard('stale', async () => {
      const one = await Composition.start(
        {
          host: hosted,
          rows: [{ manifest: kernelManifestOf(manifest), config: target.config ?? {} }],
        },
        composition,
      );
      opened.composition.push(one);
      const make = async (): Promise<{ leaf: TestLeaf; residue: () => number }> => {
        const bindings = target.bindings();
        const counted = countProvidedWhenNothingConsumed(manifest, bindings.residue);
        const leaf = await TestLeaf.join(one.pairSocket, {
          plugins: { [manifest.id]: target.plugin },
          handles: { log: () => ({ info: () => undefined }), ...bindings.handles },
          onProvide: counted.onProvide,
          hold: true,
        });
        opened.leaves.push(leaf);
        return { leaf, residue: counted.residue };
      };
      const first = await make();
      await until(
        '第一個葉子收到 apply',
        () => first.leaf.held.length === 1,
        () => `${one.log()}\n${first.leaf.logs.join('\n')}`,
      );
      const old = first.leaf.held[0];
      if (old === undefined) throw new Error('沒有扣到回報');
      first.leaf.close();
      await until(
        '內核看到橋斷了、換世代',
        () => /葉子斷線，換到世代/.test(one.log()),
        () => one.log(),
      );
      one.announceLeaf();
      const second = await make();
      await until(
        '第二個葉子收到 apply',
        () => second.leaf.held.length === 1,
        () => `${one.log()}\n${second.leaf.logs.join('\n')}`,
      );
      const current = second.leaf.held[0];
      if (current === undefined) throw new Error('沒有扣到回報');
      if (current.outcome === 'failed') {
        fail('stale', `新世代掛不上來：${current.message ?? '(沒有訊息)'}`);
        return;
      }
      if (current.era <= old.era)
        fail('stale', `新世代 ${String(current.era)} 沒有大於舊世代 ${String(old.era)}`);
      await second.leaf.resend({ ...old, outcome: 'failed', message: '舊世代的回報' });
      await second.leaf.release();
      await until(
        '內核判這一列起來了',
        () => ownRowReached(one.log(), manifest.id, 'Active'),
        () => one.log(),
      );
      if (ownRowReached(one.log(), manifest.id, 'Failed')) {
        fail('stale', '舊世代的 failed 被內核收下了');
      }
      if (second.residue() === 0) fail('stale', '新世代起來之後沒有登記，量不到');
    });

    await guard('stale-pointers', async () => {
      const m = await mount(target, manifest, { host: hosted, composition }, opened);
      await until(
        '葉子報 applied 或 failed',
        () => m.leaf.sent.length > 0,
        () => `${m.one.log()}\n${m.leaf.logs.join('\n')}`,
      );
      if (m.leaf.sent.some((body) => body.outcome === 'failed')) {
        fail('stale-pointers', '掛不上來，量不到換世代');
        return;
      }
      await until(
        '內核判這一列起來了',
        () => ownRowReached(m.one.log(), manifest.id, 'Active'),
        () => m.one.log(),
      );
      m.leaf.close();
      const report = /換世代檢查：查 (\d+) 列，指向舊世代 (\d+) 個：(.*)/;
      await until(
        '內核報換世代檢查',
        () => report.test(m.one.log()),
        () => m.one.log(),
      );
      const [, rows, stale, detail] = report.exec(m.one.log()) ?? [];
      if (Number(rows) < 1) fail('stale-pointers', '換世代檢查沒有查到任何一列');
      if (Number(stale) !== 0) {
        fail('stale-pointers', `換世代後還有 ${String(stale)} 個指向舊世代：${String(detail)}`);
      }
    });
  } finally {
    for (const leaf of opened.leaves) leaf.close();
    for (const one of opened.composition) await one.stop();
  }
  return { ran: true, failures };
}
