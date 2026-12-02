/**
 * #3014 第 2 項實驗 (a)：模型自己載入工具 schema。只給 L1 量測用，不進出貨清單。
 *
 * 模型每次請求只看到每支工具的名稱加一行描述（參數是空的），外加一支 `load_tools`；叫 `load_tools` 帶工具名，
 * 回那幾支的完整定義（描述加參數 schema），之後同一輪的請求裡那幾支換回完整定義。執行仍找原本那顆工具。
 *
 * @module
 */

import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { tool } from '@langchain/core/tools';
import { createMiddleware } from 'langchain';
import type { AgentMiddleware } from 'langchain';
import {
  overriddenTools,
  toolDescriptionOf,
  toolNameOf,
  withToolListStep,
  wrapModelCallWith,
} from '@nexus/core';
import type { PluginEntry, ToolListStep } from '@nexus/core';
import { z } from 'zod';

export const LOAD_TOOLS_NAME = 'load_tools';

function wireOf(entry: unknown): unknown {
  if (typeof entry === 'object' && entry !== null && 'type' in entry && 'function' in entry)
    return entry;
  return convertToOpenAITool(entry as never);
}

function firstLine(text: string | undefined): string {
  const line = (text ?? '').split('\n').find((each) => each.trim() !== '') ?? '';
  return line.trim();
}

function stubOf(name: string, description: string): object {
  const stub = {
    type: 'function',
    function: {
      name,
      description: `${description} [parameters not loaded: call ${LOAD_TOOLS_NAME} first]`,
      parameters: { type: 'object', properties: {}, additionalProperties: true },
    },
  };
  Object.defineProperty(stub, 'name', { value: name, enumerable: false });
  return stub;
}

/**
 * `load_tools` 回給模型的文字：找到的那幾支的完整定義（JSON），找不到的另起一行列名字；找到的記進 `loaded`。
 *
 * @param full - 這一輪最近一次看到的完整工具清單。
 * @param names - 模型要載入的名字。
 * @param loaded - 已載入的名字，會被寫入。
 * @returns 回給模型的文字。
 */
export function loadedText(
  full: readonly unknown[],
  names: readonly string[],
  loaded: Set<string>,
): string {
  const byName = new Map<string, unknown>();
  for (const entry of full) {
    const name = toolNameOf(entry);
    if (name !== undefined) byName.set(name, entry);
  }
  const found: unknown[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const entry = byName.get(name);
    if (entry === undefined || name === LOAD_TOOLS_NAME) {
      missing.push(name);
      continue;
    }
    loaded.add(name);
    found.push(wireOf(entry));
  }
  const parts = [JSON.stringify(found)];
  if (missing.length > 0) parts.push(`Unknown tool names: ${missing.join(', ')}`);
  return parts.join('\n');
}

/**
 * 一輪一份：載入過的名字與最近一次看到的完整清單都在閉包裡。
 *
 * @returns 掛上實驗的插件條目；每個 trial 造一份新的，載入狀態不外漏。
 */
export function createLazySchemaEntry(): PluginEntry {
  const loaded = new Set<string>();
  let full: readonly unknown[] = [];

  const listStep: ToolListStep = (request) => {
    full = request.tools;
    return overriddenTools(request.tools, {
      override: (entry, name) => {
        if (name === LOAD_TOOLS_NAME || loaded.has(name)) return undefined;
        return stubOf(name, firstLine(toolDescriptionOf(entry)));
      },
    });
  };

  const loadTools = tool(({ names }) => loadedText(full, names, loaded), {
    name: LOAD_TOOLS_NAME,
    description:
      'Tools are listed by name with a one-line description and no parameters. Before calling a tool for the first time, call this with its name(s) to get the full definition; the tool then takes its real parameters.',
    schema: z.object({ names: z.array(z.string()).describe('Names of the tools to load') }),
  });

  const middleware = withToolListStep(
    createMiddleware({
      name: 'lazy-tool-schema',
      wrapModelCall: wrapModelCallWith(listStep) as never,
    }) as AgentMiddleware,
    listStep,
  );

  return {
    plugin: {
      name: 'lazy-tool-schema',
      apply: (registry) => {
        registry.tools.register(loadTools);
        registry.middleware.use(middleware);
      },
    },
  };
}
