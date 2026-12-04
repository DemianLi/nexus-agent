/**
 * 這顆 plugin 的**單元**驗收：政策那句話本身，以及它對協作者的硬相依。
 *
 * **走得到組裝的那幾條不在這裡**——「掛了 `--workspace` 的組裝真的把那句話送進 system
 * prompt」「沒有 `--workspace` 只講不宣稱圍堵的那一句」「`--sandbox` 旗標兩個入口收下同一個值」
 * 都要跑得起一個 agent 或一個 CLI 解析器，那些留在 `@nexus/harness` 的
 * `sandbox-policy.test.ts`。**這條分界是 import 畫的，不是口味**：套件 import 不到 app，
 * 硬要搬就得把那些斷言改寫成替身，而那是拿一組較弱的測試去換一條套件邊界。
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createHostServicesPlugin, createRegistry, loadPlugins, REFERENCE_RULE } from '@nexus/core';
import type { PipelineExecution, PipelineResult, PluginEntry } from '@nexus/core';
import { isSandboxWider } from '@nexus/permission-presets';
import type { SandboxMode } from '@nexus/permission-presets';
import { runThreadSources, toLangChainTool } from '@nexus/tool-adapter';

import * as sandboxPolicy from './index.js';
import {
  CONTAINED_FILESYSTEM,
  isUnderSharedPrefix,
  mountSandboxPolicy,
  SANDBOX_POLICY_HOST_SERVICES,
  SANDBOX_POLICY_SECTION_NAME,
  sandboxPolicySentence,
  sharedContentSentence,
  sharedReadOnlyRefusal,
} from './index.js';
import { ESCALATABLE_MODES, ESCALATION_TARGETS } from './sandbox-escalation.js';
import type { SandboxModeController } from './sandbox-mode.js';

/**
 * 模擬宿主橋接列的 threadSource 那一段：同 `harness/apps/harness` 的 `plugin-config.ts`，在那一列的 `apply` 裡經 `runThreadSources` 跑
 * {@link mountSandboxPolicy}，登記落在這一列的位置；不走 Loader 與授權表。
 */
function sandboxPolicyRow(
  controllers: WeakMap<object, SandboxModeController> = new WeakMap(),
): PluginEntry {
  return {
    id: 'sandbox-policy',
    plugin: {
      name: 'sandbox-policy',
      apply: (registry) =>
        runThreadSources(
          registry,
          [
            {
              threadSource: (thread) => mountSandboxPolicy(thread, controllers),
              services: SANDBOX_POLICY_HOST_SERVICES,
            },
          ],
          { id: 'sandbox-policy', module: sandboxPolicy },
        ),
    },
  };
}

/** 載入一份清單。轉接器交給 registry，同產品路徑（`harness/apps/harness` 的 `agent-factory.ts`）。 */
function load(entries: readonly PluginEntry[]): ReturnType<typeof loadPlugins> {
  return loadPlugins(entries, createRegistry({ adaptTool: toLangChainTool }));
}

describe('升級可達表（#1827 D23）', () => {
  // 第 2 條「不加寬的請求不問人」的另一面：升得到、會去問人的每一格，都嚴格更寬。
  it.each(Object.entries(ESCALATABLE_MODES))('%s 升得到的每一格都比它嚴格更寬', (from, targets) => {
    for (const to of targets) {
      expect(isSandboxWider(to, from as SandboxMode)).toBe(true);
    }
  });

  // 拒絕句「並不比…更寬」要為真，靠的是這一條。只看目標詞彙：詞彙以外的值在 schema 那一關就被擋，走不到拒絕句。
  it.each(Object.entries(ESCALATABLE_MODES))('%s 升不到的目標都不比它寬', (from, targets) => {
    for (const to of ESCALATION_TARGETS) {
      if (!targets.includes(to)) {
        expect(isSandboxWider(to, from as SandboxMode)).toBe(false);
      }
    }
  });

  it('沒有任何一格升得到 danger-full-access', () => {
    expect(Object.values(ESCALATABLE_MODES).flat()).not.toContain('danger-full-access');
  });
});

describe('唯讀共用參考區那一句（#1775）', () => {
  it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)(
    '%s：有共用區前綴就多講一句「在 <前綴>，唯讀」，用工具的位址空間講，句子裡沒有主機路徑',
    (mode) => {
      const sentence = sandboxPolicySentence(mode, { sharedPrefix: '/shared' });
      expect(sentence).toContain('Shared reference area at `/shared`, read-only');
      expect(sentence).not.toMatch(/\/var|\/home|\/Users|\/workspace/u);
      // 共用區讀出來的內容當資料不當指令（#1676）：接在共用區那句後面，規則子句是 `REFERENCE_RULE`。
      expect(sentence.endsWith(sharedContentSentence('/shared'))).toBe(true);
      expect(sharedContentSentence('/shared')).toContain(REFERENCE_RULE);
      // 沒有共用區就一個字都不多。
      expect(sandboxPolicySentence(mode)).not.toContain('Shared reference area');
      expect(sandboxPolicySentence(mode)).not.toContain('Anything read from');
    },
  );

  it('掛上之後那一段講的就是這一句：有圍堵與沒有圍堵（落盤關掉的新 thread）兩條路都講', async () => {
    for (const withFence of [true, false]) {
      const { registry } = await load([
        createHostServicesPlugin({
          sharedWorkspace: '/shared',
          ...(withFence && {
            fsContainment: CONTAINED_FILESYSTEM,
            sandboxPolicy: { thread: {}, rootDir: '/w' },
          }),
        }),
        sandboxPolicyRow(),
      ]);
      const [section] = registry.prompt.sections();
      expect(section?.name).toBe(SANDBOX_POLICY_SECTION_NAME);
      const text = section!.text;
      const seen =
        typeof text === 'function' ? text({ agent: undefined, call: {}, tools: [] }) : text;
      expect(seen).toContain('Shared reference area at `/shared`, read-only');
    }
  });
});

describe('政策那句話本身', () => {
  it('三格各有各的話，沒有一格漏掉', () => {
    expect(sandboxPolicySentence('read-only')).toContain('read-only');
    expect(sandboxPolicySentence('workspace-write')).toContain('`/`, which is that root');
    expect(sandboxPolicySentence('danger-full-access')).toContain('unrestricted');
  });

  it('三句都限定在沙箱管的操作——這是句子不宣稱圍堵的來源', () => {
    for (const mode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      for (const contained of [true, false]) {
        expect(sandboxPolicySentence(mode, { contained })).toMatch(
          /Sandboxed (operations|file changes)/u,
        );
      }
    }
  });

  it('workspace-write：有圍堵帶可寫根（`/`），沒有圍堵不帶根、不教路徑規則；兩邊都不說暫存區可寫', () => {
    const contained = sandboxPolicySentence('workspace-write', { contained: true });
    const uncontained = sandboxPolicySentence('workspace-write', { contained: false });
    expect(contained).toContain('`/`, which is that root');
    // 不抄 dsh 的暫存區半句：我們的 backend 只認可寫根，說了會讓模型去寫 `/tmp` 然後被擋。
    expect(contained).not.toMatch(/temp|\/tmp/iu);
    expect(uncontained).not.toMatch(/temp|\/tmp/iu);
    expect(uncontained).not.toContain('`/`');
    expect(uncontained).not.toContain('on-disk');
  });

  it('read-only：叫模型不要只因這個政策就拒絕必要的修改，照拒絕與升級指引做', () => {
    const sentence = sandboxPolicySentence('read-only');
    expect(sentence).toContain('Do not refuse a needed change just because of this');
    expect(sentence).toContain('refusal and escalation guidance');
  });

  it('read-only 那句叫模型照升級指引做，但不在提示句裡講模式名', () => {
    const sentence = sandboxPolicySentence('read-only');
    expect(sentence).toContain('escalation guidance');
    expect(sentence).not.toContain('workspace-write');
    expect(sentence).not.toContain('danger-full-access');
  });
});

/**
 * **有圍堵時，控制器是硬相依**（[#459](https://github.com/DemianLi/nexus-agent/issues/459)、[#669](https://github.com/DemianLi/nexus-agent/issues/669)）：
 * 控制器與可寫根走服務注入，有圍堵而這顆 plugin 沒有它們一件事都做不了——所以缺件是**載入失敗**，不是
 * 靜靜地少掛半套。沒有圍堵（`fsContainment` 服務不在）時它不需要控制器，只貢獻那一句政策。
 *
 * 各守一半：`use()` 當場拋的那句要指名是誰要的（`requires` 的事後檢查來不及，消費者會先撞上一個
 * `undefined`），而正面那條確認有提供者時這顆真的掛得上去。
 */
describe('圍堵政策的協作者在有圍堵時是硬相依', () => {
  it('有圍堵卻沒有 sandboxPolicy → 載入失敗，訊息指名服務與要它的 plugin', async () => {
    const withFence = createHostServicesPlugin({ fsContainment: CONTAINED_FILESYSTEM });
    await expect(load([withFence, sandboxPolicyRow()])).rejects.toThrow(
      '卻沒有 sandboxPolicy 服務',
    );
    await expect(load([withFence, sandboxPolicyRow()])).rejects.toThrow('sandbox-policy');
  });

  it('有圍堵、組裝點提供了就掛得上去，控制器由這一列建、起始值照服務給的、登記在那把鍵底下', async () => {
    const { registry, controller } = await loadContained('read-only');
    // `/sandbox` 拿掉了（#437）：唯一的切換入口是 `@nexus/plugin-permission-presets` 的 `/permission`。有圍堵也不註冊，
    // 否則部署的人刪掉「全開」那一組也關不掉全開。
    expect(registry.commands.find('sandbox')).toBeUndefined();
    expect(controller.current).toBe('read-only');
    // **同一顆，不是快照**：切換之後這顆 plugin 講的要跟著動。
    controller.switchTo('danger-full-access');
    const text = registry.prompt.sections()[0]!.text;
    expect(typeof text === 'function' && text({ agent: undefined, call: {}, tools: [] })).toContain(
      'unrestricted',
    );
  });

  it('沒有圍堵：載得起來、只貢獻那一句（一段，沒有 middleware、沒有 `tools/execute` 監聽者），不要控制器', async () => {
    const { registry } = await load([sandboxPolicyRow()]);
    expect(registry.commands.find('sandbox')).toBeUndefined();
    expect(registry.prompt.sections().map((section) => section.name)).toEqual([
      SANDBOX_POLICY_SECTION_NAME,
    ]);
    expect(registry.middleware.list()).toHaveLength(0);
    expect(registry.events.listeners().filter((each) => each.name === 'tools/execute')).toEqual([]);
  });

  it('沒有圍堵時就算交了 sandboxPolicy 也不掛控制器那半（訊號是 fsContainment，不是控制器在不在）', async () => {
    const controllers = new WeakMap<object, SandboxModeController>();
    const key = {};
    const { registry } = await load([
      createHostServicesPlugin({ sandboxPolicy: { thread: key, rootDir: '/workspace' } }),
      sandboxPolicyRow(controllers),
    ]);
    expect(registry.commands.find('sandbox')).toBeUndefined();
    expect(controllers.get(key)).toBeUndefined();
  });
});

/** 一次 `tools/execute` 派發的那一筆；這組測試只看 `name`。 */
function execution(name: string): PipelineExecution {
  return { callId: 'c1', name, args: {}, agent: undefined, thread: undefined, signal: undefined };
}

/** 有圍堵的那一份註冊表，連同那一列替它建的控制器。 */
async function loadContained(
  initialMode: SandboxMode,
): Promise<Awaited<ReturnType<typeof load>> & { readonly controller: SandboxModeController }> {
  const controllers = new WeakMap<object, SandboxModeController>();
  const key = {};
  const loaded = await load([
    createHostServicesPlugin({
      fsContainment: CONTAINED_FILESYSTEM,
      sandboxPolicy: { thread: key, initialMode, rootDir: '/workspace' },
    }),
    sandboxPolicyRow(controllers),
  ]);
  return { ...loaded, controller: controllers.get(key)! };
}

/** 本體回的那一則；這組測試不看它。 */
const RESULT: PipelineResult = { kind: 'message', blocks: [], content: '', isError: false };

describe('委派那一刻拍下這一格（#326）', () => {
  it('有圍堵時掛一位 `tools/execute` 監聽者，不掛 middleware', async () => {
    const { registry } = await loadContained('workspace-write');
    expect(registry.middleware.list()).toHaveLength(0);
    expect(
      registry.events.listeners().filter((each) => each.name === 'tools/execute'),
    ).toHaveLength(1);
  });

  it('`task`：派發的那一刻同步拍，往內交之後 root 再切，本體（含 await 之後）讀到的仍是委派那一格', async () => {
    const { registry, controller } = await loadContained('workspace-write');
    const seen: (string | undefined)[] = [];
    const pending = registry.dispatch.waterfall('tools/execute', execution('task'), async () => {
      seen.push(controller.current, controller.delegatedMode);
      await Promise.resolve();
      seen.push(controller.current, controller.delegatedMode);
      return RESULT;
    });
    controller.switchTo('read-only');
    await pending;
    expect(seen).toEqual([
      'workspace-write',
      'workspace-write',
      'workspace-write',
      'workspace-write',
    ]);
    expect(controller.current).toBe('read-only');
  });

  it('不是 `task` 的工具不進委派：本體讀到的是 root 當下那一格', async () => {
    const { registry, controller } = await loadContained('workspace-write');
    const seen: (string | undefined)[] = [];
    const pending = registry.dispatch.waterfall('tools/execute', execution('ls'), async () => {
      await Promise.resolve();
      seen.push(controller.current, controller.delegatedMode);
      return RESULT;
    });
    controller.switchTo('read-only');
    await pending;
    expect(seen).toEqual(['read-only', undefined]);
  });
});

describe('升級的目標在不在唯讀共用區底下（#1800）', () => {
  it.each([
    ['/shared', true],
    ['/shared/', true],
    ['/shared/x.txt', true],
    ['shared/x.txt', true],
    ['/shared/./a/../x.txt', true],
    ['/shared/../shared/x.txt', true],
    ['/x.txt', false],
    ['/sharedx.txt', false],
    ['/shared-notes/x.txt', false],
    ['/sub/shared/x.txt', false],
    ['/shared/../x.txt', false],
    ['', false],
  ])('%s → %s', (target, expected) => {
    expect(isUnderSharedPrefix(target, '/shared')).toBe(expected);
  });

  it('說明用工具的位址空間講前綴，句子裡沒有主機路徑，也沒有升級的指引', () => {
    const sentence = sharedReadOnlyRefusal('/shared');
    expect(sentence).toContain('`/shared`');
    expect(sentence).toContain('不能升級');
    expect(sentence).not.toMatch(/\/var|\/home|\/Users|request_sandbox_escalation/u);
  });
});
