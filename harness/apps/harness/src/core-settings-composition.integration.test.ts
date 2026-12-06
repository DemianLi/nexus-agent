/**
 * 三顆有設定的插件（`repeat-reminder`、`tool-result-pruner`、`summarization`）在組合模式（真的組合行程加真的對話行程）下，
 * patch 寫的 `config` 真的送到宿主、讓 `foldRegistry` 用上（插件 `apply` 回傳設定服務 → 葉子交進樹 → 宿主取的服務
 * → 折進每條 thread 的 `registry.services`）。每一顆各有「寫 patch 看得到、不寫看不到」一對：
 * 提醒門檻 3 改 2、剪刀門檻壓到 50 讓量到的工具結果 token 變少、摘要門檻壓到 4 則讓多輪出現摘要。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { REPEAT_REMINDER_MARKER } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { foldTurn } from './fixtures.js';
import { BIN } from './kernel-composition-testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import type { ScriptedTurn } from './scripted-model.js';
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

async function runScript(
  turns: readonly ScriptedTurn[],
  extraRows: string,
  messages: readonly string[],
  settledOn?: string,
): Promise<string> {
  const paired = await startPaired({ turns, extraRows: `${ECHO_ROW}${extraRows}` });
  opened.push(paired);
  const events = await paired.client.openEvents(paired.thread);
  for (const text of messages) {
    await paired.client.runStart(paired.thread, text);
    await foldTurn(events);
  }
  await events.return?.(undefined);
  let log = await logTextOf(paired);
  for (
    let waited = 0;
    settledOn !== undefined && !log.includes(settledOn) && waited < 20;
    waited++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    log = await logTextOf(paired);
  }
  return log;
}

function repeatTwice(extraRows: string): Promise<string> {
  return runScript(
    [
      { content: '第一次', toolCalls: [SAME_CALL] },
      { content: '第二次', toolCalls: [SAME_CALL] },
      { content: '收工。' },
    ],
    extraRows,
    ['重複叫兩次'],
  );
}

const SUMMARY_MARKER = 'A condensed summary follows';
const LONG_ECHO = { name: 'echo', args: { message: '長'.repeat(400) } };

const SUMMARIZE_EARLY =
  '- id: summarization\n  config:\n    trigger:\n      - type: messages\n        value: 4\n    retainTokens: 1\n';

async function toolResultTokensAfterPruning(prunerRow: string): Promise<number> {
  const log = await runScript(
    [
      { content: '叫一次', toolCalls: [LONG_ECHO] },
      { content: '摘要。' },
      { content: '收工。' },
      { content: '備料。' },
    ],
    `${SUMMARIZE_EARLY}${prunerRow}`,
    ['叫一個很長的結果'],
    '收工。',
  );
  const sizes = [...log.matchAll(/"toolResultTokens":(\d+)/g)].map((one) => Number(one[1]));
  return Math.max(0, ...sizes);
}

function manyMessages(extraRows: string): Promise<string> {
  const turns: ScriptedTurn[] = Array.from({ length: 12 }, (_, index) => ({
    content: `第 ${index + 1} 次回話。`,
  }));
  return runScript(
    turns,
    extraRows,
    ['第一句', '第二句', '第三句', '第四句'].map((line) => `${line}${'內容'.repeat(200)}`),
  );
}

describe.skipIf(BIN === undefined)(
  '組合模式讀得到三顆有設定的插件的 patch 設定',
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

    it('tool-result-pruner：門檻寫 50，壓縮前過長的工具結果被剪，量到的工具結果 token 比預設少', async () => {
      const pruned = await toolResultTokensAfterPruning(
        '- id: tool-result-pruner\n  config:\n    thresholdChars: 50\n    headChars: 10\n    tailChars: 10\n',
      );
      const shipped = await toolResultTokensAfterPruning('');
      expect(shipped).toBeGreaterThan(0);
      expect(pruned).toBeLessThan(shipped);
    });

    it('summarization：門檻寫 3 則訊息，多輪之後日誌上有摘要', async () => {
      const log = await manyMessages(
        '- id: summarization\n  config:\n    trigger:\n      - type: messages\n        value: 3\n    retainTokens: 1\n',
      );
      expect(log).toContain(SUMMARY_MARKER);
    });

    it('summarization：不寫 patch，同樣的多輪沒有摘要', async () => {
      const log = await manyMessages('');
      expect(log).not.toContain(SUMMARY_MARKER);
    });
  },
);
