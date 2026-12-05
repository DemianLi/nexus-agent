/**
 * `@nexus/mcp-pool`——MCP 的連線層與行程級的連線池，宿主側的套件。
 *
 * 宿主（`harness/apps/harness`）從這裡建池、判斷哪幾個 header 是憑證；`@nexus/plugin-mcp` 向池取用，沒有池時用同一段連線
 * 程式自己連。這個套件不相依任何插件；測試起的夾具 server 檔放在 `@nexus/plugin-mcp`。
 *
 * @module
 */

export { McpConnectionPool, poolKey } from './pool.js';
export type { Acquired, McpConnectionPoolOptions, SharedConnection } from './pool.js';
export {
  AUTHORIZATION_HEADER_NAMES,
  CREDENTIAL_REF_PATTERN,
  envValueSchema,
  headerValueSchema,
  hostHeaders,
  redactorFor,
  resolveCredentials,
} from './credentials.js';
export type {
  HostHeaders,
  McpCredentialUse,
  McpCredentials,
  ResolvedCredentials,
} from './credentials.js';
export {
  attemptsOn,
  closeGeneration,
  connectGeneration,
  generationOf,
  isRequestTimeout,
  isSessionExpired,
  openClient,
  probeLiveness,
  redactedUrl,
  withUrlScrubbing,
} from './connection.js';
export type {
  Attempts,
  Generation,
  Listed,
  ListedGeneration,
  RequestOptions,
  SdkClient,
  ToolCall,
} from './connection.js';
export { GENERATION_CLOSE_TIMEOUT_MS, reconnectSchema, Supervisor } from './supervisor.js';
export type { ReconnectPolicy, SupervisorHooks } from './supervisor.js';
export { createRedactor, NO_REDACTION, PLACEHOLDER, scrubbedCopy } from './redact.js';
export type { Redactor } from './redact.js';
export type { McpHttpTarget, McpServerConfig, McpStdioTarget } from './config.js';
export { CITE_RESOURCE_LINKS } from './project-content.js';
