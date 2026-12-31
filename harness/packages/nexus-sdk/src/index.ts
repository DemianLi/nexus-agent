/**
 * `@nexus/sdk`：插件規範的最小切片（決議 §3-4 第 10、12、14、15 條）。
 *
 * 外部插件只相依這個套件與服務定義套件（例如 `@nexus/tools`），不相依 `@nexus/core`（第 17 條）。
 * 規範全文見 [`docs/internals/plugin-contract.md`](../../../../docs/internals/plugin-contract.md)。
 *
 * @module
 */

export {
  CODE_RELOADS,
  CONTRACTS,
  CONFIG_RELOADS,
  REQUIRED_FIELDS,
  contractOf,
  ManifestError,
  defineManifest,
  effectiveReload,
  isStrictObjectSchema,
  validateManifest,
} from './manifest.js';
export type {
  CodeReload,
  Contract,
  ConfigReload,
  Consume,
  Manifest,
  ManifestIssue,
  Provide,
  Reload,
} from './manifest.js';

export { HOOKS, HOOK_RESTRICTS, NO_VALUE, defineHooks, restrictsTools } from './hooks.js';
export type {
  HookContract,
  HookName,
  HookOutput,
  ReadonlyDeep,
  ToolExecuteOutcome,
  ToolGateMatch,
  ToolGateReasonPart,
  ToolGateRule,
  ToolGateRuleSet,
} from './hooks.js';

export { versionIntervals } from './version-range.js';
export type { VersionInterval, VersionTriple } from './version-range.js';

export { defineToken, injectOf, need, optionalService, service } from './token.js';
export type { Need, ServiceToken } from './token.js';

export { ContractError } from './contract-error.js';
export type { ContractIntercept } from './contract.js';

export { FIBER_STATE, fiberOf, missingServices } from './fiber.js';
export type { ConformanceCheck, ConformanceFailure, ConformanceTarget } from './conformance.js';

export { checkSharedAcrossThreads } from './shared-across-threads.js';
export type {
  SharedAcrossThreadsCheck,
  SharedAcrossThreadsFailure,
  SharedAcrossThreadsTarget,
  ThreadStep,
} from './shared-across-threads.js';
