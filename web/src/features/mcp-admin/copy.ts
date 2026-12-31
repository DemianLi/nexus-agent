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
  uncertain: '不確定有沒有做成，請看更新後的狀態。',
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
  'gave-up': '連不上',
  unclosed: '沒關乾淨',
  disabled: '已停用',
};

/** 「連不上」後面接的：宿主說會不會自己再試。沒說就只寫連不上。 */
const RETRY_LABEL: Readonly<Record<NonNullable<McpConnection['retry']>, string>> = {
  stopped: '，已停止重試',
  scheduled: '，仍在定時重試',
  'on-demand': '，有人使用時再試',
};

const OTHER_REASON = '連線失敗，詳細原因在伺服器日誌';

const withStatus = (httpStatus: number | undefined): string =>
  httpStatus === undefined ? '' : `（HTTP ${String(httpStatus)}）`;

const REASON_TEXT = new Map<string, (httpStatus: number | undefined) => string>([
  ['refused', () => '連線被拒，服務或代理可能沒有啟動'],
  ['unreachable', () => '建立連線失敗，請檢查主機名稱、網路、TLS 與代理'],
  ['timeout', () => '連線逾時，對方沒有在期限內回應'],
  ['auth', (httpStatus) => `認證失敗${withStatus(httpStatus)}，請檢查這台的憑證與權限`],
  ['http', (httpStatus) => `對方回了錯誤${withStatus(httpStatus)}`],
  ['command-not-found', () => '啟動不了：指令、工作目錄或直譯器不存在'],
  ['spawn-failed', () => '指令啟動不了'],
  ['closed', () => '還沒連好，對方就中斷了'],
  ['protocol', () => '對方的回應不能用'],
  ['lost', () => '連上之後斷線'],
  ['unclosed', () => '舊連線沒有關乾淨'],
]);

const two = (value: number): string => String(value).padStart(2, '0');

/** 瀏覽器時區的時分秒，例如 `14:03:27`。 */
export function clockText(at: number): string {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function dateText(at: number): string {
  const date = new Date(at);
  return `${String(date.getFullYear())}/${two(date.getMonth() + 1)}/${two(date.getDate())}`;
}

/** 這一份上次失敗的時間與原因；已連線、已停用、沒失敗過是 `undefined`。代碼不認得時指向伺服器日誌。 */
export function failureText({ status, failure }: McpConnection): string | undefined {
  if (!failure || status === 'connected' || status === 'disabled') return undefined;
  const reason = REASON_TEXT.get(failure.code)?.(failure.httpStatus) ?? OTHER_REASON;
  return `上次失敗 ${dateText(failure.at)} ${clockText(failure.at)}：${reason}`;
}

export function staleText(readAt: number): string {
  return `更新失敗，以下是 ${clockText(readAt)} 的狀態`;
}

export function statusText(connection: McpConnection): string {
  const retry = connection.status === 'gave-up' && connection.retry;
  const label = STATUS_LABEL[connection.status] + (retry ? RETRY_LABEL[retry] : '');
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
  timeout: '伺服器沒有在 10 秒內回應，請稍後再試。',
  failed: '沒有做成，請稍後再試。',
};
