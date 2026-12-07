/**
 * 重錄基準：把測試放到要當基準的 commit 上，帶 `DUMP_SYSTEM_PROMPT_BASELINE=1` 跑，各模式寫回自己那一份基準檔。
 */

import { readFileSync, writeFileSync } from 'node:fs';

export interface SystemPromptScenario {
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>> | undefined;
}

const PACK =
  '<domain name="rd-facility-safety">\nPurpose: monitor {{model}} at {{cwd}}.\n</domain>';

export const SYSTEM_PROMPT_SCENARIOS: readonly SystemPromptScenario[] = [
  { name: 'shipped', config: undefined },
  { name: 'identity', config: {} },
  { name: 'no-identity', config: { includeHarnessIdentity: false } },
  {
    name: 'core-named',
    config: { core: true, agentName: '甲助理', organizationName: '乙機關' },
  },
  {
    name: 'persona',
    config: { personaPrefix: '前綴：{{model}} 在 {{cwd}}。', personaSuffix: '後綴：{{model}}。' },
  },
  {
    name: 'blocks',
    config: {
      core: true,
      domainPack: PACK,
      tenantConfig: 'Region: north. Model: {{model}}.',
      personaSuffix: '最後一段。',
    },
  },
];

export type SystemPromptMode = 'cli' | 'serve' | 'composition';

export const RECORDING_SYSTEM_PROMPT_BASELINE =
  process.env['DUMP_SYSTEM_PROMPT_BASELINE'] !== undefined;

function baselineUrl(mode: SystemPromptMode): URL {
  return new URL(`./system-prompt-bytes.${mode}.baseline.json`, import.meta.url);
}

export function systemPromptBaseline(mode: SystemPromptMode): Readonly<Record<string, string>> {
  if (RECORDING_SYSTEM_PROMPT_BASELINE) return {};
  return JSON.parse(readFileSync(baselineUrl(mode), 'utf8')) as Record<string, string>;
}

export function dumpSystemPromptBaseline(
  mode: SystemPromptMode,
  observed: Readonly<Record<string, string>>,
): void {
  if (!RECORDING_SYSTEM_PROMPT_BASELINE) return;
  writeFileSync(baselineUrl(mode), `${JSON.stringify(observed, null, 2)}\n`);
}
