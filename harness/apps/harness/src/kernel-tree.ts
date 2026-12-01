/**
 * 組合行程的期望樹（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)）：serve 帶 `--composition` 時，啟動器把它寫成檔、
 * 用 `--composition-arg --tree <檔>` 交給組合行程；同一批列 id 用 `--kernel-row` 告訴對話行程「這幾列不走 Cordis」。
 *
 * 內核的 `Spec::from_manifest` 只收 `name`、`inject`、`required`，所以這裡把 manifest 轉成那個形狀，**不另寫第二份**：
 * `inject` 逐項取自插件 manifest 的 `consumes`（`token`→`service`、`range` 照搬）。對不上就是 manifest 改了，`kernel-tree.test.ts` 會紅。
 * 列的設定今天是 `{}`（插件自己的預設值生效）；清單的 patch 怎麼帶進來是 #3027。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';

import { manifest as echoManifest } from '@nexus/plugin-echo';
import type { Manifest } from '@nexus/sdk';

/** 檔名；放在 harness home，每次啟動整份重寫，同 `host-plugins.json`。 */
export const KERNEL_TREE_FILE = 'composition-tree.json';

/** 核心掛在葉子上的列：列 id 與 manifest 的 `id` 相同（內核用它當 `name`，葉子用它找插件）。 */
const KERNEL_PLUGINS: readonly Manifest[] = [echoManifest];

export const KERNEL_ROW_IDS: readonly string[] = KERNEL_PLUGINS.map((manifest) => manifest.id);

export interface KernelTreeDocument {
  readonly host: readonly string[];
  readonly rows: readonly {
    readonly manifest: {
      readonly name: string;
      readonly inject: readonly { readonly service: string; readonly range: string }[];
    };
    readonly config: Record<string, never>;
  }[];
}

/** 把一份 manifest 轉成內核收的 `manifest`。純函式。 */
export function kernelManifestOf(
  manifest: Manifest,
): KernelTreeDocument['rows'][number]['manifest'] {
  return {
    name: manifest.id,
    inject: manifest.consumes.map((consume) => ({ service: consume.token, range: consume.range })),
  };
}

/** 期望樹的內容：內核這一側提供 `tools`，列是上面那幾顆。純函式。 */
export function kernelTreeDocument(): KernelTreeDocument {
  return {
    host: ['tools'],
    rows: KERNEL_PLUGINS.map((manifest) => ({ manifest: kernelManifestOf(manifest), config: {} })),
  };
}

export function writeKernelTreeFile(path: string): void {
  writeFileSync(path, `${JSON.stringify(kernelTreeDocument(), null, 2)}\n`, { mode: 0o600 });
}
