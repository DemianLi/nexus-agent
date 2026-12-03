import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import * as skills from './index.js';
import { DEFAULT_SKILLS_SOURCE } from './index.js';

/**
 * 薄測試：設定的形狀、manifest、登記進去的東西與相依關係。一致性在 `harness/apps/harness` 的
 * `kernel-conformance.integration.batch3b.test.ts`（真的內核）。
 *
 * skill **真的有沒有進到 prompt**、以及「看得到讀不到」那條，驗收在組裝點（`harness/apps/harness` 的 `skills.test.ts`）——那裡看的是
 * 模型收到的 system prompt 與工具回傳，這裡看的是登記處的內容。兩件事。樹上那一列怎麼折進 thread 在
 * `harness/apps/harness` 的 `skills-on-tree.test.ts`。
 */
describe('設定', () => {
  it('省略 sources 時用慣例路徑；多來源照給的順序', () => {
    expect(skills.Config.parse({})).toEqual({ sources: [DEFAULT_SKILLS_SOURCE] });
    expect(skills.Config.parse({ sources: ['/a/', '/b/'] })).toEqual({ sources: ['/a/', '/b/'] });
  });

  // 空清單與沒掛 plugin 在 fold 之後完全同形，所以差別必須在載入時就吵出來。
  it('空的 sources 讓載入失敗，不會靜默變成「沒有 skill」', () => {
    expect(() => skills.Config.parse({ sources: [] })).toThrow('空的來源清單');
  });

  it('未知欄位拒收（登記的偏離）', () => {
    expect(() => skills.Config.parse({ source: ['/skills/'] })).toThrow(/source\b/);
  });
});

function mount(config: unknown, signal: AbortSignal = new AbortController().signal): string[] {
  const added: string[] = [];
  skills.apply(
    {
      skillSources: {
        addSource: (path) => {
          added.push(path);
          return () => undefined;
        },
      },
      log: { info: () => undefined },
    },
    skills.Config.parse(config),
    signal,
  );
  return added;
}

describe('樹上這一列（#1446、#3517）', () => {
  it('manifest 標 v2，只宣告 skillSources（^1.0.0）；沒有 default 匯出', () => {
    expect(skills.manifest.contract).toBe('v2');
    expect(skills.manifest.consumes).toEqual([{ token: 'skillSources', range: '^1.0.0' }]);
    expect(skills.manifest.provides).toEqual([]);
    expect('default' in skills).toBe(false);
  });

  it('掛上之後登記的是設定的來源，依序', () => {
    expect(mount({ sources: ['/skills/內建/', '/skills/專案/'] })).toEqual([
      '/skills/內建/',
      '/skills/專案/',
    ]);
  });

  it('掛的時候 signal 已經 abort：什麼都不登記', () => {
    const controller = new AbortController();
    controller.abort();
    expect(mount({}, controller.signal)).toEqual([]);
  });
});

describe('相依關係', () => {
  it('src 不 import @nexus/core；相依只有 SDK、cordis（peer，歸 #3415）、@nexus/skills（`/名字` 那一列另加 agent-loop 與 fs），沒有 default 匯出', () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(read('./index.ts')).not.toMatch(/from '@nexus\/core'/u);
    expect(read('./invocation.ts')).not.toMatch(/from '@nexus\/core'/u);
    expect('default' in skills).toBe(false);
    const pkg = JSON.parse(read('../package.json')) as {
      dependencies?: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['zod']);
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual(
      ['@nexus/agent-loop', '@nexus/cordis', '@nexus/fs', '@nexus/sdk', '@nexus/skills'].sort(),
    );
  });
});
