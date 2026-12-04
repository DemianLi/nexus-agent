import { readFileSync } from 'node:fs';

import { contractOf, validateManifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import type { NexusTool, ToolExec } from '@nexus/tools';

import * as echo from './index.js';
import { createEchoTool, DEFAULT_ECHO_PREFIX, ECHO_TOOL_NAME, echoConfigSchema } from './index.js';

const exec: ToolExec = {
  callId: 'c1',
  threadId: undefined,
  agent: undefined,
  signal: undefined,
  concludeTurn: () => {},
  deferContext: () => {},
  interrupt: () => Promise.resolve(undefined),
};

/**
 * 這個套件的驗收分三塊：工具本身、一致性套件（G）、相依關係。
 *
 * 組裝點那一側（一份清單 fold 出的 agent 真的呼叫得到這個工具、設定一改下一條 thread 看到新值）在
 * `harness/apps/harness` 的 `echo-on-tree.test.ts`；這裡不重跑。
 */
describe('echo 工具', () => {
  it('回聲帶上前綴', async () => {
    await expect(createEchoTool('聽到了').execute({ message: '嗨' }, exec)).resolves.toEqual({
      ok: true,
      content: '聽到了：嗨',
    });
  });

  it('不給前綴就用 schema 的預設值', async () => {
    await expect(createEchoTool().execute({ message: '嗨' }, exec)).resolves.toEqual({
      ok: true,
      content: `${DEFAULT_ECHO_PREFIX}：嗨`,
    });
    expect(createEchoTool().name).toBe(ECHO_TOOL_NAME);
  });

  it('參數 schema 是 JSON（模型可以送的形狀：多帶的鍵收下丟掉，所以不寫 additionalProperties）', () => {
    expect(createEchoTool().parameters).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { message: { type: 'string', description: 'The message.' } },
      required: ['message'],
    });
  });

  it('設定：預設值寫在 schema、未知欄位拒收（登記的偏離）', () => {
    expect(echo.manifest.config.parse({})).toEqual({ prefix: DEFAULT_ECHO_PREFIX });
    expect(echo.manifest.config.parse({ prefix: '甲' })).toEqual({ prefix: '甲' });
    expect(() => echo.manifest.config.parse({ prefixx: '甲' })).toThrow(/prefixx/);
    expect(() => echo.manifest.config.parse({ prefix: 7 })).toThrow(/prefix/);
  });
});

describe('新契約（v2）：manifest 與 apply', () => {
  it('manifest 通過驗證、contract 是 v2、設定 schema 就是 manifest.config', () => {
    expect(contractOf(validateManifest(echo.manifest, 'echo'))).toBe('v2');
    expect(echo.manifest.consumes.map((consume) => [consume.token, consume.range])).toEqual([
      ['tools', '^2.0.0'],
    ]);
    expect(echo.manifest.config).toBe(echoConfigSchema);
  });

  it('掛上：把一個叫 echo 的工具交給 tools handle，帶設定的前綴；不寫日誌（出貨的啟動輸出照舊）', async () => {
    const registered: NexusTool[] = [];
    const logs: string[] = [];
    await echo.apply(
      {
        tools: { register: (tool) => registered.push(tool) },
        log: { info: (message) => logs.push(message) },
      },
      { prefix: '甲' },
      new AbortController().signal,
    );
    expect(registered.map((tool) => tool.name)).toEqual([ECHO_TOOL_NAME]);
    await expect(registered[0]?.execute({ message: '嗨' }, exec)).resolves.toEqual({
      ok: true,
      content: '甲：嗨',
    });
    expect(logs).toEqual([]);
  });

  it('signal 已經 abort：什麼都不登記', async () => {
    const registered: NexusTool[] = [];
    const controller = new AbortController();
    controller.abort();
    await echo.apply(
      { tools: { register: (tool) => registered.push(tool) }, log: { info: () => undefined } },
      { prefix: '甲' },
      controller.signal,
    );
    expect(registered).toEqual([]);
  });
});

describe('相依關係（#30）', () => {
  it('不相依 @nexus/core 與 @nexus/harness：外部插件只看見 SDK 與服務定義；框架與規範套件走 peer', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const all = Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.devDependencies,
    });
    expect(all).not.toContain('@nexus/core');
    expect(all).not.toContain('@nexus/harness');
    expect(all.filter((name) => name.startsWith('@nexus/cordis'))).toEqual([]);
    // 宿主給的套件放 peerDependencies（同一份 `@nexus/sdk` 才有 ContractError 的 instanceof），開發時由 devDependencies 補上 workspace 版本；自己才用的第三方留在 dependencies。
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['zod']);
    const peers = ['@nexus/sdk', '@nexus/tools'];
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual(peers);
    for (const name of peers) expect(pkg.devDependencies[name]).toBe('workspace:*');
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in echo).toBe(false);
  });
});
