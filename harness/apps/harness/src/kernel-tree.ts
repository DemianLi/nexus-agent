/**
 * 組合行程的期望樹（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)、[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：
 * serve 帶 `--composition` 時，啟動器把「宿主提供哪些服務」寫成檔、用 `--composition-arg --tree <檔>` 交給組合行程；
 * 清單上 `contract: 'v2'` 的列則由對話行程在每次讀清單時經橋送 `tree` 給組合行程（`plugin-tree.ts` 的 `#commitKernel`）。
 *
 * 內核的 `Spec::from_manifest` 只收它認得的欄位，所以這裡把 manifest 轉成那個形狀，**不另寫第二份**：
 * `inject` 逐項取自插件 manifest 的 `consumes`（`token`→`service`、`range` 照搬，選配的帶 `optional: true`），`provides` 逐項取自
 * `provides`（`token`→`name`、`version` 照搬，一個都沒有就不寫這一欄）。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';

import type { Manifest } from '@nexus/sdk';
import { agentLoopToken } from '@nexus/agent-loop';
import { approvalChannelToken } from '@nexus/approval-channel';
import { commandsToken } from '@nexus/commands';
import { fsToken } from '@nexus/fs';
import { projectionsToken } from '@nexus/projections';
import { sessionDurabilityToken, sessionLookupToken } from '@nexus/session';
import { skillSourcesToken } from '@nexus/skills';
import { toolsToken } from '@nexus/tools';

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
].map(hostServiceOf);

/**
 * 只在清單掛著落盤時提供的服務：樹上的 `session-durability` 那一列有無跟著清單走，所以不寫進期望樹檔，由 `tree` 每次帶上。
 */
export const KERNEL_DURABLE_HOST_SERVICES: readonly KernelHostService[] = [
  sessionDurabilityToken,
].map(hostServiceOf);

/** 提供者在 serve 這一側樹的骨架列上的宿主服務：葉子的 handle 工廠從樹上取，不經 `tools` 那條登記路。 */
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
export const KERNEL_HOST_SERVICE_GAPS: Readonly<Record<string, string>> = {
  memory: '#3415：組合模式的樹上沒有 memory 的提供者',
};

/** 內核收的一列：`manifest` 是 `Spec::from_manifest` 的形狀，`config` 是清單上這一列的設定（原樣）。 */
export interface KernelRow {
  readonly manifest: {
    readonly name: string;
    readonly inject: readonly {
      readonly service: string;
      readonly range: string;
      readonly optional?: true;
    }[];
    readonly provides?: readonly { readonly name: string; readonly version: string }[];
  };
  readonly config: unknown;
}

export interface KernelTreeDocument {
  readonly host: readonly KernelHostService[];
  readonly rows: readonly KernelRow[];
}

/** 把一份 manifest 轉成內核收的 `manifest`：依賴逐項照搬（選配的帶 `optional: true`），提供的服務逐項照搬。 */
export function kernelManifestOf(manifest: Manifest): KernelRow['manifest'] {
  return {
    name: manifest.id,
    inject: manifest.consumes.map((consume) => ({
      service: consume.token,
      range: consume.range,
      ...(consume.optional === true && { optional: true as const }),
    })),
    ...(manifest.provides.length > 0 && {
      provides: manifest.provides.map(({ token, version }) => ({ name: token, version })),
    }),
  };
}

/** 一列清單上的 `v2` 插件變成內核的一列。 */
export function kernelRowOf(manifest: Manifest, config: unknown): KernelRow {
  return { manifest: kernelManifestOf(manifest), config: config ?? {} };
}

/** 期望樹檔的內容：只有宿主提供的服務；列在起來之後由葉子經 `tree` 送，所以檔裡是空的。 */
export function kernelTreeDocument(): KernelTreeDocument {
  return { host: KERNEL_HOST_SERVICES, rows: [] };
}

export function writeKernelTreeFile(path: string): void {
  writeFileSync(path, `${JSON.stringify(kernelTreeDocument(), null, 2)}\n`, { mode: 0o600 });
}
