/**
 * #3415：`@nexus/plugin-repeat-reminder` 在組合模式（真的組合行程加真的對話行程）下，patch 寫的 `config` 真的送到宿主、
 * 讓 `foldRegistry` 用上。三顆有設定的插件走同一條路（插件 `apply` 回傳設定服務 → 葉子交進樹 → 宿主取的服務
 * → 折進每條 thread 的 `registry.services`），這一顆代表它們：提醒門檻從預設的 3 改成 2，同樣的兩次重複呼叫
 * 就會（或不會）在日誌上留下提醒。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { REPEAT_REMINDER_MARKER } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { foldTurn } from './fixtures.js';
import { BIN } from './kernel-composition-testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { closedSessionEvents, sessionsUnder } from './session-files.fixture.js';

const ECHO_ROW = '- id: echo\n  disabled: false\n';
const SAME_CALL = { name: 'echo', args: { message: '重複' } };

const opened: Paired[] = [];
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close();
});

async function logTextOf(paired: Paired): Promise<string> {
  const sessions = join(paired.home, 'sessions');
  if (!existsSync(sessions)) return '';
  const parts: string[] = [];
  for (const session of await sessionsUnder(sessions)) {
    for (const event of await closedSessionEvents(session)) parts.push(JSON.stringify(event.data));
  }
  return parts.join('\n');
}

async function repeatTwice(extraRows: string): Promise<string> {
  const paired = await startPaired({
    turns: [
      { content: '第一次', toolCalls: [SAME_CALL] },
      { content: '第二次', toolCalls: [SAME_CALL] },
      { content: '收工。' },
    ],
    extraRows: `${ECHO_ROW}${extraRows}`,
  });
  opened.push(paired);
  const events = await paired.client.openEvents(paired.thread);
  await paired.client.runStart(paired.thread, '重複叫兩次');
  await foldTurn(events);
  await events.return?.(undefined);
  return logTextOf(paired);
}

describe.skipIf(BIN === undefined)(
  '組合模式讀得到 repeat-reminder 的 patch 設定（#3415）',
  { timeout: 120_000 },
  () => {
    it('門檻寫 [2]：第二次同樣的呼叫就留下提醒', async () => {
      const log = await repeatTwice('- id: repeat-reminder\n  config:\n    thresholds: [2]\n');
      expect(log).toContain(REPEAT_REMINDER_MARKER);
    });

    it('不寫 patch（預設 3／5／8）：同樣的兩次呼叫沒有提醒', async () => {
      const log = await repeatTwice('');
      expect(log).not.toContain(REPEAT_REMINDER_MARKER);
    });
  },
);
