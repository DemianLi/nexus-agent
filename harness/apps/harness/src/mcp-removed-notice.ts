/**
 * 設定裡一台 MCP 都不剩時，替插件把日誌裡還停在「不能用」的狀態清掉。
 *
 * 平常由 `@nexus/plugin-mcp` 每輪開頭發（`rounds.ts`）；一列都沒有時沒有那一位，畫面讀的記號就停在最後那一則。記號與來源名用的是同一份。
 *
 * @module
 */

import { HumanMessage } from '@langchain/core/messages';
import { sourceKwargs, toLoggedMessage } from '@nexus/core';
import type { SessionLog, StepNoticeSource } from '@nexus/core';
import { AnnouncedStates, MCP_SERVER_STATE_SOURCE, serverStateMessage } from '@nexus/plugin-mcp';

/** 設定在一次組裝裡不變，所以每份日誌只查一次。 */
export function createRemovedMcpNotices(): StepNoticeSource {
  const checked = new WeakSet<SessionLog>();
  return (log) => {
    if (checked.has(log)) return [];
    const announced = new AnnouncedStates();
    for (const event of log.events) announced.advance(event);
    const source = { kind: 'plugin', plugin: MCP_SERVER_STATE_SOURCE } as const;
    const messages = announced.outdated(new Map()).map((mark) => {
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
