/**
 * 前台對宿主的 MCP 連線控制（[#3608](https://github.com/DemianLi/nexus-agent/issues/3608)）：叫宿主 `mcp/client` 的 `control`。
 * 宿主只放行前台這個角色（`docs/host-mcp.md`〈連線池〉），所以用前台自己的宿主連線，不經監督行程或組合行程。
 *
 * - 第一次叫才連，之後留著這條連線；斷了由連線自己重連。
 * - token 在監督行程的 `hello` 裡給，叫的當下才讀：還沒拿到就回 `unavailable`。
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
