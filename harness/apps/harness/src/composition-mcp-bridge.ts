/**
 * 組合模式下葉子的 MCP 出口（#2699）：連線與呼叫由 Rust 組合行程經它自己在宿主上的連線代發，葉子只經橋叫
 * `mcp_open`、`mcp_call`、`mcp_watch`、`mcp_release`（`host/src/composition/mcp_port.rs`，`docs/internals/mcp-host.md`〈組合行程代發〉），
 * 送的只有 server 的名字。
 *
 * 外掛（`@nexus/plugin-mcp` 的 `host-pool.ts`）看到的仍是宿主門面那一面：`mcp/client` 的 `open` 是掛著的綁定、`call` 指到 `open` 的編號。
 * 這裡把兩面對起來：
 *
 * - `open`：送 `mcp_open{name}`，清單塊原樣轉；橋收尾（帶 `binding`）時轉一塊 `{ready}`，接著 `mcp_watch` 把 `hidden`／`shown` 轉成 `{state}` 塊。
 *   這一次呼叫跟宿主那邊一樣不收尾：取消（`signal`）時送 `mcp_release`；綁定在組合行程那邊結束（宿主斷線、被放掉）時以 `host_lost` 結算，外掛照舊重新 `open`。
 * - `call`：`open` 欄位是上面配給 `open` 的本地編號，換成 `binding` 送 `mcp_call`，等重連的額度（`wait`）原樣帶；收尾的值（含宿主判的失敗）原樣回。綁定已經沒了回 `bad_payload`，外掛照舊換新綁定再送。
 *   給了 `logs` 時，`tools/call` 另帶 `log`：記著這次呼叫的那份日誌的把手，照 `caller` 找；那份日誌有行交不出去時帶 `null`，找不到就不帶，兩種開了核准檢查的組合行程都會拒絕。
 * - 錯誤碼對到外掛分流用的：送不出去（橋已經斷了，或組合行程沒連上宿主）是 `host_unavailable`；名額滿或暫停收是 `busy`；送出去之後橋斷了或宿主斷線是 `host_lost`；
 *   組合行程沒有這幾個 method（沒帶 `--host-socket`，沒有宿主）是 `host_absent`；其餘原樣帶組合行程的。
 * - `mcp/client` 以外的服務照舊交給 `fallback`（對話行程自己的宿主門面）。
 *
 * @module
 */

import {
  HostCallError,
  PAIR_MAX_FRAME,
  PairCallError,
  PairPeerGoneError,
  PairProtocolError,
  PairSendError,
  type HostBridge,
  type Json,
  type PairCallOptions,
} from '@nexus/host-bridge';
import { callSessionId } from '@nexus/core';
import { MCP_HTTP_URL_PATTERN } from '@nexus/mcp-pool';
import type { McpHostRowBuilder } from '@nexus/plugin-mcp';
import { MCP_CREDENTIALS_SERVICE, MCP_HOST_ROW_SERVICE } from '@nexus/tools';

import type { SessionLogHandles } from './composition-session-store.js';

const MCP_SERVICE = 'mcp/client';
const MCP_PLUGIN = '@nexus/plugin-mcp';

export const MCP_OPEN_METHOD = 'mcp_open';
export const MCP_CALL_METHOD = 'mcp_call';
export const MCP_WATCH_METHOD = 'mcp_watch';
export const MCP_RELEASE_METHOD = 'mcp_release';

/** 橋暫停或太忙，`mcp_release` 送不出去時隔多久再送（毫秒）。 */
const RELEASE_RETRY_MS = 50;

const HOST_NOT_CONNECTED = '組合行程沒連上宿主';
const HOST_WENT_AWAY = '宿主斷線';

export interface McpBridgeClient {
  call(method: string, payload: Json, options?: PairCallOptions): Promise<Json>;
}

export interface CompositionMcpLink {
  /** 葉子連上橋之後交進來；之前發的呼叫等到這一刻才送。 */
  connect(client: McpBridgeClient): void;
  /** 宿主門面：`mcp/client` 走橋，其餘交給 `fallback`。 */
  bridge(fallback: HostBridge): HostBridge;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hostErrorOf(error: unknown): unknown {
  if (error instanceof PairSendError) {
    if (error.reason === 'busy' || error.reason === 'paused') {
      return new HostCallError(
        'busy',
        `組合行程的橋現在送不了（${error.reason}）：${error.message}`,
      );
    }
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
    if (error.message.startsWith(HOST_NOT_CONNECTED)) {
      return new HostCallError('host_unavailable', error.message);
    }
    if (error.code === 'service_error' && error.message.startsWith(HOST_WENT_AWAY)) {
      return new HostCallError('host_lost', error.message);
    }
    return new HostCallError(error.code, error.message);
  }
  return error;
}

/** 放掉一個綁定。橋暫停或太忙就等一下再送，不然組合行程那邊一直佔著一個名額；別的錯是橋或綁定已經沒了。 */
async function released(client: McpBridgeClient, binding: number): Promise<void> {
  for (;;) {
    try {
      await client.call(MCP_RELEASE_METHOD, { binding });
      return;
    } catch (error: unknown) {
      const later =
        error instanceof PairSendError && (error.reason === 'busy' || error.reason === 'paused');
      if (!later) return;
      await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_MS).unref());
    }
  }
}

function unsentForItsContent(error: unknown): boolean {
  return (
    (error instanceof PairSendError && error.reason === 'too_large') ||
    error instanceof PairProtocolError
  );
}

function openedOf(value: Json): { readonly binding: number; readonly ready: Json } {
  if (isRecord(value) && Number.isSafeInteger(value.binding) && isRecord(value.ready)) {
    return { binding: value.binding as number, ready: value.ready as Json };
  }
  throw new HostCallError('service_error', '組合行程的 mcp_open 收尾不是 { binding, ready }');
}

/** `work` 的結果；`signal` 先舉起就以 `cancelled` 拒絕，不等它。 */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new HostCallError('cancelled', '呼叫端取消了'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function createCompositionMcpLink(logs?: Pick<SessionLogHandles, 'of'>): CompositionMcpLink {
  let connect: (client: McpBridgeClient) => void = () => undefined;
  const connected = new Promise<McpBridgeClient>((resolve) => {
    connect = resolve;
  });
  const bindings = new Map<number, number>();
  /** 最後一次放掉，照 server 名：同一台等它放完才開新的，不同時佔兩份。 */
  const releasing = new Map<string, Promise<void>>();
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
    await releasing.get(name);
    const { signal } = options;
    let opened: { readonly binding: number; readonly ready: Json };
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
      throw hostErrorOf(error);
    }
    const { binding } = opened;
    const release = () => {
      bindings.delete(id);
      releasing.set(name, released(client, binding));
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
        .then(
          () => new HostCallError('host_lost', '組合行程那邊這個綁定結束了'),
          (error: unknown) => {
            // watch 沒成立，綁定可能還在；放兩次不是錯。
            release();
            return hostErrorOf(error);
          },
        )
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
    const bound = (): number => {
      const binding = typeof fields.open === 'number' ? bindings.get(fields.open) : undefined;
      if (binding === undefined) {
        throw new HostCallError(
          'bad_payload',
          `open ${String(fields.open)} 不是這條橋上還在的綁定`,
        );
      }
      return binding;
    };
    bound();
    options.onId?.((nextId += 1));
    const client = await connected;
    const { signal, onChunk, callId } = options;
    const session = fields.method === 'tools/call' ? callSessionId(options.caller) : undefined;
    const log =
      logs === undefined || session === undefined
        ? undefined
        : await unlessAborted(logs.of(session), signal);
    const binding = bound();
    const send = (extra: { readonly callId?: string }) =>
      client.call(
        MCP_CALL_METHOD,
        {
          binding,
          method: fields.method as Json,
          params: fields.params as Json,
          ...(fields.wait !== undefined && { wait: fields.wait as Json }),
          ...(log !== undefined && { log }),
          ...extra,
        },
        {
          ...(signal !== undefined && { signal }),
          ...(onChunk !== undefined && { onChunk: (piece: string) => onChunk(piece) }),
        },
      );
    try {
      if (typeof callId !== 'string' || callId.length > PAIR_MAX_FRAME) return await send({});
      try {
        return await send({ callId });
      } catch (error: unknown) {
        if (!unsentForItsContent(error)) throw error;
        return await send({});
      }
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

const CREDENTIAL_HELD_BY_HOST = 'credential-held-by-the-host';

const COMPOSITION_HOST_ROW: McpHostRowBuilder = Object.assign(
  (config: { readonly serverName: string }) => ({ serverName: config.serverName }),
  { sandboxedByHost: true as const },
);

/** @returns 組合模式下 mcp 那一列取的介面值：只有宿主列（標 `sandboxedByHost`）與憑證（占位值）有值，其餘名字是 `undefined`。 */
export function compositionMcpInterface(name: string): unknown {
  if (name === MCP_HOST_ROW_SERVICE) return COMPOSITION_HOST_ROW;
  if (name === MCP_CREDENTIALS_SERVICE) return { resolve: () => CREDENTIAL_HELD_BY_HOST };
  return undefined;
}

export const MCP_URL_HELD_BY_HOST = 'https://url-held-by-the-host.invalid/';

const INVALID_MCP_URL_HELD_BY_HOST = 'url-held-by-the-host';

/**
 * @returns 新陣列：`@nexus/plugin-mcp` 列的 `connection.url` 換成占位值，原網址過得了 `MCP_HTTP_URL_PATTERN` 的換成
 *   `MCP_URL_HELD_BY_HOST`，過不了的換成一樣過不了的值；其餘列原樣回同一個物件，傳入的條目不改。
 */
export function withMcpUrlsHeldByHost<
  T extends { readonly name: string; readonly config?: unknown },
>(entries: readonly T[]): T[] {
  return entries.map((entry) => {
    if (entry.name !== MCP_PLUGIN || !isRecord(entry.config)) return entry;
    const { connection } = entry.config;
    if (!isRecord(connection) || typeof connection.url !== 'string') return entry;
    const url = MCP_HTTP_URL_PATTERN.test(connection.url)
      ? MCP_URL_HELD_BY_HOST
      : INVALID_MCP_URL_HELD_BY_HOST;
    return { ...entry, config: { ...entry.config, connection: { ...connection, url } } };
  });
}
