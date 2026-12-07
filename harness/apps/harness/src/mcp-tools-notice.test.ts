/**
 * MCP 工具消失時告訴模型（[#3797](https://github.com/DemianLi/nexus-agent/issues/3797)）：真的 `loadDefaultPlugins`（帶樹）、真的
 * `createCliAgent`、真的接上會話日誌（`thread_id` 跟 `SessionRegistry` 的 id 一致，`forCall` 才查得到日誌），server 真的被殺到放棄重連。
 *
 * `mcp-on-tree.test.ts` 的組裝沒有讓兩個 id 對上，`forCall` 回 `not-attached`，那一檔的位元組對照組看不到這則通知；這一檔補它。
 * 「恢復」那一半（日誌推出上次告訴模型的狀態、翻轉才發）在 `nexus-plugin-mcp/src/tools-notice.test.ts`。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionRegistry } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, expect, it } from 'vitest';

import { createCordisRoot, entryApprovalChannel } from './cordis-root.js';
import { OPTIONAL_ROWS_PATCH, withScriptedModel } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { toAgentInvocation } from './messages.js';
import { loadDefaultPlugins } from './plugin-config.js';
import type { ScriptedChatModel } from './scripted-model.js';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

const SERVER = fileURLToPath(
  new URL('../../../packages/nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
);
const GONE_NOTICE = 'its tools are unavailable now.';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function pidsWith(marker: string): number[] {
  return execFileSync('ps', ['-Ao', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('等不到');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it(
  '放棄重連之後的下一輪：模型的請求帶一則「工具不可用」，日誌記一則 plugin 來源的訊息，再下一輪不重複',
  { timeout: 180_000 },
  async () => {
    const root = createCordisRoot({ channel: entryApprovalChannel(undefined), contained: true });
    cleanups.push(() => root.dispose());
    const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-notice-'));
    chmodSync(dir, 0o700);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const marker = `--nexus-mcp-notice=${dir}`;
    const turns = [
      {
        content: '',
        toolCalls: [{ name: 'mcp__srv__fetch_release_note', args: { topic: 'nexus' }, id: 'c1' }],
      },
      { content: '第一輪完。' },
      { content: '服務斷線。' },
      { content: '還是斷線。' },
    ];
    const config = {
      serverName: 'srv',
      reconnect: { initialDelayMs: 20, maxDelayMs: 50, maxAttempts: 3 },
      approval: { default: 'allow' },
      connection: {
        transport: 'stdio',
        command: process.execPath,
        args: ['--import', 'tsx', SERVER, marker],
        env: { FIXTURE_EXIT_IF_FILE: join(dir, 'down') },
      },
    };
    const overlay = join(dir, 'overlay.yml');
    writeFileSync(
      overlay,
      `- insert:\n    - id: mcp-srv\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify(config)}\n` +
        '',
    );
    const loaded = await loadDefaultPlugins(
      { env: { [HARNESS_HOME_ENV]: dir }, patches: [OPTIONAL_ROWS_PATCH, overlay], warn: () => {} },
      { tree: root.tree },
    );
    expect(loaded.dropped).toEqual([]);
    const threadId = 'mcp-tools-notice';
    const assembly = await root.boot('serve', { plugins: loaded.plugins });
    const built = await assembly.create(
      { live: false },
      { plugins: withScriptedModel(loaded.plugins, turns) },
    );
    const sessions = new SessionRegistry(threadId);
    const attachment = built.attachSessions(sessions);
    cleanups.push(async () => {
      await attachment.detach();
      await built.dispose();
    });
    const run = async (text: string): Promise<void> => {
      await built.agent.invoke(toAgentInvocation(text), { configurable: { thread_id: threadId } });
    };
    const model = built.model as ScriptedChatModel;
    const promptsText = (from: number): string => JSON.stringify(model.prompts.slice(from));
    const rootLog = (): { readonly events: readonly SessionEvent[] } => {
      const entry = sessions.list().find((item) => item.address.kind === 'root');
      if (entry === undefined) throw new Error('沒有 root 日誌');
      return entry.log;
    };
    const noticeEvents = (): unknown[] =>
      rootLog().events.filter(
        (event) =>
          event.type === 'user/message' &&
          event.data.source.kind === 'plugin' &&
          event.data.source.plugin.startsWith('mcp-tools-state-'),
      );

    await run('跑。');
    expect(promptsText(0)).not.toContain(GONE_NOTICE);
    expect(noticeEvents()).toHaveLength(0);

    writeFileSync(join(dir, 'down'), '');
    for (const pid of pidsWith(marker)) signalPid(pid, 'SIGKILL');
    let quietSince = Date.now();
    await waitFor(() => {
      if (pidsWith(marker).length > 0) quietSince = Date.now();
      return Date.now() - quietSince >= 3_000;
    }, 90_000);

    const before = model.prompts.length;
    await run('再跑。');
    expect(promptsText(before).split(GONE_NOTICE)).toHaveLength(2);
    expect(noticeEvents()).toHaveLength(1);

    const afterNotice = model.prompts.length;
    await run('再問一次。');
    expect(noticeEvents()).toHaveLength(1);
    expect(promptsText(afterNotice).split(GONE_NOTICE)).toHaveLength(2);
  },
);
