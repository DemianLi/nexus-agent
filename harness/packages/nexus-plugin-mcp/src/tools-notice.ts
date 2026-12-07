/**
 * 對話中途某台 MCP 的工具消失或恢復，在下一次 agent 呼叫開頭插一則狀態訊息給模型
 * （[#3797](https://github.com/DemianLi/nexus-agent/issues/3797)）。
 *
 * 工具清單變了、上下文裡卻沒有任何一句話說明，模型只看得到前幾輪「斷線」的回答與使用者一模一樣的追問，會照抄自己的回答。
 * 通道是 `agentLoop/preStep`（同 time-context、permission-presets）：listener 回的訊息宿主建成使用者訊息並寫進日誌。
 *
 * - **「消失」只算放棄重連與管理者停用**（{@link ToolsVisibility} 回 `false`）。斷線、重連中、還沒放棄的不算：工具仍在清單上，呼叫失敗模型看得到錯誤。
 * - **只在狀態翻轉時發，而且從日誌推「上次告訴模型的是什麼」，不放記憶體**：重組（續接）之後的 thread 也接得住。日誌上沒有任何通知時，
 *   基準是「可用」：新對話不發，續接後一上來就是藏著的會發「消失」。
 * - **只對 root 發**。listener 對 root 與每個子代理各叫一次，子代理不發：它的歷史不含 root 的通知，發了會重複。
 * - **一次 agent 呼叫開頭才檢查**，一輪中間才變的下一輪才看得到。
 *
 * @module
 */

import type { PreStepInjection, PreStepInvocation, PreStepListener } from '@nexus/agent-loop';
import type { SessionEvent, SessionLookup } from '@nexus/session';
import type { ToolThread } from '@nexus/tools';

/** 通知那則 `user/message` 的來源 plugin 名的前綴；一列 server 一位 listener，名字是 `<前綴>-<serverName>`（LangGraph 的節點名不收冒號）（同一個登記處內不能重名）。 */
export const MCP_TOOLS_NOTICE_NAME = 'mcp-tools-state';

/** 通知訊息 `additional_kwargs` 上記狀態的鍵。 */
export const MCP_TOOLS_NOTICE_MARKER = 'nexus_mcp_tools_state';

/** 這台 server 的工具對模型看不看得到。 */
export type ToolsState = 'available' | 'unavailable';

/** 回這台 server 的工具現在對模型可不可見（跟 `thread.admit` 那顆閘門讀同一個來源）。 */
export type ToolsVisibility = () => boolean;

/** 這一次 {@link apply} 的登記簿：逐條 root 日誌，這條 thread 上登記的每台 server 與它的可見性。放在 `apply` 的閉包裡（插件不准有模組層級的表）。 */
export interface ToolsNotices {
  /**
   * 在一條 thread 上登記「這台 server 的工具可不可見」。
   *
   * 經 `thread.join` 拿 root 日誌當鍵；沒有 `join` 的宿主（`join` 是可選的）就不發通知。
   *
   * @param thread - 這條 thread。
   * @param serverName - 這台 server 的名字。
   * @param visible - 現在可不可見，每次問、不拍快照。
   * @returns 撤掉這一次登記的函式。
   */
  register(thread: ToolThread, serverName: string, visible: ToolsVisibility): () => void;
  /** 登記給 `agentLoop.preStep` 的 listener。 */
  listener(lookup: (invocation: PreStepInvocation) => SessionLookup): PreStepListener;
}

/** @returns 一份新的登記簿。 */
export function createToolsNotices(): ToolsNotices {
  const books = new WeakMap<object, Map<string, ToolsVisibility>>();
  return {
    register(thread, serverName, visible) {
      const undo = thread.join?.((subject) => {
        const { address, log } = subject as { address: { kind: string }; log: object };
        if (address.kind !== 'root') return undefined;
        let book = books.get(log);
        if (book === undefined) {
          book = new Map();
          books.set(log, book);
        }
        book.set(serverName, visible);
        return () => {
          book.delete(serverName);
        };
      });
      return undo ?? (() => undefined);
    },
    listener(lookup) {
      return (_visible, invocation): readonly PreStepInjection[] | undefined => {
        const found = lookup(invocation);
        if (found.kind !== 'ok' || found.address.kind !== 'root') return undefined;
        const book = books.get(found.log);
        if (book === undefined || book.size === 0) return undefined;
        const notices: PreStepInjection[] = [];
        for (const [server, visible] of book) {
          const now: ToolsState = visible() ? 'available' : 'unavailable';
          if ((announcedState(found.log.events, server) ?? 'available') === now) continue;
          notices.push({
            content: toolsNoticeText(server, now),
            additionalKwargs: { [MCP_TOOLS_NOTICE_MARKER]: { server, state: now } },
          });
        }
        return notices.length === 0 ? undefined : notices;
      };
    },
  };
}

/** 日誌上最後一次告訴模型的狀態；沒發過是 `undefined`。 */
export function announcedState(
  events: readonly SessionEvent[],
  serverName: string,
): ToolsState | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.type !== 'user/message') continue;
    if (
      event.data.source.kind !== 'plugin' ||
      !event.data.source.plugin.startsWith(`${MCP_TOOLS_NOTICE_NAME}-`)
    ) {
      continue;
    }
    const logged = event.data.message as {
      data?: { additional_kwargs?: Record<string, unknown> };
    };
    const marker = logged.data?.additional_kwargs?.[MCP_TOOLS_NOTICE_MARKER] as
      { server?: unknown; state?: unknown } | undefined;
    if (marker?.server !== serverName) continue;
    if (marker.state === 'available' || marker.state === 'unavailable') return marker.state;
  }
  return undefined;
}

/** 通知文字。要短：地端上下文只有 32K，這則會留在歷史裡。 */
export function toolsNoticeText(serverName: string, state: ToolsState): string {
  return state === 'unavailable'
    ? `MCP server "${serverName}": its tools are unavailable now.`
    : `MCP server "${serverName}": its tools are available again. Call them for any lookup; earlier results may be stale.`;
}
