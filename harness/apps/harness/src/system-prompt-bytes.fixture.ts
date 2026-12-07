/**
 * 送給模型的系統提示詞，逐位元組對基準（#3801）：single（CLI、serve）與組合模式各一份基準，場景相同。
 *
 * 基準在 system-prompt 那一列搬成 `contract: 'v2'` 之前錄。重錄：把測試放到要當基準的 commit 上，
 * 帶 `DUMP_SYSTEM_PROMPT_BASELINE=1` 跑，各模式寫回自己那一份基準檔。
 */

import { readFileSync, writeFileSync } from 'node:fs';

/** `system-prompt` 那一列的設定；`undefined` 是不改出貨清單。 */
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

/** 這一趟在錄基準：只寫不比。 */
export const RECORDING_SYSTEM_PROMPT_BASELINE =
  process.env['DUMP_SYSTEM_PROMPT_BASELINE'] !== undefined;

function baselineUrl(mode: SystemPromptMode): URL {
  return new URL(`./system-prompt-bytes.${mode}.baseline.json`, import.meta.url);
}

/** 這個模式的基準；錄基準時是空的。 */
export function systemPromptBaseline(mode: SystemPromptMode): Readonly<Record<string, string>> {
  if (RECORDING_SYSTEM_PROMPT_BASELINE) return {};
  return JSON.parse(readFileSync(baselineUrl(mode), 'utf8')) as Record<string, string>;
}

/** 錄基準時寫回這個模式的基準檔；平常什麼都不做。 */
export function dumpSystemPromptBaseline(
  mode: SystemPromptMode,
  observed: Readonly<Record<string, string>>,
): void {
  if (!RECORDING_SYSTEM_PROMPT_BASELINE) return;
  writeFileSync(baselineUrl(mode), `${JSON.stringify(observed, null, 2)}\n`);
}
