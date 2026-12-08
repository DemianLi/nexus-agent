/**
 * 產品用哪一支 {@link ToolLauncher}：Linux 一律經 spawner，
 * 非 Linux 沒有沙箱後端，只有 `danger-full-access` 直接 spawn，其餘回 `sandbox-unavailable`。
 *
 * 這裡沒有關掉沙箱的開關。測試設施在 `test-home.setup.ts` 換掉 {@link productToolLauncher}。
 *
 * @module
 */

import { fileURLToPath } from 'node:url';

import { findNativeBinary } from './native-binary.js';
import { SPAWNER_PATH } from './sandbox-protocol.js';
import { SpawnerSupervisor } from './sandbox-spawner-client.js';
import { directToolLauncher } from './tool-process.js';
import type { ToolLauncher } from './tool-process.js';

/** spawner 的 `landlock::WANTED_ABI`。 */
const WANTED_LANDLOCK_ABI = 6;

let report: (line: string) => void = (line) => console.error(line);

/** 沙箱的診斷往哪裡講。serve 接到伺服器日誌；沒接就是 stderr。 */
export function reportSandboxTo(log: (line: string) => void): void {
  report = log;
}

/** 講一句沙箱的診斷，去處同 {@link reportSandboxTo}。 */
export function reportSandbox(line: string): void {
  report(line);
}

/** 從這個模組往上找產物裡的 spawner；找法與舊位置報錯見 {@link findNativeBinary}。 */
export function findSpawnerBinary(from = fileURLToPath(import.meta.url)): string | undefined {
  return findNativeBinary(from, SPAWNER_PATH);
}

/** 依平台選。`binary` 找不到時每次都回 `sandbox-unavailable`，不退回直接 spawn。 */
export function selectToolLauncher(
  platform: NodeJS.Platform,
  binary: string | undefined,
  direct: ToolLauncher = directToolLauncher,
): ToolLauncher {
  if (platform !== 'linux') {
    return (request) =>
      request.mode === 'danger-full-access'
        ? direct(request)
        : Promise.resolve('sandbox-unavailable');
  }
  if (binary === undefined) return () => Promise.resolve('sandbox-unavailable');
  spawner = new SpawnerSupervisor({ binary, log: (line) => report(line) });
  return spawner.launch;
}

let spawner: SpawnerSupervisor | undefined;
let product: ToolLauncher | undefined;

/** 這個行程共用的那一支：一個行程一個 spawner，不是一條 thread 一個。 */
export function productToolLauncher(): ToolLauncher {
  product ??= selectToolLauncher(process.platform, findSpawnerBinary());
  return product;
}

/** serve 起動時講的那一行：`landlockAbi` 是 spawner 回報的，起不來是 `undefined`。 */
export function formatSandboxStatus(
  platform: NodeJS.Platform,
  binary: string | undefined,
  landlockAbi: number | undefined,
): string {
  if (platform !== 'linux')
    return '沙箱：這個平台沒有沙箱後端，grep、glob 與改動卡的 git 只有 danger-full-access 跑得了';
  if (binary === undefined) return '沙箱：找不到 spawner，grep、glob 與改動卡的 git 跑不了';
  if (landlockAbi === undefined)
    return '沙箱：spawner 起不來，grep、glob 與改動卡的 git 跑不了，原因見上一行';
  if (landlockAbi < 1) {
    return '沙箱：這台主機沒有 Landlock，grep、glob 與改動卡的 git 只有 danger-full-access 跑得了';
  }
  if (landlockAbi < WANTED_LANDLOCK_ABI) {
    return `沙箱：Landlock ABI ${String(landlockAbi)}，只有部分強制（完整強制要 ABI ${String(WANTED_LANDLOCK_ABI)}）`;
  }
  return `沙箱：Landlock ABI ${String(landlockAbi)}，完整強制`;
}

/** 監督行程設給前台的環境變數（監督行程的 `CONVERSATION_LANDLOCK_ENV`）：對話行程的 Landlock 用的 ABI。 */
export const CONVERSATION_LANDLOCK_ENV = 'NEXUS_CONVERSATION_LANDLOCK_ABI';

/**
 * serve 起動時講對話行程那一行（#2698）：只有 per-thread、監督行程有上寫入限制時，它才設 {@link CONVERSATION_LANDLOCK_ENV}；沒設（single）回 `undefined`，不講。
 * 核心沒有 Landlock 或 ABI 不到 6 時對話行程照起，這一行講清楚（監督行程另寫一筆稽核）。
 */
export function formatConversationSandboxStatus(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = env[CONVERSATION_LANDLOCK_ENV];
  if (raw === undefined) return undefined;
  const abi = Number(raw);
  if (!Number.isInteger(abi) || abi < 1) {
    return '對話行程：這台主機沒有 Landlock，對話行程沒有核心級的寫入限制（照起，監督行程的稽核記了一筆）';
  }
  if (abi < WANTED_LANDLOCK_ABI) {
    return `對話行程：Landlock ABI ${String(abi)}，寫入限制只有部分強制（完整強制要 ABI ${String(WANTED_LANDLOCK_ABI)}；照起，監督行程的稽核記了一筆）`;
  }
  return `對話行程：寫入受 Landlock 限制（ABI ${String(abi)}），只准寫進寫根`;
}

/** 起 spawner，回這台主機的狀態行。 */
export async function productSandboxStatus(): Promise<string> {
  productToolLauncher();
  const binary = process.platform === 'linux' ? findSpawnerBinary() : undefined;
  return formatSandboxStatus(process.platform, binary, await spawner?.landlockAbi());
}
