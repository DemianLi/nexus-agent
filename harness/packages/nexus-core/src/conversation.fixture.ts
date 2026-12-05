import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';

import { toLoggedMessage } from './logged-message.js';
import type { SessionLog } from './session-log.js';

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

export function tool(log: SessionLog, id: string, name: string, text: string): void {
  log.append('tool/call', { callId: id, name, arguments: '{}' });
  log.append('tool/result', { callId: id, isError: false, message: result(id, name, text) });
}

export function summaryMessage(text: string) {
  return toLoggedMessage(
    new HumanMessage({ content: text, additional_kwargs: { lc_source: 'summarization' } }),
  );
}

export function chat(log: SessionLog, said: string, answered: string): void {
  log.append('turn/start', { kind: 'message', text: said });
  log.append('assistant/message', { message: reply(answered) });
  log.append('turn/end', {});
}

export function modelChat(log: SessionLog, said: string, answered: string): void {
  log.append('turn/start', { kind: 'message', text: said });
  log.append('model/start', {});
  log.append('assistant/message', { message: reply(answered) });
  log.append('model/end', {});
  log.append('turn/end', {});
}
