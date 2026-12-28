/**
 * 宿主 `mcp/client` 的 `control` 只放行前台這個角色（`docs/internals/mcp-host.md`〈插件與服務〉），所以用前台自己的宿主連線，不經監督行程或組合行程。
 *
 * @module
 */

import { HostCallError, createHostBridge, type HostBridgeHandle } from '@nexus/host-bridge';
import { McpConnectionSchema } from '@nexus/wire';
import type { McpConnection, McpServerActionName } from '@nexus/wire';
import { z } from 'zod';

import { connectHost } from '../host-client.js';

export type McpControlAction = 'status' | McpServerActionName;

/** 宿主做不了（`refused`，帶宿主的原因）或叫不到宿主（`unavailable`）。 */
export class McpControlError extends Error {
  override readonly name = 'McpControlError';

  constructor(
    readonly kind: 'refused' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

export interface McpAdminHost {
  /**
   * 對池裡叫 `server` 的每一份做 `action`，回做完之後每一份的狀態；池裡還沒有這台時查狀態回空陣列。
   *
   * @throws {@link McpControlError}
   */
  control(server: string, action: McpControlAction): Promise<readonly McpConnection[]>;
  close(): void;
}

export interface McpAdminHostOptions {
  readonly hostSocket: string;
  /** 監督行程的 `hello` 帶來的 token；還沒收到是 `undefined`。 */
  readonly token: () => string | undefined;
  readonly log: (line: string) => void;
}

const ReportSchema = z.array(McpConnectionSchema);

export function createMcpAdminHost(options: McpAdminHostOptions): McpAdminHost {
  let handle: HostBridgeHandle | undefined;
  let client: { close(): void } | undefined;

  function bridge(): HostBridgeHandle {
    if (handle !== undefined) return handle;
    const token = options.token();
    if (token === undefined) throw new McpControlError('unavailable', '還沒拿到連宿主的 token');
    handle = createHostBridge();
    client = connectHost({
      hostSocket: options.hostSocket,
      token,
      log: options.log,
      bridge: handle,
    });
    return handle;
  }

  return {
    async control(server, action) {
      let ok: unknown;
      try {
        ok = await bridge().bridge.call('mcp/client', 'control', { server, action });
      } catch (error) {
        if (error instanceof McpControlError) throw error;
        if (error instanceof HostCallError && error.code === 'service_error') {
          throw new McpControlError('refused', error.message);
        }
        throw new McpControlError(
          'unavailable',
          error instanceof Error ? error.message : String(error),
        );
      }
      const report = ReportSchema.safeParse(ok);
      if (!report.success) throw new McpControlError('unavailable', '宿主回的狀態讀不懂');
      return report.data;
    },
    close() {
      client?.close();
    },
  };
}

/**
 * 前台用的那一台：`single` 沒有前台、也沒有宿主，回 `undefined`，路由據此回 unsupported。
 *
 * @param front - per-thread 的前台；`single` 是 `undefined`。`hostToken` 叫的當下才讀。
 */
export function frontMcpAdminHost(
  front: { readonly supervisor: { readonly hostToken: string | undefined } } | undefined,
  hostSocket: string,
): McpAdminHost | undefined {
  if (front === undefined) return undefined;
  return createMcpAdminHost({
    hostSocket,
    token: () => front.supervisor.hostToken,
    log: () => undefined,
  });
}
