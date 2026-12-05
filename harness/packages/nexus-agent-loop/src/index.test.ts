import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { AGENT_LOOP_CONTRACT_VERSION, agentLoopToken } from './index.js';

describe('@nexus/agent-loop 的定義', () => {
  it('token 名是 agentLoop，契約版本是 semver 常數', () => {
    expect(agentLoopToken).toEqual({ name: 'agentLoop', version: AGENT_LOOP_CONTRACT_VERSION });
    expect(AGENT_LOOP_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('相依關係', () => {
  it('兩個入口都不 import @nexus/core（定義與提供者都不依賴核心）；建 middleware 的程式在宿主', () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(read('./index.ts')).not.toMatch(/from '@nexus\/core'/u);
    expect(read('./provider.ts')).not.toMatch(/from '@nexus\/core'/u);
    // 建 middleware 要 langchain 的 `createMiddleware`：不在這個套件裡。
    expect(read('./index.ts')).not.toMatch(/from 'langchain'/u);
    expect(read('./provider.ts')).not.toMatch(/from 'langchain'/u);
    const pkg = JSON.parse(read('../package.json')) as {
      dependencies?: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@langchain/core']);
    expect(Object.keys(pkg.peerDependencies)).toEqual(['@nexus/sdk']);
  });
});
