/**
 * 薄測試：`/名字` 那一列的 manifest、登記與手勢。一致性在 `harness/apps/harness` 的
 * `kernel-conformance.integration.batch3b.test.ts`（真的內核）。listener 本身（真的訊息、真的 backend、樹上的落點、日誌的來源）在
 * `harness/apps/harness/src/skill-invocation-on-tree.test.ts`：這個套件不相依 `@langchain/core`，造不出真的訊息。
 */

import { describe, expect, it } from 'vitest';

import * as invocation from './invocation.js';
import { SKILL_GESTURE, SKILL_INVOCATION_LISTENER_NAME } from './invocation.js';

function mount(signal: AbortSignal): string[] {
  const registered: string[] = [];
  invocation.apply(
    {
      agentLoop: {
        preStep: (name) => {
          registered.push(name);
          return () => undefined;
        },
      },
      fs: { forCall: () => ({ kind: 'not-attached' }) },
      log: { info: () => undefined },
    },
    invocation.Config.parse({}),
    signal,
  );
  return registered;
}

describe('樹上這一列（#1574、#3517）', () => {
  it('掛上登記一位 preStep listener', () => {
    expect(mount(new AbortController().signal)).toEqual([SKILL_INVOCATION_LISTENER_NAME]);
  });

  it('掛的時候 signal 已經 abort：什麼都不登記', () => {
    const controller = new AbortController();
    controller.abort();
    expect(mount(controller.signal)).toEqual([]);
  });

  it('manifest 標 v2，宣告兩個必要依賴：agentLoop（^1.4.0，要帶 source、讀 contextWindow）、fs（^2.2.0，來源讀把手）；設定只有上限兩格、沒有 default 匯出', () => {
    expect(invocation.manifest.contract).toBe('v2');
    expect(invocation.manifest.consumes).toEqual([
      { token: 'agentLoop', range: '^1.4.0' },
      { token: 'fs', range: '^2.2.0' },
    ]);
    expect(invocation.manifest.provides).toEqual([]);
    expect(() => invocation.Config.parse({ sources: ['/skills/'] })).toThrow(/sources/);
    expect(invocation.Config.parse({})).toEqual({ maxBytes: 65536, contextFraction: 0.1 });
    for (const bad of [{ maxBytes: 0 }, { contextFraction: 0 }, { contextFraction: 1.5 }]) {
      expect(invocation.Config.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect('default' in invocation).toBe(false);
    expect(SKILL_INVOCATION_LISTENER_NAME).toBe('SkillInvocationMiddleware');
  });
});

describe('手勢：SKILL_GESTURE 認哪些寫法', () => {
  const names = (text: string) => [...text.matchAll(SKILL_GESTURE)].map((match) => match[2]);

  it('行首、行尾、前後空白才算；名字是小寫英數以 - 連接', () => {
    expect(names('/deploy')).toEqual(['deploy']);
    expect(names('請 /deploy 一下\n/release-notes')).toEqual(['deploy', 'release-notes']);
  });

  it('路徑、分數、帶子路徑、大寫、結尾連字號都不算', () => {
    expect(names('跑 /usr/bin/env 看看')).toEqual([]);
    expect(names('5/8 開會')).toEqual([]);
    expect(names('/deploy/x')).toEqual([]);
    expect(names('/Deploy')).toEqual([]);
    expect(names('/deploy-')).toEqual([]);
    expect(names('a/deploy')).toEqual([]);
  });
});
