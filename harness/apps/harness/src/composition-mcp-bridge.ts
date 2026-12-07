/**
 * 組合模式下葉子的 MCP 出口（#2699）：連線與呼叫由 Rust 組合行程經它自己在宿主上的連線代發，葉子只經橋叫
 * `mcp_open`、`mcp_call`、`mcp_watch`、`mcp_release`（`host/src/composition/mcp_port.rs`，`docs/host-mcp.md`〈組合行程代發〉），
 * 送的只有 server 的名字。
 *
 * 外掛（`@nexus/plugin-mcp` 的 `host-pool.ts`）看到的仍是宿主門面那一面：`mcp/client` 的 `open` 是掛著的綁定、`call` 指到 `open` 的編號。
 * 這裡把兩面對起來：
 *
 * - `open`：送 `mcp_open{name}`，清單塊原樣轉；橋收尾（帶 `binding`）時轉一塊 `{ready}`，接著 `mcp_watch` 把 `hidden`／`shown` 轉成 `{state}` 塊。
 *   這一次呼叫跟宿主那邊一樣不收尾：取消（`signal`）時送 `mcp_release`；綁定在組合行程那邊結束（宿主斷線、被放掉）時以 `host_lost` 結算，外掛照舊重新 `open`。
 * - `call`：`open` 欄位是上面配給 `open` 的本地編號，換成 `binding` 送 `mcp_call`。綁定已經沒了回 `bad_payload`，外掛照舊換新綁定再送。
 * - 組合行程還沒連上宿主時 `mcp_open` 退避重送，最多等 `waitMs`（預設同宿主門面的 `DEFAULT_HOST_WAIT_MS`）：組合行程收到 token 才連宿主，
 *   thread 組裝時常常還沒連上；宿主門面同樣先等連線再送（`@nexus/host-bridge` 的 `service.ts`），外掛第一次 `open` 失敗不重試。
 * - 錯誤碼對到外掛分流用的：送不出去（橋還沒連上、暫停、名額滿，或等滿了組合行程還沒連上宿主）是 `host_unavailable`；送出去之後橋斷了或宿主斷線是 `host_lost`；
 *   組合行程沒有這幾個 method（沒帶 `--host-socket`，沒有宿主）是 `host_absent`；其餘原樣帶組合行程的。
 * - `mcp/client` 以外的服務照舊交給 `fallback`（對話行程自己的宿主門面）。
 *
 * @module
 */

import { setTimeout as sleep } from 'node:timers/promises';

import {
  DEFAULT_HOST_WAIT_MS,
  HostCallError,
  PairCallError,
  PairPeerGoneError,
  PairSendError,
  type HostBridge,
  type Json,
  type PairCallOptions,
} from '@nexus/host-bridge';
import { MCP_CREDENTIALS_SERVICE, MCP_HOST_ROW_SERVICE } from '@nexus/tools';

/** 宿主門面上 MCP 的服務名。 */
const MCP_SERVICE = 'mcp/client';

export const MCP_OPEN_METHOD = 'mcp_open';
export const MCP_CALL_METHOD = 'mcp_call';
export const MCP_WATCH_METHOD = 'mcp_watch';
export const MCP_RELEASE_METHOD = 'mcp_release';

/** 組合行程沒連上宿主時 `mcp_open`／`mcp_call` 回的 `service_error` 訊息開頭（`mcp_port.rs` 的 `send_error`）。 */
const HOST_NOT_CONNECTED = '組合行程沒連上宿主';
/** 重送 `mcp_open` 的第一次等待與上限（毫秒），每次加倍。 */
const RETRY_FIRST_MS = 50;
const RETRY_MAX_MS = 500;

const notConnected = (error: unknown): boolean =>
  error instanceof PairCallError && error.message.startsWith(HOST_NOT_CONNECTED);

/** 宿主斷線時在跑的呼叫回的 `service_error` 訊息開頭（`mcp_port.rs` 的 `on_down`）。 */
const HOST_WENT_AWAY = '宿主斷線';

/** 這一層用到的橋：葉子手上的 `PairClient`。 */
export interface McpBridgeClient {
  call(method: string, payload: Json, options?: PairCallOptions): Promise<Json>;
}

/** {@link createCompositionMcpLink} 的成品。 */
export interface CompositionMcpLink {
  /** 葉子連上橋之後交進來；之前發的呼叫等到這一刻才送。 */
  connect(client: McpBridgeClient): void;
  /** 宿主門面：`mcp/client` 走橋，其餘交給 `fallback`。 */
  bridge(fallback: HostBridge): HostBridge;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 橋上來的錯換成外掛分流用的碼。 */
function hostErrorOf(error: unknown): unknown {
  if (error instanceof PairSendError) {
    return new HostCallError(
      'host_unavailable',
      `組合行程的橋現在送不了（${error.reason}）：${error.message}`,
    );
  }
  if (error instanceof PairPeerGoneError) {
    return new HostCallError('host_lost', `組合行程的橋斷了：${error.message}`);
  }
  if (error instanceof PairCallError) {
    if (error.code === 'unknown_method') {
      return new HostCallError(
        'host_absent',
        `組合行程沒有 ${error.message}：它沒帶 --host-socket，組合模式的 MCP 只經宿主連`,
      );
    }
    if (error.code === 'busy' || error.message.startsWith(HOST_NOT_CONNECTED)) {
      return new HostCallError('host_unavailable', error.message);
    }
    if (error.code === 'service_error' && error.message.startsWith(HOST_WENT_AWAY)) {
      return new HostCallError('host_lost', error.message);
    }
    return new HostCallError(error.code, error.message);
  }
  return error;
}

/** `mcp_open` 收尾的 `{ binding, ready }`。 */
function openedOf(value: Json): { readonly binding: number; readonly ready: Json } {
  if (isRecord(value) && Number.isSafeInteger(value.binding) && isRecord(value.ready)) {
    return { binding: value.binding as number, ready: value.ready as Json };
  }
  throw new HostCallError('service_error', '組合行程的 mcp_open 收尾不是 { binding, ready }');
}

/**
 * @param waitMs - 組合行程還沒連上宿主時，`mcp_open` 最多等多久再回 `host_unavailable`。
 * @returns 一條還沒連上的出口；{@link CompositionMcpLink.connect} 之後才會送。
 */
export function createCompositionMcpLink(waitMs = DEFAULT_HOST_WAIT_MS): CompositionMcpLink {
  let connect: (client: McpBridgeClient) => void = () => undefined;
  const connected = new Promise<McpBridgeClient>((resolve) => {
    connect = resolve;
  });
  /** 本地配給 `open` 的編號 → 組合行程的 `binding`（`ready` 之後才有）。 */
  const bindings = new Map<number, number>();
  let nextId = 0;

  async function open(
    payload: unknown,
    options: Parameters<HostBridge['call']>[3] = {},
  ): Promise<Json> {
    const server = isRecord(payload) ? payload.server : undefined;
    const name = isRecord(server) ? server.serverName : undefined;
    if (typeof name !== 'string') {
      throw new HostCallError('bad_payload', '組合模式的 open 要有 server.serverName');
    }
    const elicitation = isRecord(payload) && payload.elicitation === true;
    const id = (nextId += 1);
    options.onId?.(id);
    const client = await connected;
    const { signal } = options;
    const deadline = Date.now() + waitMs;
    let delay = RETRY_FIRST_MS;
    let opened: { readonly binding: number; readonly ready: Json } | undefined;
    while (opened === undefined) {
      try {
        opened = openedOf(
          await client.call(
            MCP_OPEN_METHOD,
            { name, elicitation },
            {
              ...(signal !== undefined && { signal }),
              onChunk: (piece) => options.onChunk?.(piece),
            },
          ),
        );
      } catch (error: unknown) {
        if (!notConnected(error) || Date.now() + delay > deadline) throw hostErrorOf(error);
        try {
          await sleep(delay, undefined, signal === undefined ? {} : { signal });
        } catch {
          throw new HostCallError('cancelled', '呼叫端取消了');
        }
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      }
    }
    const { binding } = opened;
    const release = () => {
      bindings.delete(id);
      void client.call(MCP_RELEASE_METHOD, { binding }).catch(() => undefined);
    };
    if (signal?.aborted === true) {
      release();
      throw new HostCallError('cancelled', '呼叫端取消了');
    }
    bindings.set(id, binding);
    try {
      options.onChunk?.({ ready: opened.ready });
    } catch (error: unknown) {
      release();
      throw error;
    }
    return new Promise<Json>((_resolve, reject) => {
      const onAbort = () => {
        release();
        reject(new HostCallError('cancelled', '呼叫端取消了'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      client
        .call(
          MCP_WATCH_METHOD,
          { binding },
          {
            onChunk: (state) => options.onChunk?.({ state: { hidden: state === 'hidden' } }),
          },
        )
        .then(() => new HostCallError('host_lost', '組合行程那邊這個綁定結束了'), hostErrorOf)
        .then((error) => {
          signal?.removeEventListener('abort', onAbort);
          bindings.delete(id);
          reject(error);
        });
    });
  }

  async function invoke(
    payload: unknown,
    options: Parameters<HostBridge['call']>[3] = {},
  ): Promise<Json> {
    const fields = isRecord(payload) ? payload : {};
    const binding = typeof fields.open === 'number' ? bindings.get(fields.open) : undefined;
    if (binding === undefined) {
      throw new HostCallError('bad_payload', `open ${String(fields.open)} 不是這條橋上還在的綁定`);
    }
    options.onId?.((nextId += 1));
    const client = await connected;
    const { signal, onChunk } = options;
    try {
      return await client.call(
        MCP_CALL_METHOD,
        { binding, method: fields.method as Json, params: fields.params as Json },
        {
          ...(signal !== undefined && { signal }),
          ...(onChunk !== undefined && { onChunk: (piece: string) => onChunk(piece) }),
        },
      );
    } catch (error: unknown) {
      throw hostErrorOf(error);
    }
  }

  return {
    connect: (client) => connect(client),
    bridge: (fallback) => ({
      call: (service, method, payload, options) => {
        if (service !== MCP_SERVICE) return fallback.call(service, method, payload, options);
        if (method === 'open') return open(payload, options);
        if (method === 'call') return invoke(payload, options);
        return Promise.reject(
          new HostCallError('unknown_method', `組合模式的 ${MCP_SERVICE} 沒有 ${method}`),
        );
      },
      onReady: (listener) => fallback.onReady(listener),
      onEvent: (service, listener) => fallback.onEvent(service, listener),
    }),
  };
}

/**
 * 組合模式下憑證引用的占位值。值在宿主 `open` 當下才從受管憑證檔代入（`docs/host-mcp.md`〈插件與服務〉），葉子拿不到；
 * 外掛連線之前一律先解引用，這裡讓那一步過去，成品（{@link compositionMcpInterface} 的列）只帶名字，占位值不會送出。
 */
const CREDENTIAL_HELD_BY_HOST = 'credential-held-by-the-host';

/**
 * 組合模式下 mcp 那一列經 `consumes` 取的五個介面（`kernel-tree.ts` 的 `MCP_HOST_INTERFACE_NAMES`），跟 thread 物件無關：
 *
 * - `mcp.host-row@1`：只交 `serverName`，網址、command 與憑證留在宿主的 `servers` 表。
 * - `mcp.credentials@1`：每個引用都回占位值（見 {@link CREDENTIAL_HELD_BY_HOST}）。
 * - `mcp.pool@1`、兩個包裝：沒有。連線池在宿主；標了包裝的列在宿主是不能用，`open` 回錯，這一列連不上。
 *
 * @returns 那個名字的值；不是這五個之一回 `undefined`。
 */
export function compositionMcpInterface(name: string): unknown {
  if (name === MCP_HOST_ROW_SERVICE) {
    return (config: { readonly serverName: string }) => ({ serverName: config.serverName });
  }
  if (name === MCP_CREDENTIALS_SERVICE) return { resolve: () => CREDENTIAL_HELD_BY_HOST };
  return undefined;
}
