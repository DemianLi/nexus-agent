/**
 * 背景子代理被 MCP server 反問：背後沒有人，一律回絕。
 *
 * 走產品的線：真的組裝、真的 `createWireHandler`、新協議 stdio server、假模型。背景子代理收到 `decline`，工具照常回傳，
 * 子代理繼續做完、主對話被叫醒，不會停在一顆沒人會答的中斷上。
 */

import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { createHostServicesPlugin } from '@nexus/core';
import type { PluginEntry, SessionEvent, SessionRegistry } from '@nexus/core';
import { beforeEach, expect, it } from 'vitest';
import { createNexusAgent } from './agent-factory.js';
import { mcpRows, stdioConnection } from './mcp-rows.fixture.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { shippedPlugins, until, wireHandlerOver, wireClientOver } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SERVER = fileURLToPath(
  new URL('../../../packages/nexus-plugin-mcp/src/modern-stdio-server.ts', import.meta.url),
);
const shipped = await shippedPlugins();

let dir: string;
beforeEach(async () => {
  dir = temps.tempDir('nexus-bg-elicit-');
});

const poll = (predicate: () => boolean) => until(predicate, 20_000);

it('背景子代理的工具被反問：系統回絕、工具照常回傳、子代理做完，日誌記代答', async () => {
  const worker: PluginEntry = {
    plugin: {
      name: 'worker-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          systemPrompt: '你是 worker。',
          model: new ScriptedChatModel({
            turns: [
              { content: '', toolCalls: [{ name: 'mcp__srv__ask_form', id: 'bg-ask', args: {} }] },
              { content: '做完，表單被拒絕了' },
            ],
          }) as never,
        });
      },
    },
  };
  const built = await createNexusAgent({
    model: new ScriptedChatModel({
      turns: [
        {
          content: '委派。',
          toolCalls: [
            {
              name: 'subagent',
              id: 'root-call',
              args: { description: '幹活', subagent_type: 'worker', run_in_background: true },
            },
          ],
        },
        { content: '根收尾' },
        { content: '收到' },
        { content: '也收到' },
      ],
    }),
    checkpointer: new MemorySaver(),
    plugins: [
      createHostServicesPlugin({ channel: { kind: 'human' } }, 'bg-elicit-channel'),
      ...shipped,
      worker,
      ...(await mcpRows({
        serverName: 'srv',
        // 量的不是核准：這台的工具都不問（沒寫 approval 就整台都問）。
        approval: { default: 'allow' },
        connection: stdioConnection(SERVER),
      })),
    ],
    backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
    backgroundSubagents: {},
  });
  let sessions: SessionRegistry | undefined;
  const handler = wireHandlerOver(built, {
    onSessions: (registry) => (sessions = registry),
    stepInbox: built.stepInbox,
  });
  const client = wireClientOver(handler, 'http://bg-elicit.test');
  const events = await client.openEvents('bg-elicit-thread');
  const draining = (async () => {
    for (;;) {
      const next = await events.next();
      if (next.done === true) return;
    }
  })();
  const childLogs = (): (readonly SessionEvent[])[] =>
    sessions
      ?.list()
      .filter((entry) => entry.address.kind === 'subagent')
      .map((entry) => entry.log.events) ?? [];
  try {
    await client.runStart('bg-elicit-thread', '幫我查');
    const child = (): readonly SessionEvent[] =>
      childLogs().find((log) => log.some((event) => event.type === 'interrupt/system-answered')) ??
      [];
    await poll(() => child().some((event) => event.type === 'tool/result'));
    expect(
      child()
        .filter((event) => event.type === 'interrupt/system-answered')
        .map((event) => event.data),
    ).toMatchObject([{ reason: 'subagent', keys: ['profile'] }]);
    // 工具照常回傳：server 收到的是 decline，不是工具錯誤。
    const results = child().filter((event) => event.type === 'tool/result');
    expect(JSON.stringify(results.map((event) => event.data))).toContain('profile=decline');
    expect(results.every((event) => (event.data as { isError?: boolean }).isError !== true)).toBe(
      true,
    );
    // 子代理做完，主對話被叫醒（背景子代理沒有因此卡在中斷上）。
    const rootLog = (): readonly SessionEvent[] =>
      sessions?.list().find((e) => e.address.kind === 'root')?.log.events ?? [];
    await poll(() =>
      rootLog().some(
        (event) => event.type === 'turn/start' && event.data.kind === 'subagent-settled',
      ),
    );
    // 被叫醒的那一輪收完才關線。
    await poll(
      () =>
        rootLog().filter((event) => event.type === 'turn/start').length ===
        rootLog().filter((event) => event.type === 'turn/end').length,
    );
  } finally {
    await handler.close();
    await draining.catch(() => undefined);
  }
}, 60_000);
