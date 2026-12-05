import { readFileSync } from 'node:fs';

import {
  foldTurn,
  initialTurnFold,
  ProjectionDetailError,
  turnTransitions,
  turnView,
} from '@nexus/core';
import { describe, expect, it } from 'vitest';

import * as definition from './index.js';
import { PROJECTIONS_CONTRACT_VERSION, projectionsToken } from './index.js';

describe('@nexus/projections 的定義', () => {
  it('token 名是 projections，契約版本是 semver 常數', () => {
    expect(projectionsToken).toEqual({
      name: 'projections',
      version: PROJECTIONS_CONTRACT_VERSION,
    });
    expect(PROJECTIONS_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('轉出 isLogicalTurnStart 與 ProjectionDetailError（執行期的值），型別由 @nexus/core 單向轉出', () => {
    expect(typeof definition.isLogicalTurnStart).toBe('function');
    // 同一個類別（instanceof 才成立），不是複製。
    expect(definition.ProjectionDetailError).toBe(ProjectionDetailError);
  });

  it('轉出輪的 fold 四個值（#3367：token-meter 與 trajectory 讀它，不自己推導輪界），是 @nexus/core 的同一個參照', () => {
    expect(definition.foldTurn).toBe(foldTurn);
    expect(definition.initialTurnFold).toBe(initialTurnFold);
    expect(definition.turnTransitions).toBe(turnTransitions);
    expect(definition.turnView).toBe(turnView);
  });
});

describe('相依關係（#1421 Q2 (a)、PM 決策 3）', () => {
  it('相依只有 SDK、cordis 與 core；core 放 peer，devDependencies 留 workspace 版本', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    const peers = ['@nexus/cordis', '@nexus/core', '@nexus/sdk'].sort();
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual(peers);
    for (const name of peers) expect(pkg.devDependencies[name]).toBe('workspace:*');
  });
});
