import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { WireRejectedError } from '@nexus/wire';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { foldTurn } from './fixtures.js';
import { BIN } from './kernel-composition-testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { closedSessionEvents, sessionsUnder } from './session-files.fixture.js';
import {
  dumpSystemPromptBaseline,
  RECORDING_SYSTEM_PROMPT_BASELINE,
  SYSTEM_PROMPT_SCENARIOS,
  systemPromptBaseline,
} from './system-prompt-bytes.fixture.js';
import type { SystemPromptScenario } from './system-prompt-bytes.fixture.js';

let paired: Paired | undefined;

afterEach(async () => {
  await paired?.close();
  paired = undefined;
});

function patchRow(scenario: SystemPromptScenario): string {
  if (scenario.config === undefined) return '';
  return `- id: system-prompt\n  config: ${JSON.stringify(scenario.config)}\n`;
}

async function firstSystemPrompt(one: Paired): Promise<string> {
  const sessions = join(one.home, 'sessions');
  if (!existsSync(sessions)) throw new Error('葉子沒有寫會話日誌');
  for (const session of await sessionsUnder(sessions)) {
    for (const event of await closedSessionEvents(session)) {
      if (event.type === 'request/system') return (event.data as { system: string }).system;
    }
  }
  throw new Error('會話日誌裡沒有 request/system');
}

describe.skipIf(BIN === undefined)(
  '送給模型的系統提示詞跟基準逐位元組相同：組合模式（真的內核、真的對話行程）',
  { timeout: 120_000 },
  () => {
    const baseline = systemPromptBaseline('composition');
    const observed: Record<string, string> = {};
    afterAll(() => {
      dumpSystemPromptBaseline('composition', observed);
    });

    it.each(SYSTEM_PROMPT_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))(
      '%s',
      async (name, scenario) => {
        paired = await startPaired({ turns: [{ content: '好。' }], extraRows: patchRow(scenario) });
        const events = await paired.client.openEvents(paired.thread);
        await paired.client.runStart(paired.thread, '嗨');
        await foldTurn(events);
        await events.return?.(undefined);
        const prompt = await firstSystemPrompt(paired);
        observed[name] = prompt;
        expect(prompt.length).toBeGreaterThan(0);
        if (!RECORDING_SYSTEM_PROMPT_BASELINE) expect(prompt).toBe(baseline[name]);
      },
    );

    it('模板寫壞：serve 起得來，thread 建不起來，不會組出一條沒有 persona 的 thread', async () => {
      paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: patchRow({ name: 'broken', config: { personaPrefix: '{{modle}}' } }),
      });
      const events = await paired.client.openEvents(paired.thread).catch((error: unknown) => error);
      const started =
        events instanceof Error
          ? events
          : await paired.client.runStart(paired.thread, '嗨').catch((error: unknown) => error);
      expect(started).toBeInstanceOf(WireRejectedError);
      expect(String(started)).toContain('這條 thread 建不起來');
    });
  },
);
