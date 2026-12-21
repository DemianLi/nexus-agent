import type { McpConnection, McpConnectionStatus, McpServerActionName } from '@nexus/wire';

import type { McpAdminFailure } from '@/features/mcp-admin/api';

export const MCP_ADMIN_COPY = {
  open: 'MCP 連線',
  title: 'MCP 連線',
  description: '連線整台主機共用，操作會影響所有對話。',
  list: 'MCP server 清單',
  loading: '正在讀取連線狀態…',
  notConnected: '還沒連線',
  retry: '重試',
} as const;

export const ACTION_LABEL: Readonly<Record<McpServerActionName, string>> = {
  reconnect: '重連',
  disable: '停用',
  enable: '啟用',
};

const STATUS_LABEL: Readonly<Record<McpConnectionStatus, string>> = {
  connecting: '連線中',
  connected: '已連線',
  reconnecting: '重連中',
  'gave-up': '放棄重連',
  unclosed: '沒關乾淨',
  disabled: '已停用',
};

/** 一份連線的狀態字；連線中、重連中帶第幾次。 */
export function statusText(connection: McpConnection): string {
  const label = STATUS_LABEL[connection.status];
  return connection.attempt === null
    ? label
    : `${label}（第 ${String(connection.attempt)}／${String(connection.maxAttempts)} 次）`;
}

export const FAILURE_TEXT: Readonly<Record<McpAdminFailure, string>> = {
  'signed-out': '登入已失效，請重新登入。',
  forbidden: '你不能管理 MCP 連線。',
  unsupported: '這台主機沒有共用的 MCP 連線。',
  'not-found': '清單上已經沒有這台，清單已重新讀取。',
  refused: '沒有做成。',
  unavailable: '沒有做成，請稍後再試。',
  offline: '連不上伺服器，請檢查網路後再試。',
  failed: '沒有做成，請稍後再試。',
};
