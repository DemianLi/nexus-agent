/**
 * 一顆合格的新契約（v2）插件，給新一致性套件跑（`harness/apps/harness/src/kernel-conformance.ts`）：
 * 取 `tools` 服務（內核這一側現在只提供這一個，見 `composition/` 的 `--tree` 檢查）、把設定的 `label` 登記進去，`log` 是每列都有的 handle。
 */

import { z } from 'zod';

import { defineHandle, defineManifestV2, definePluginV2, leafShapeOf } from '../v2.js';

/** `tools` 服務的 handle：登記的東西由葉子保管 disposer，卸載時收回。 */
export interface ToolsHandle {
  register(label: string): void;
}

export const toolsHandle = defineHandle<ToolsHandle>()('tools', '^2.0.0');

export const v2WidgetConfig = z.strictObject({ label: z.string().default('widget') });

export const v2WidgetManifest = defineManifestV2({
  id: 'v2-widget',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [],
  consumes: [toolsHandle],
  config: v2WidgetConfig,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const v2WidgetPlugin = definePluginV2({
  manifest: v2WidgetManifest,
  apply(handles, config, signal) {
    if (signal.aborted) return;
    handles.tools.register(config.label);
    handles.log.info(`v2-widget 已掛上，標籤「${config.label}」`);
  },
});

export const v2WidgetLeaf = leafShapeOf(v2WidgetPlugin);
