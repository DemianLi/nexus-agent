/** 手排會話日誌的訊息夾具。只給本套件的測試用，不從 `index.ts` 對外匯出。 */

import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';

import { toLoggedMessage } from './logged-message.js';
import type { SessionLog } from './session-log.js';

/** 一則要叫工具的回覆。 */
export function asking(text: string, calls: readonly (readonly [id: string, name: string])[]) {
  return toLoggedMessage(
    new AIMessage({
      content: text,
      tool_calls: calls.map(([id, name]) => ({ id, name, args: {}, type: 'tool_call' as const })),
    }),
  );
}

export function reply(text: string) {
  return toLoggedMessage(new AIMessage(text));
}

export function result(id: string, name: string, text: string) {
  return toLoggedMessage(new ToolMessage({ content: text, tool_call_id: id, name }));
}

/** 一次工具呼叫，照圍堵的順序：`tool/call` 然後 `tool/result`。 */
export function tool(log: SessionLog, id: string, name: string, text: string): void {
  log.append('tool/call', { callId: id, name, arguments: '{}' });
  log.append('tool/result', { callId: id, isError: false, message: result(id, name, text) });
}

export function summaryMessage(text: string) {
  return toLoggedMessage(
    new HumanMessage({ content: text, additional_kwargs: { lc_source: 'summarization' } }),
  );
}

/** 一輪只講話：`turn/start` → 回覆 → `turn/end`。 */
export function chat(log: SessionLog, said: string, answered: string): void {
  log.append('turn/start', { kind: 'message', text: said });
  log.append('assistant/message', { message: reply(answered) });
  log.append('turn/end', {});
}

/** 同 {@link chat}，回覆外面包著 `model/start` 與 `model/end`。 */
export function modelChat(log: SessionLog, said: string, answered: string): void {
  log.append('turn/start', { kind: 'message', text: said });
  log.append('model/start', {});
  log.append('assistant/message', { message: reply(answered) });
  log.append('model/end', {});
  log.append('turn/end', {});
}
