/**
 * 一台 MCP server 對這條對話的狀態、告訴模型的那則訊息，與訊息上的記號。
 *
 * **記號是資料格式**：畫面只讀它，不讀文字。一則訊息講一台，`additional_kwargs` 上是
 * `{ nexus_mcp_server_state: { server, state } }`；同一台以日誌裡最後一則為準，沒講過的當作 `available`。
 * 訊息與記號只有服務名與狀態，連不上的原因只在伺服器日誌。
 *
 * 放在定義套件：插件（`@nexus/plugin-mcp`）與宿主都寫這種訊息，要同一份。
 *
 * @module
 */

/** 訊息 `additional_kwargs` 上放記號的鍵。 */
export const MCP_SERVER_STATE_MARKER = 'nexus_mcp_server_state';

/** 這些訊息的來源名：`user/message` 的 `source.plugin`。 */
export const MCP_SERVER_STATE_SOURCE = 'mcp-server-state';

/**
 * 記號裡的狀態：
 *
 * - `not-connected`：還沒連上，使用者每次提問都會再試；
 * - `unavailable`：目前不能用（停用、撞名、本地設定問題），再問也不會因此就好；
 * - `available`：可用；
 * - `removed`：設定裡沒有這一台了，先前講過的狀態作廢。
 */
export type McpAnnouncedState = 'not-connected' | 'unavailable' | 'available' | 'removed';

/** 設定裡有的一台此刻的狀態。 */
export type McpServerState = Exclude<McpAnnouncedState, 'removed'>;

/** 一則訊息上的記號。 */
export interface McpServerStateMark {
  readonly server: string;
  readonly state: McpAnnouncedState;
}

const TEXT: Readonly<Record<McpAnnouncedState, (server: string) => string>> = {
  'not-connected': (server) =>
    `MCP server "${server}" is not connected, so its tools cannot be used now. ` +
    'The connection is tried again each time the user sends a message.',
  unavailable: (server) =>
    `MCP server "${server}" is currently unavailable, so its tools cannot be used now.`,
  available: (server) =>
    `MCP server "${server}" is available. Its tools can be called from now on. ` +
    'Earlier replies saying that it was not connected or unavailable are out of date.',
  removed: (server) =>
    `MCP server "${server}" is no longer configured. Its tools do not exist in this conversation.`,
};

/** 提示詞裡「現在不能用」那一段，一台一行；`available` 的不列。 */
export const MCP_SERVER_STATE_LINES: Readonly<
  Record<Exclude<McpServerState, 'available'>, string>
> = {
  'not-connected':
    'not connected; the connection is tried again each time the user sends a message',
  unavailable: 'currently unavailable',
};

/** 告訴模型某一台狀態變了的那則訊息。 */
export function serverStateMessage(mark: McpServerStateMark): {
  readonly content: string;
  readonly additionalKwargs: Readonly<Record<string, { server: string; state: string }>>;
} {
  return {
    content: TEXT[mark.state](mark.server),
    additionalKwargs: {
      [MCP_SERVER_STATE_MARKER]: { server: mark.server, state: mark.state },
    },
  };
}

/**
 * 日誌的一顆事件是不是一則狀態訊息。只認來源是 {@link MCP_SERVER_STATE_SOURCE} 的：使用者貼的、別的插件放的不算。
 *
 * @returns 記號；不是、或形狀不對是 `undefined`。
 */
export function serverStateMarkOf(event: {
  readonly type: string;
  readonly data: unknown;
}): McpServerStateMark | undefined {
  if (event.type !== 'user/message') return undefined;
  const { source, message } = event.data as {
    source?: { plugin?: unknown };
    message?: { data?: { additional_kwargs?: Record<string, unknown> } };
  };
  if (source?.plugin !== MCP_SERVER_STATE_SOURCE) return undefined;
  const mark = message?.data?.additional_kwargs?.[MCP_SERVER_STATE_MARKER] as
    { server?: unknown; state?: unknown } | undefined;
  if (typeof mark?.server !== 'string' || typeof mark.state !== 'string') return undefined;
  if (!Object.hasOwn(TEXT, mark.state)) return undefined;
  return { server: mark.server, state: mark.state as McpAnnouncedState };
}

/** 照日誌順序記住每一台最後講過的狀態。 */
export class AnnouncedStates {
  readonly #last = new Map<string, McpAnnouncedState>();

  /** @param event - 下一顆事件。 */
  advance(event: { readonly type: string; readonly data: unknown }): void {
    const mark = serverStateMarkOf(event);
    if (mark !== undefined) this.#last.set(mark.server, mark.state);
  }

  /**
   * 跟現況比，還沒講的那幾則，照 `now` 的順序。這次沒掛上的不在 `now`，不代表設定裡沒有，那由 {@link removed} 判。
   *
   * @param now - 這次掛上的每一台現在的狀態。
   */
  outdated(now: ReadonlyMap<string, McpServerState>): McpServerStateMark[] {
    const marks: McpServerStateMark[] = [];
    for (const [server, state] of now) {
      if ((this.#last.get(server) ?? 'available') !== state) marks.push({ server, state });
    }
    return marks;
  }

  /**
   * 講過不能用、而設定裡已經沒有的。
   *
   * @param configured - 設定裡沒停用的每一台，掛不掛得上都算。
   */
  removed(configured: ReadonlySet<string>): McpServerStateMark[] {
    return [...this.#last].flatMap(([server, last]) =>
      configured.has(server) || last === 'available' || last === 'removed'
        ? []
        : [{ server, state: 'removed' }],
    );
  }
}
