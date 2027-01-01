/**
 * 工具的重做標示：呼叫結果不明時能不能自己重做（`@nexus/tools` 的 `ToolReplay`）。這裡只回答「是哪一種」，不擋任何呼叫。
 *
 * `NexusTool` 的標示寫在工具自己身上（`replay`）；不走那個介面的內建工具寫在 {@link BUILTIN_REPLAY}。一個工具只在一處標。
 *
 * @module
 */

import type { LayerTools } from '@nexus/core';
import { declaredReplayOf } from '@nexus/tool-adapter';
import type { ToolReplay } from '@nexus/tools';

/** 不是 `NexusTool` 的內建工具。 */
export const BUILTIN_REPLAY: Readonly<Record<string, ToolReplay>> = {
  ls: 'repeatable',
  read_file: 'repeatable',
  glob: 'repeatable',
  grep: 'repeatable',
  list_agents: 'repeatable',
  list_subagent_models: 'repeatable',
  interrupt_agent: 'repeatable',
  write_file: 'check-first',
  edit_file: 'check-first',
  copy_file: 'check-first',
  delete: 'check-first',
  send_message: 'never',
  subagent: 'never',
  task: 'never',
  execute: 'never',
};

/** {@link builtinTool} 記下的實例。記在實例上：插件名與工具名是插件自己取的，仿不了的只有實例本身。 */
const builtinTools = new WeakSet<object>();

/**
 * 記下一顆內建工具：組裝裡只有記過的實例（與基座自己掛的）才查 {@link BUILTIN_REPLAY}。
 *
 * @param tool - harness 自己建、交給註冊點的工具實例。
 * @returns 同一顆。
 */
export function builtinTool<T extends object>(tool: T): T {
  builtinTools.add(tool);
  return tool;
}

/** 工具由外部決定的名字前綴：MCP server 與宿主頁。它們自己怎麼宣稱都不算。 */
const EXTERNAL_PREFIXES: readonly string[] = ['mcp__', 'page__'];

/**
 * 一個工具的標示，漏標看得出來（產生工具目錄用）。
 *
 * @param name - 工具名。
 * @param tool - 交給組裝的工具實例；基座自己掛的工具沒有實例可給。
 * @returns 標示；沒有人標過是 `undefined`。
 */
export function markedReplayOf(name: string, tool?: object): ToolReplay | undefined {
  const declared = tool === undefined ? undefined : declaredReplayOf(tool);
  if (declared !== undefined) return declared;
  return Object.hasOwn(BUILTIN_REPLAY, name) ? BUILTIN_REPLAY[name] : undefined;
}

/**
 * 一層實際掛著的工具裡，這個工具名的標示。沒掛的、沒宣告的都是 `never`。
 *
 * 看的是組裝好的那一層。每次模型呼叫才決定的（外掛 `thread.admit()` 篩掉的、`thread.round()` 補上的）不在裡面。
 *
 * @param name - 工具名。
 * @param layer - 那一層實際掛著的工具；沒有組出那一層是 `undefined`。
 * @returns 標示。
 */
export function toolReplayOf(name: string, layer: LayerTools | undefined): ToolReplay {
  if (layer === undefined) return 'never';
  if (EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return 'never';
  const named = (each: { readonly name: string }) => each.name === name;
  const tool = layer.tools.find(named);
  // 內建表只認內建工具：插件用了表上的名字、卻沒宣告，不能借到表上的標示。
  const builtin = layer.baseTools.some(named) || (tool !== undefined && builtinTools.has(tool));
  const marked = builtin ? markedReplayOf(name, tool) : tool && declaredReplayOf(tool);
  return marked ?? 'never';
}
