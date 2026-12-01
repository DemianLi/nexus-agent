/**
 * 組合行程的期望樹（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)、[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：
 * serve 帶 `--composition` 時，啟動器把「宿主提供哪些服務」寫成檔、用 `--composition-arg --tree <檔>` 交給組合行程；
 * 清單上 `contract: 'v2'` 的列則由對話行程在每次清單變更時經橋送 `tree` 給組合行程（`plugin-tree.ts` 的 `#commitKernel`）。
 *
 * 內核的 `Spec::from_manifest` 只收 `name`、`inject`、`required`，所以這裡把 manifest 轉成那個形狀，**不另寫第二份**：
 * `inject` 逐項取自插件 manifest 的 `consumes`（`token`→`service`、`range` 照搬）。
 *
 * **選配的依賴（`optional: true`）的旗標不帶進內核**：內核的依賴只有「必要」一種（`Spec::from_manifest` 的 `inject` 項不收 `optional`），
 * 所以選配的服務照必要的列進 `inject`，服務不在時那一列停在等待，不會起來。這是已知的缺口（#3027 PR 內文有寫）：要修得動內核的
 * `Inject` 與解析（`kernel/fiber.rs`），歸動內核的卡，不在這張的範圍。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';

import type { Manifest } from '@nexus/sdk';
import { toolsToken } from '@nexus/tools';

/** 檔名；放在 harness home，每次啟動整份重寫，同 `host-plugins.json`。 */
export const KERNEL_TREE_FILE = 'composition-tree.json';

/**
 * 這一版組合行程這一側提供的服務（混合期間隨遷移變動）。名字要在 `composition/kernel_host.rs` 的 `HOST_SERVICES` 表裡；
 * 版本取自定義它的 token，不在這裡寫第二份。
 */
export const KERNEL_HOST_SERVICES: readonly { readonly name: string; readonly version: string }[] =
  [{ name: toolsToken.name, version: toolsToken.version }];

/** 內核收的一列：`manifest` 是 `Spec::from_manifest` 的形狀，`config` 是清單上這一列的設定（原樣）。 */
export interface KernelRow {
  readonly manifest: {
    readonly name: string;
    readonly inject: readonly { readonly service: string; readonly range: string }[];
  };
  readonly config: unknown;
}

export interface KernelTreeDocument {
  readonly host: readonly { readonly name: string; readonly version: string }[];
  readonly rows: readonly KernelRow[];
}

/** 把一份 manifest 轉成內核收的 `manifest`：依賴逐項照搬，`optional` 旗標丟掉（理由見檔頭）。 */
export function kernelManifestOf(manifest: Manifest): KernelRow['manifest'] {
  return {
    name: manifest.id,
    inject: manifest.consumes.map((consume) => ({ service: consume.token, range: consume.range })),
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
