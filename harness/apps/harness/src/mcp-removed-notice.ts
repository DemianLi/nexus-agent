/**
 * 設定裡拿掉的 MCP：日誌裡還停在「不能用」的狀態清一次。
 *
 * 只有這裡發 `removed`，而且只看設定清單：這次組裝沒有那一台，也可能只是掛不上（例如 `failOnStartupError: true` 而它剛好停用）。
 * 其餘狀態由 `@nexus/plugin-mcp` 每輪開頭發（`rounds.ts`），記號與來源名用的是同一份。
 *
 * @module
 */

import { HumanMessage } from '@langchain/core/messages';
import { sourceKwargs, toLoggedMessage } from '@nexus/core';
import type { SessionLog, StepNoticeSource } from '@nexus/core';
import { AnnouncedStates, MCP_SERVER_STATE_SOURCE, serverStateMessage } from '@nexus/tools';

/**
 * 設定在一次組裝裡不變，所以每份日誌只查一次。
 *
 * @param configured - 設定裡沒停用的每一台。
 */
export function createRemovedMcpNotices(configured: ReadonlySet<string>): StepNoticeSource {
  const checked = new WeakSet<SessionLog>();
  return (log) => {
    if (checked.has(log)) return [];
    const announced = new AnnouncedStates();
    for (const event of log.events) announced.advance(event);
    const source = { kind: 'plugin', plugin: MCP_SERVER_STATE_SOURCE } as const;
    const messages = announced.removed(configured).map((mark) => {
      const { content, additionalKwargs } = serverStateMessage(mark);
      const message = new HumanMessage({
        content,
        additional_kwargs: { ...additionalKwargs, ...sourceKwargs(source) },
      });
      log.append('user/message', { message: toLoggedMessage(message), source });
      return message;
    });
    checked.add(log);
    return messages;
  };
}
