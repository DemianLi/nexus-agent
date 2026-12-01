/**
 * 第二顆新契約（`contract: 'v2'`）的測試插件（[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：不是 echo，所以「v2 的列不進 Loader」
 * 的測試不會被 echo 的舊外殼蓋過去；組合模式的清單、熱換、被拒的測試都用它。
 *
 * 同一個檔既是清單上的模組（`manifest` 與 `apply` 具名匯出，`plugin-config.ts` 從這裡載），也是葉子薄層認得的那一顆（{@link leafPlugin}）。
 *
 * @module
 */

import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import { zodTool } from '@nexus/tools';
import type { NexusTool } from '@nexus/tools';
import { z } from 'zod';

import type { AnyLeafPlugin } from './kernel-leaf.js';

export const V2_FIXTURE_ID = 'v2-fixture';
export const V2_FIXTURE_TOOL = 'shout';

export const configSchema = z.strictObject({
  suffix: z.string().default('！'),
  /** `true` 讓 `apply` 拋錯：測「葉子拒掛，提交被拒」。 */
  refuse: z.boolean().default(false),
});

export type V2FixtureConfig = z.infer<typeof configSchema>;

const tools = defineHandle<{ register(tool: NexusTool): void }>()('tools', '^2.0.0');

export const manifest = defineManifestV2({
  id: V2_FIXTURE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function createShoutTool(suffix: string): NexusTool {
  return zodTool({
    name: V2_FIXTURE_TOOL,
    description: '把收到的訊息加上字尾回傳。',
    schema: z.object({ message: z.string() }),
    run: ({ message }) => ({ ok: true, content: `${message}${suffix}` }),
  });
}

export function apply(
  handles: { readonly tools: { register(tool: NexusTool): void } },
  config: V2FixtureConfig,
  signal: AbortSignal,
): void {
  if (config.refuse) throw new Error('v2-fixture 照設定拒絕掛上');
  if (signal.aborted) return;
  handles.tools.register(createShoutTool(config.suffix));
}

/** 葉子薄層認得的形狀。 */
export const leafPlugin: AnyLeafPlugin = { config: configSchema, apply: apply as never };
