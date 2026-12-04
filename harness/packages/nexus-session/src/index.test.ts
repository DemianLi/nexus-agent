import { readFileSync } from 'node:fs';

import * as core from '@nexus/core';
import { describe, expect, it } from 'vitest';

import * as session from './index.js';

describe('@nexus/session 是 @nexus/core 的單向轉出', () => {
  it('轉出的值與 core 是同一個參照（轉出，不是複製）', () => {
    expect(session.loggedContentBlocks).toBe(core.loggedContentBlocks);
    expect(session.loggedMessageId).toBe(core.loggedMessageId);
    expect(session.toolCallIds).toBe(core.toolCallIds);
    expect(session.REPEAT_REMINDER_MARKER).toBe(core.REPEAT_REMINDER_MARKER);
    // #1463：todo 的狀態集合也是 core 那一份（`TodoItem`／`TodoStatus` 是型別，沒有執行期值）。
    expect(session.TODO_STATUSES).toBe(core.TODO_STATUSES);
    // #1486：goal 的折疊讀 `turn/start` 與 `source` 用的兩個讀法。
    expect(session.currentTurnStart).toBe(core.currentTurnStart);
    // #1625：time-context 的兩支述詞。
    expect(session.isLogicalTurnStart).toBe(core.isLogicalTurnStart);
    expect(session.isModelVisibleEvent).toBe(core.isModelVisibleEvent);
    expect(session.sourceKwargs).toBe(core.sourceKwargs);
    // #3367：goal 與 time-context 讀輪的 fold，不自己推導輪界。
    expect(session.foldTurn).toBe(core.foldTurn);
    expect(session.initialTurnFold).toBe(core.initialTurnFold);
    expect(session.turnView).toBe(core.turnView);
    // sandbox-policy 續接時讀起始 mode；宿主直接從 core 拿同一支（#3468）。
    expect(session.recordedSandboxMode).toBe(core.recordedSandboxMode);
  });

  it('值只有這幾個：`@nexus/core` 單向轉出的那些（#1486 多 `currentTurnStart`、`sourceKwargs`，#3367 多輪 fold 的三個，#3468 多 `recordedSandboxMode`），加會話查找（#1463）與落盤確認（#1606）兩個接縫各自的 token 與契約版本', () => {
    expect(Object.keys(session).sort()).toEqual([
      'REPEAT_REMINDER_MARKER',
      'SESSION_DURABILITY_CONTRACT_VERSION',
      'SESSION_LOOKUP_CONTRACT_VERSION',
      'TODO_STATUSES',
      'currentTurnStart',
      'foldTurn',
      'initialTurnFold',
      'isLogicalTurnStart',
      'isModelVisibleEvent',
      'loggedContentBlocks',
      'loggedMessageId',
      'recordedSandboxMode',
      'sessionDurabilityToken',
      'sessionLookupToken',
      'sourceKwargs',
      'toolCallIds',
      'turnView',
    ]);
    expect(session.sessionLookupToken.name).toBe('sessionLookup');
    expect(session.SESSION_LOOKUP_CONTRACT_VERSION).toBe('1.1.0');
    expect(session.sessionDurabilityToken.name).toBe('sessionDurability');
    expect(session.SESSION_DURABILITY_CONTRACT_VERSION).toBe('1.0.0');
  });

  it('@nexus/core 只放 peerDependencies 與 devDependencies，不進 dependencies（不能讓安裝結果出現第二份 core）', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    // `@nexus/cordis` 與 `@nexus/sdk` 是會話查找接縫（`defineToken`、`ContractService`）要的，宿主給（#1463）。
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual([
      '@nexus/cordis',
      '@nexus/core',
      '@nexus/sdk',
    ]);
    expect(pkg.devDependencies['@nexus/core']).toBe('workspace:*');
  });
});
