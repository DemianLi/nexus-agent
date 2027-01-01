/**
 * 工具的重做標示：呼叫結果不明時能不能自己重做（`@nexus/tools` 的 `ToolReplay`）。這裡只回答「是哪一種」，不擋任何呼叫。
 *
 * `NexusTool` 的標示寫在工具自己身上（`replay`）；不走那個介面的內建工具寫在 {@link BUILTIN_REPLAY}。一個工具只在一處標。
 *
 * @module
 */

import { declaredReplayOf } from '@nexus/tool-adapter';
import type { ToolReplay } from '@nexus/tools';

import { BASE_TOOL_NAMES } from './base-tools.js';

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
 * 一層實際拿到的工具裡，這個工具名的標示。查不到、沒宣告的都是 `never`。
 *
 * @param name - 工具名。
 * @param tools - 那一層的工具清單（fold 的產物）。清單上沒有的基座工具由基座 middleware 掛，照內建表。
 * @returns 標示。
 */
export function toolReplayOf(
  name: string,
  tools: readonly { readonly name: string }[],
): ToolReplay {
  if (EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return 'never';
  const tool = tools.find((each) => each.name === name);
  // 內建表只認內建工具：插件用了表上的名字、卻沒宣告，不能借到表上的標示。
  const builtin = tool === undefined ? BASE_TOOL_NAMES.includes(name) : builtinTools.has(tool);
  const marked = builtin ? markedReplayOf(name, tool) : tool && declaredReplayOf(tool);
  return marked ?? 'never';
}
