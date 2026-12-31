/**
 * `@nexus/mcp-pool`——MCP 的連線層與行程級的連線池，宿主側的套件。
 *
 * 宿主（`harness/apps/harness`）從這裡建池、判斷哪幾個 header 是憑證；`@nexus/plugin-mcp` 向池取用，沒有池時用同一段連線
 * 程式自己連。這個套件不相依任何插件；測試起的夾具 server 檔放在 `@nexus/plugin-mcp`。
 *
 * @module
 */

export { McpConnectionPool } from './pool.js';
export type { Acquired, McpConnectionPoolOptions } from './pool.js';
export {
  AUTHORIZATION_HEADER_NAMES,
  CREDENTIAL_REF_PATTERN,
  envValueSchema,
  headerValueSchema,
  authorizationReferenceAdvice,
  hostHeaders,
  redactorFor,
  resolveCredentials,
} from './credentials.js';
export type { McpCredentialUse, McpCredentials, ResolvedCredentials } from './credentials.js';
export {
  attemptsOn,
  closeGeneration,
  connectGeneration,
  generationOf,
  openClient,
  probeLiveness,
  withUrlScrubbing,
} from './connection.js';
export type { Attempts, Generation, RequestOptions, SdkClient } from './connection.js';
export {
  callFailureOf,
  isMcpFailureKind,
  isRequestTimeout,
  isSessionExpired,
  MCP_FAILURE_CODES,
  McpCallFailure,
  mcpFailureResult,
} from './call-failure.js';
export type { McpFailureDetails, McpFailureKind } from './call-failure.js';
export { reconnectSchema, Supervisor } from './supervisor.js';
export type { ReconnectPolicy } from './supervisor.js';
export { createRedactor, NO_REDACTION } from './redact.js';
export type { Redactor } from './redact.js';
export { CITE_RESOURCE_LINKS } from './project-content.js';
export { hideInvalidHeaderNames, McpHeaderNameError } from './header-name.js';
export { MCP_HTTP_URL_PATTERN } from './http-url.js';
export { McpUnreachableError } from './unreachable.js';
