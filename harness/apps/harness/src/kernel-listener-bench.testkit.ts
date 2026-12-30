import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { SessionRegistry } from '@nexus/core';
import type { NexusPlugin } from '@nexus/core';

import type { AssemblyRoot } from './assembly-host.js';
import type { NexusAssembly } from './cordis-root.js';
import { shippedPlugins, withScriptedModel } from './fixtures.js';
import { trail } from './kernel-events.fixture.js';
import { toAgentInvocation } from './messages.js';
import type { LoadedPluginConfig } from './plugin-config.js';

/** 轉匯出 `target` 的一顆檔案插件：讀清單時先讀它旁邊的 package.json，寫壞就是模組載不進來。 */
export function filePlugin(dir: string, target: string) {
  const manifestFile = join(dir, 'package.json');
  const intact = JSON.stringify({ name: 'file-plugin', version: '0.1.0', type: 'module' });
  writeFileSync(join(dir, 'plugin.mjs'), `export * from ${JSON.stringify(target)};\n`, {
    mode: 0o600,
  });
  writeFileSync(manifestFile, intact, { mode: 0o600 });
  return {
    module: pathToFileURL(join(dir, 'plugin.mjs')).href,
    breakIt: () => writeFileSync(manifestFile, '{ "name":'),
    repair: () => writeFileSync(manifestFile, intact),
  };
}

/** 照一份清單開對話；每一輪叫一次 `tool`。 */
export function conversations(root: AssemblyRoot, tool: string) {
  let assembly: NexusAssembly | undefined;
  let opened = 0;
  /** `before` 排在清單的列前面折進對話，拿來把組裝停在一半。 */
  return async (loaded: LoadedPluginConfig, before: readonly NexusPlugin[] = []) => {
    assembly ??= await root.boot('serve', { plugins: loaded.plugins });
    const threadId = `thread-${String((opened += 1))}`;
    const turns = Array.from({ length: 6 }, () => [
      { content: '叫探針', toolCalls: [{ name: tool, args: { veto: false } }] },
      { content: '完成' },
    ]).flat();
    const built = await assembly.create(
      { live: false },
      {
        plugins: withScriptedModel(
          [...(await shippedPlugins()), ...before.map((plugin) => ({ plugin })), ...loaded.plugins],
          turns,
        ),
      },
    );
    const attachment = built.attachSessions(new SessionRegistry(threadId));
    const say = async () => {
      trail.length = 0;
      const state = await built.agent.invoke(toAgentInvocation('叫一次'), {
        configurable: { thread_id: threadId },
      });
      const tools = state.messages.filter((message) => message.getType() === 'tool');
      return { trail: [...trail], result: String(tools.at(-1)?.content) };
    };
    return {
      say,
      /** 跑一輪，回這一輪留下的足跡。 */
      turn: async (): Promise<string[]> => (await say()).trail,
      async close() {
        await attachment.detach();
        await built.dispose();
      },
    };
  };
}

/** 開一條對話，停在清單的列折進去之前。 @returns 接著組完。 */
export async function openHalfway(
  open: ReturnType<typeof conversations>,
  loaded: LoadedPluginConfig,
) {
  let arrive!: () => void;
  let proceed!: () => void;
  const reached = new Promise<void>((done) => (arrive = done));
  const gate = new Promise<void>((done) => (proceed = done));
  const opening = open(loaded, [
    {
      name: 'halfway-stop',
      async apply() {
        arrive();
        await gate;
      },
    },
  ]);
  await Promise.race([reached, opening]);
  return () => {
    proceed();
    return opening;
  };
}
