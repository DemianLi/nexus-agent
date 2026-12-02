/**
 * #3014 第 2 項實驗 (b)：harness 依情境挑工具。只給 L1 量測用，不進出貨清單。
 *
 * 決定性規則，每一次模型呼叫重算：寫組與互動組平常不送，其餘（含讀組）照舊全送。寫組在使用者最近一則訊息含寫入類
 * 字詞、或呼叫過任何寫工具時送；互動組在訊息含提問／待辦類字詞時送；呼叫過的工具之後一律保留。送的是完整定義。
 * 沒送的工具模型若照樣叫，仍會執行（這一格只收窄清單，不拒絕呼叫）。
 *
 * @module
 */

import { admittedTools, createToolListStepMiddleware } from '@nexus/core';
import type { PluginEntry, ToolListStep } from '@nexus/core';

export const WRITE_TOOLS: readonly string[] = ['write_file', 'edit_file', 'copy_file', 'delete'];
export const INTERACTION_TOOLS: readonly string[] = ['ask_user_question', 'todo_write'];

const WRITE_WORDS = /改|寫|刪|複製|取代|edit|write|replace|delete|copy/i;
const INTERACTION_WORDS = /問|選項|步驟|待辦|ask|todo/i;

interface HistoryMessage {
  readonly type?: unknown;
  readonly content?: unknown;
  readonly additional_kwargs?: { readonly nexus_source?: { readonly kind?: unknown } };
  readonly tool_calls?: readonly { readonly name?: unknown }[];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block as { readonly text?: unknown }).text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n');
}

/**
 * 這一次呼叫不送哪些工具。
 *
 * @param messages - 到目前為止的對話。
 * @returns 要從清單拿掉的工具名。
 */
export function withheldTools(messages: readonly unknown[]): ReadonlySet<string> {
  const history = messages as readonly HistoryMessage[];
  // 插件注入的脈絡（例如時間）也是 human 訊息，排在使用者那一則後面，要跳過。
  const asked = textOf(
    history.findLast(
      (message) =>
        message.type === 'human' && message.additional_kwargs?.nexus_source?.kind !== 'plugin',
    )?.content,
  );
  const called = new Set(
    history.flatMap((message) => (message.tool_calls ?? []).map((call) => String(call.name))),
  );
  const writing = WRITE_WORDS.test(asked) || WRITE_TOOLS.some((name) => called.has(name));
  const interacting = INTERACTION_WORDS.test(asked);
  return new Set(
    [...(writing ? [] : WRITE_TOOLS), ...(interacting ? [] : INTERACTION_TOOLS)].filter(
      (name) => !called.has(name),
    ),
  );
}

const listStep: ToolListStep = (request) => {
  const messages =
    (request as { readonly messages?: readonly unknown[] }).messages ??
    (request.state as { readonly messages?: readonly unknown[] } | undefined)?.messages ??
    [];
  const withheld = withheldTools(messages);
  return admittedTools(request.tools, { admits: (name) => !withheld.has(name) });
};

/** @returns 掛上實驗的插件條目。 */
export function createContextToolsEntry(): PluginEntry {
  return {
    plugin: {
      name: 'context-tools',
      apply: (registry) => {
        registry.middleware.use(createToolListStepMiddleware('context-tools', listStep));
      },
    },
  };
}
