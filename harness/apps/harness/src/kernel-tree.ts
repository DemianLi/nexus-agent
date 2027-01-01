/**
 * 組合行程的期望樹：
 * serve 帶 `--composition` 時，啟動器把「宿主提供哪些服務」寫成檔、用 `--composition-arg --tree <檔>` 交給組合行程；
 * 清單上 `contract: 'v2'` 的列則由對話行程在每次讀清單時經橋送 `tree` 給組合行程（`leaf-tree.ts` 的 `#commitKernel`）。
 *
 * 內核的 `Spec::from_manifest` 只收它認得的欄位，所以這裡把 manifest 轉成那個形狀，**不另寫第二份**。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';

import { encodePairMessage, PairProtocolError } from '@nexus/host-bridge';
import type { Json } from '@nexus/host-bridge';
import { versionIntervals } from '@nexus/sdk';
import type { Manifest, VersionInterval } from '@nexus/sdk';
import { definitionFrameOf } from '@nexus/sdk/v2';
import { agentLoopToken } from '@nexus/agent-loop';
import { approvalChannelToken } from '@nexus/approval-channel';
import { commandsToken } from '@nexus/commands';
import { fsToken } from '@nexus/fs';
import { projectionsToken } from '@nexus/projections';
import { sessionDurabilityToken, sessionLookupToken } from '@nexus/session';
import { skillSourcesToken } from '@nexus/skills';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
  toolsToken,
} from '@nexus/tools';

import { relativeSite } from './call-site.js';

/** 檔名；放在 harness home，每次啟動整份重寫，同 `host-plugins.json`。 */
export const KERNEL_TREE_FILE = 'composition-tree.json';

export interface KernelHostService {
  readonly name: string;
  readonly version: string;
}

const hostServiceOf = (token: KernelHostService): KernelHostService => ({
  name: token.name,
  version: token.version,
});

const memoryService: KernelHostService = { name: 'memory', version: '1.0.0' };

/**
 * mcp 那一列經 `consumes`（`provider: host`）取的五個介面；Rust `HOST_SERVICES` 有同名的一項。葉子這一側沒有 `LeafTree.hostService`
 * 的實例，handle 工廠自己造：值是組合模式固定的那一份（`compositionMcpInterface`），連線、憑證與沙箱在宿主。
 */
export const MCP_HOST_INTERFACE_NAMES: readonly string[] = [
  MCP_POOL_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_CREDENTIALS_SERVICE,
  MCP_SANDBOX_SERVICE,
  MCP_GUARD_SERVICE,
];

/** 組合行程起來時就提供的服務。名字要在 `composition/kernel_host.rs` 的 `HOST_SERVICES` 表裡。 */
export const KERNEL_HOST_SERVICES: readonly KernelHostService[] = [
  toolsToken,
  agentLoopToken,
  fsToken,
  approvalChannelToken,
  sessionLookupToken,
  projectionsToken,
  skillSourcesToken,
  commandsToken,
  memoryService,
  ...MCP_HOST_INTERFACE_NAMES.map((name) => ({ name, version: '1.0.0' })),
].map(hostServiceOf);

/**
 * 只在清單掛著落盤時提供的服務：`sessionDurability` 有沒有跟著清單走，所以不寫進期望樹檔，由 `tree` 每次帶上。
 */
export const KERNEL_DURABLE_HOST_SERVICES: readonly KernelHostService[] = [
  sessionDurabilityToken,
].map(hostServiceOf);

/** 物件由對話行程持有的宿主服務：葉子的 handle 工廠向 `LeafTree.hostService` 取，不經 `tools` 那條登記路。 */
export const TREE_HOST_SERVICE_NAMES: readonly string[] = [
  agentLoopToken.name,
  fsToken.name,
  approvalChannelToken.name,
  sessionLookupToken.name,
  projectionsToken.name,
  skillSourcesToken.name,
  commandsToken.name,
  sessionDurabilityToken.name,
];

/** Rust `HOST_SERVICES`（`composition/kernel_host.rs`）有、葉子這一側還接不到 handle 的服務，與補它的卡。 */
export const KERNEL_HOST_SERVICE_GAPS: Readonly<Record<string, string>> = {};

/** 宿主的服務名，也是 `provider: 'host'` 能寫的：內核（`composition/kernel_host.rs` 的 `HOST_SERVICES`）認得的那幾個，含隨清單有無的。 */
export const KERNEL_HOST_SERVICE_NAMES: ReadonlySet<string> = new Set(
  [...KERNEL_HOST_SERVICES, ...KERNEL_DURABLE_HOST_SERVICES].map(({ name }) => name),
);

function intervalsOf(range: string): readonly VersionInterval[] {
  const intervals = versionIntervals(range);
  if (intervals === undefined) throw new Error(`讀不懂的版本範圍 ${range}`);
  return intervals;
}

/** 內核收的一列：`manifest` 是 `Spec::from_manifest` 的形狀，`config` 是清單上這一列的設定（原樣）。 */
export interface KernelRow {
  readonly manifest: {
    readonly name: string;
    readonly inject: readonly {
      readonly service: string;
      /** 插件寫的範圍原文，內核只拿它寫訊息。 */
      readonly range: string;
      /** {@link range} 化成的區間，內核拿它比版本。 */
      readonly intervals: readonly VersionInterval[];
      readonly optional?: true;
      readonly provider?: 'host';
    }[];
    readonly provides?: readonly { readonly name: string; readonly version: string }[];
  };
  readonly config: unknown;
  /** 插件宣告 manifest 的位置（套件內相對路徑加行號，設計第 6 節 A7）；內核只在整棵樹逾時的診斷裡原樣寫出。 */
  readonly site?: string;
}

export interface KernelTreeDocument {
  readonly host: readonly KernelHostService[];
  readonly rows: readonly KernelRow[];
}

/**
 * 把一份 manifest 轉成內核收的 `manifest`：依賴逐項照搬（選配的帶 `optional: true`），範圍另附化好的區間，提供的服務逐項照搬。
 *
 * @param name - 內核裡這一列的名字；葉子照它找回清單上的列，所以清單的列一律給列 id。
 */
export function kernelManifestOf(
  manifest: Manifest,
  name: string = manifest.id,
): KernelRow['manifest'] {
  return {
    name,
    inject: manifest.consumes.map((consume) => ({
      service: consume.token,
      range: consume.range,
      intervals: intervalsOf(consume.range),
      ...(consume.optional === true && { optional: true as const }),
      ...(consume.provider === 'host' && { provider: 'host' as const }),
    })),
    ...(manifest.provides.length > 0 && {
      provides: manifest.provides.map(({ token, version }) => ({ name: token, version })),
    }),
  };
}

/** 一列清單上的 `v2` 插件變成內核的一列。 */
export function kernelRowOf(manifest: Manifest, config: unknown, rowId: string): KernelRow {
  const site = relativeSite(definitionFrameOf(manifest));
  return {
    manifest: kernelManifestOf(manifest, rowId),
    config: config ?? {},
    ...(site !== undefined && { site }),
  };
}

/** 橋上 `tree` 那一次呼叫的 `payload`。 */
export function treePayload(
  rows: readonly KernelRow[],
  host: readonly KernelHostService[],
): { readonly [key: string]: Json } {
  return { rows: rows as unknown as Json, host: host as unknown as Json };
}

/** 內核的列上由插件或清單寫的字串，換成寫的人看得懂的欄位；其餘（`config.…`）兩邊同名。 */
const authoredField = (path: string): string =>
  path
    .replace(/^manifest\.name$/u, 'id')
    .replace(/^manifest\.inject\.(\d+)\.service$/u, 'consumes.$1.token')
    .replace(/^manifest\.provides\.(\d+)\.name$/u, 'provides.$1.token');

/**
 * 一列單獨送過橋送不送得過；送得過回 `undefined`。拿橋的編碼器真的編一次只有它的 `tree`，收什麼值、疊幾層、多大都由編碼器判。
 */
export function unsendableField(
  row: KernelRow,
): { readonly field: string; readonly reason: string } | undefined {
  try {
    encodePairMessage({
      type: 'call',
      side: 'l',
      id: 0,
      parent: null,
      method: 'tree',
      payload: treePayload([row], []),
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof PairProtocolError)) throw error;
    // 路徑的前三段是 `payload`、`rows`、`0`；整框太大時沒有路徑，會大的只有設定。
    const path = error.path?.slice(3).join('.') ?? 'config';
    return { field: authoredField(path), reason: error.message };
  }
}

/** 期望樹檔的內容：只有宿主提供的服務；列在起來之後由葉子經 `tree` 送，所以檔裡是空的。 */
export function kernelTreeDocument(): KernelTreeDocument {
  return { host: KERNEL_HOST_SERVICES, rows: [] };
}

export function writeKernelTreeFile(path: string): void {
  writeFileSync(path, `${JSON.stringify(kernelTreeDocument(), null, 2)}\n`, { mode: 0o600 });
}
