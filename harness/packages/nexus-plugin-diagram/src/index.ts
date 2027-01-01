/**
 * `@nexus/plugin-diagram`——模型只給圖的類型、標題與資料，排版與 SVG 由程式確定性產生（#3302）。
 *
 * ## 為什麼這樣做
 *
 * - **不讓模型手寫 SVG**：出廠模型小、上下文 32K，#2944 量過小模型連照抄文字圖都 0/3。同樣的輸入每次畫出同一張圖（位元組相同）。
 * - **圖不進模型的上下文**：SVG 放在工具結果的 `artifact`（契約 `2.3.0`：落盤、還原時讀回、**不送給模型**），模型只收到一行「圖已顯示」。
 *   artifact 經 wire 的 `ToolEntry.figure` 到畫面，圖就直接出現在那則回答裡，不必呼叫 `present`。
 * - **每一類的資料形狀不放在常駐 schema**：工具 schema 與系統提示詞合計有 token 上限（#3515，`context-budget.test.ts`），所以 `data` 在 schema 上
 *   只是一個物件；驗不過時拒絕訊息帶這一類期望的形狀，模型照著補一次。
 * - **不載任何外部資源**：字型用系統字型堆疊，SVG 裡沒有 `<image>`、`<script>`、外部 `href`。所有進 SVG 的字串都經 `esc`。
 *
 * 版面檢查（`check.ts`）只讀輸出的 SVG，在 CI 對每一類的樣本跑。視覺設計常數集中在 `theme.ts`。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { refusal } from '@nexus/tools';
import type { NexusTool } from '@nexus/tools';
import { z } from 'zod';

import { DIAGRAM_TYPES, drawDiagram } from './draw.js';

export { DIAGRAM_TYPES, drawDiagram } from './draw.js';
export type { DiagramType, DrawResult } from './draw.js';
export { checkLayout } from './check.js';
export type { LayoutViolation } from './check.js';
export { MAX_SVG_BYTES } from './theme.js';

/** 註冊出來的工具名。web 與 harness 照這個名字認這是畫圖工具。 */
export const DIAGRAM_TOOL_NAME = 'diagram';

/** 落在工具結果 `artifact` 上的圖。`kind` 是認它的標記。 */
export interface DiagramArtifact {
  readonly kind: 'diagram';
  readonly type: string;
  readonly title: string;
  readonly svg: string;
}

export const DIAGRAM_TOOL_DESCRIPTION = 'Draw a diagram shown in your reply.';

const diagramArgsSchema = z.object({
  type: z.enum(DIAGRAM_TYPES),
  title: z.string(),
  data: z.record(z.string(), z.unknown()),
});

/**
 * 手寫 `parameters` 並宣告 `rawParameters`：`data` 要收任意形狀的物件，而一般路徑對沒宣告的鍵會丟掉。
 * 驗證改在 `execute` 裡用 zod 做，錯誤回給模型的是「這一類期望的形狀」。
 */
export function createDiagramTool(): NexusTool {
  return {
    name: DIAGRAM_TOOL_NAME,
    replay: 'repeatable',
    description: DIAGRAM_TOOL_DESCRIPTION,
    rawParameters: true,
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: [...DIAGRAM_TYPES] },
        title: { type: 'string' },
        data: { type: 'object' },
      },
      required: ['type', 'title', 'data'],
    },
    execute: (args) => {
      const parsed = diagramArgsSchema.safeParse(args);
      if (!parsed.success) {
        return Promise.resolve(
          refusal(`Need type (${DIAGRAM_TYPES.join('|')}), title and data (an object).`),
        );
      }
      const { type, title, data } = parsed.data;
      const name = title.trim();
      if (name.length === 0) return Promise.resolve(refusal('title is empty'));
      const drawn = drawDiagram(type, name, data);
      if (!drawn.ok) return Promise.resolve(refusal(drawn.message));
      const artifact: DiagramArtifact = { kind: 'diagram', type, title: name, svg: drawn.svg };
      return Promise.resolve({
        ok: true,
        content: `Diagram "${name}" is now shown in your reply. Do not repeat its contents or call present.`,
        artifact: { ...artifact },
      });
    },
  };
}

export interface DiagramToolsHandle {
  register(tool: NexusTool): unknown;
}

const tools = defineHandle<DiagramToolsHandle>()('tools', '^2.0.0');

export const manifest = defineManifestV2({
  id: 'diagram',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [],
  consumes: [tools],
  config: z.strictObject({}),
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const plugin = definePluginV2({
  manifest,
  apply(handles, _config, signal) {
    if (signal.aborted) return;
    handles.tools.register(createDiagramTool());
  },
});

export const apply = plugin.apply;
