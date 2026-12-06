/**
 * 模型實際綁到的工具清單裡沒有 `execute`，走**產品組裝**。
 *
 * 產品組裝是 `createCliAgent`（serve 每條 thread 也走它）。backend 在那裡選：有 `--workspace` 是
 * `ContainedFilesystemBackend`，沒有就交給 `agent-factory` 墊 `TextOnlyStateBackend`。`execute` 只有在 backend
 * 實作了 `SandboxBackendProtocol` 時才會被基座綁上，所以這兩條組裝裡它都不該出現。
 *
 * 樣板同 `sandbox-escalation.test.ts` 的「產品路徑」那條。
 */

import { SessionRegistry } from '@nexus/core';
import { beforeEach, describe, expect, it } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { shippedPlugins } from './fixtures.js';
import { toAgentInvocation } from './messages.js';
import type { ScriptedChatModel } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const shipped = await shippedPlugins();

let root: string;

beforeEach(async () => {
  root = temps.tempDir('nexus-execute-root-');
});

describe('產品組裝不綁 execute', () => {
  it.each([
    ['沒給 --workspace（墊 TextOnlyStateBackend）', undefined],
    ['給了 --workspace（ContainedFilesystemBackend）', true],
  ])('%s', async (_label, fenced) => {
    const assembled = await createCliAgent(
      { live: false, ...(fenced === true && { workspace: root }) },
      shipped,
      root,
    );
    const attachment = assembled.attachSessions(new SessionRegistry('execute-check'));
    try {
      await assembled.agent.invoke(toAgentInvocation('看一下。'), {
        configurable: { thread_id: 'execute-check' },
      });
      const names = (assembled.model as ScriptedChatModel).boundToolNames;
      // 前提：真的綁過工具。空清單也「不含」execute，那樣的綠什麼都不代表。
      expect(names).toContain('write_file');
      expect(names).not.toContain('execute');
    } finally {
      await attachment.detach();
      await assembled.dispose();
    }
  });
});
