import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { COMMANDS_CONTRACT_VERSION, commandsToken } from './index.js';

describe('@nexus/commands 的定義', () => {
  it('token 名是 commands，契約版本是 semver 常數', () => {
    expect(commandsToken).toEqual({ name: 'commands', version: COMMANDS_CONTRACT_VERSION });
    expect(COMMANDS_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('1.1.0 加了選填的 runWhileBusy（minor）：舊的 1.0.0 消費者範圍仍然相容', () => {
    expect(COMMANDS_CONTRACT_VERSION).toBe('1.2.0');
  });
});

describe('相依關係', () => {
  it('core 放 peer、devDependencies 留 workspace 版本；主入口只轉出型別，不帶 core 的執行期值', () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
    // 主入口對 core 只有 `import type`／`export type`：消費者載入定義套件不會拖進整個 core 的執行期。
    expect(read('./index.ts')).not.toMatch(/^(import|export) \{[^}]*\} from '@nexus\/core'/mu);
    expect(read('./provider.ts')).toMatch(/normalizeCommandDefinition/u);
    const pkg = JSON.parse(read('../package.json')) as {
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
