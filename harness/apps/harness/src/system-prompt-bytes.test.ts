import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { shippedSystemPrompt } from './eval/runner.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import {
  dumpSystemPromptBaseline,
  RECORDING_SYSTEM_PROMPT_BASELINE,
  SYSTEM_PROMPT_SCENARIOS,
  systemPromptBaseline,
} from './system-prompt-bytes.fixture.js';
import type { SystemPromptScenario } from './system-prompt-bytes.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

async function promptOf(scenario: SystemPromptScenario, serve: boolean): Promise<string> {
  const home = temps.tempDir('nexus-system-prompt-bytes-');
  const patches: string[] = [];
  if (scenario.config !== undefined) {
    const patch = join(home, 'system-prompt.patch.yml');
    writeFileSync(patch, JSON.stringify([{ id: 'system-prompt', config: scenario.config }]), {
      mode: 0o600,
    });
    patches.push(patch);
  }
  const { plugins, dropped } = await loadDefaultPlugins({
    serve,
    env: { [HARNESS_HOME_ENV]: home },
    patches,
    warn: () => {},
  });
  expect(dropped).toEqual([]);
  return shippedSystemPrompt(plugins, 'model-under-test');
}

for (const mode of ['cli', 'serve'] as const) {
  describe(`送給模型的系統提示詞跟基準逐位元組相同：single（${mode}）`, () => {
    const baseline = systemPromptBaseline(mode);
    const observed: Record<string, string> = {};
    afterAll(() => {
      dumpSystemPromptBaseline(mode, observed);
    });

    it.each(SYSTEM_PROMPT_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))(
      '%s',
      async (name, scenario) => {
        const prompt = await promptOf(scenario, mode === 'serve');
        observed[name] = prompt;
        expect(prompt.length).toBeGreaterThan(0);
        if (!RECORDING_SYSTEM_PROMPT_BASELINE) expect(prompt).toBe(baseline[name]);
      },
    );
  });
}
