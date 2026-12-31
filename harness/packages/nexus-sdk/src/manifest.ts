/**
 * 插件的 manifest：身分、提供什麼、需要什麼、設定的形狀、什麼時候生效、要什麼特權。
 *
 * 決議 §3-4 第 10 條：**必填，缺一個就不載入**。這支驗證只是函式庫——載入期的接線（`plugin-config.ts`）
 * 不在這一刀，所以它今天不會擋任何出貨的列。
 *
 * ## 必填欄位
 *
 * 身分不只 `package.json` 的 `name`／`version` 加 Loader 的列 id，還要 id、owner、provides、
 * consumes、capabilities、reload。這些必填欄位是產品需求（決議 §五登記）。`config` 用 zod `strictObject` 是沿用既有偏離（`@nexus/core` 的 `plugin.ts` 檔頭）。
 *
 * ## `reload` 拆成兩軸
 *
 * 一條 `即時／需重啟` 說不清「改程式碼」與「改設定」是兩回事：
 *
 * | 軸 | 值 | 意思 |
 * | --- | --- | --- |
 * | `code` | `coexist` | 新舊兩版能並存，舊版留給開著的對話，新對話走新版 |
 * | `code` | `restart` | 換程式碼要重啟行程 |
 * | `config` | `next-thread` | 設定一改，下一條 thread 看到新值，開著的不動 |
 * | `config` | `restart` | 設定一改要重啟行程 |
 *
 * **`code: 'coexist'` 今天被拒收**：兩版並存的案例要等版本路由那張卡落地才驗得到，先收下就是一個沒驗過的宣告。
 *
 * **插件只宣告自己知道的那一半。** 宿主那一半（這一列被宿主 import、自建、起動期讀）由宿主機械算出，今天是
 * `harness/apps/harness/src/plugin-row-classes.ts`；{@link effectiveReload} 取兩邊較嚴的那個，不是只看 manifest。
 *
 * @module
 */

import semver from 'semver';
import { z } from 'zod';

import type { HookContract } from './hooks.js';
import { isPlainVersion, versionIntervals } from './version-range.js';

/** `reload.code` 的值，由鬆到嚴。 */
export const CODE_RELOADS = ['coexist', 'restart'] as const;
/** `reload.config` 的值，由鬆到嚴。 */
export const CONFIG_RELOADS = ['next-thread', 'restart'] as const;

/**
 * 遷移期的暫時欄位 `contract`（設計 `docs/design/plugin-contract-and-kernel.md` 9.3）：`v1-cordis` 是今天的 Cordis 插件，
 * `v2` 是新契約（`apply(handles, config, signal)`）。
 */
export const CONTRACTS = ['v1-cordis', 'v2'] as const;

export type Contract = (typeof CONTRACTS)[number];

export type CodeReload = (typeof CODE_RELOADS)[number];
export type ConfigReload = (typeof CONFIG_RELOADS)[number];

/** 一條 `reload` 宣告：兩軸各一格。 */
export interface Reload {
  readonly code: CodeReload;
  readonly config: ConfigReload;
}

/** 提供出去的一個服務：token 名與它的契約版本（三段數字，不收預發版本）。 */
export interface Provide {
  readonly token: string;
  readonly version: string;
}

/** 依賴進來的一個服務：token 名、可接受的範圍（npm 的寫法都收）、是不是選配。 */
export interface Consume {
  readonly token: string;
  readonly range: string;
  /** 選配的服務不放進 `inject`，用 `ctx.get` 讀；省略即必要。 */
  readonly optional?: boolean;
  /**
   * 這個依賴由誰提供：`host` 是宿主自己提供的介面（組合行程內核的 `HOST_SERVICES`），不是樹上別的列。
   * 省略即樹上別的列。宣告了才取得到；沒宣告就取用，內核授權層回 `Denied` 並記稽核。
   */
  readonly provider?: 'host';
}

/** 通過驗證的 manifest。 */
export interface Manifest {
  /** 插件的身分，跨版本不變。 */
  readonly id: string;
  /** 這一版的 semver。 */
  readonly version: string;
  /** 負責的團隊。出問題時後台插件頁要指得出找誰。 */
  readonly owner: string;
  readonly provides: readonly Provide[];
  readonly consumes: readonly Consume[];
  /** 設定的 schema，必須是 `strictObject`。 */
  readonly config: z.ZodObject;
  readonly reload: Reload;
  /** 子行程、網路、檔案系統等特權。這一刀只驗它在場，「不宣告就不給」的執行另開一張。 */
  readonly capabilities: readonly string[];
  /** 遷移期的暫時欄位，缺欄當 `v1-cordis`（讀它用 {@link contractOf}）。契約檢查依它分流。 */
  readonly contract?: Contract;
  /** 這一列要訂閱的事件名（只有 `v2` 能寫）；葉子的 `events.on` 只收這裡列的名字。 */
  readonly subscribes?: readonly string[];
  /**
   * 這一列用到的 hook 與事件的輸入輸出 schema，鍵是接法的名字（只有 `v2` 能寫）。值取自 `hooks.ts` 的 `HOOKS`
   * （用 `defineHooks`）；新一致性套件比對是同一個物件。
   */
  readonly hooks?: Readonly<Record<string, HookContract>>;
}

/** 一份 manifest 屬於哪個契約：缺 `contract` 欄就是 `v1-cordis`，所以還沒遷的插件不用改 manifest。 */
export function contractOf(manifest: Pick<Manifest, 'contract'>): Contract {
  return manifest.contract ?? 'v1-cordis';
}

/** 必填的欄位，以巢狀路徑寫。缺任何一個都拒收。 */
export const REQUIRED_FIELDS = [
  'id',
  'version',
  'owner',
  'provides',
  'consumes',
  'config',
  'reload.code',
  'reload.config',
  'capabilities',
] as const;

/** 一個欄位的值不合格。 */
export interface ManifestIssue {
  readonly field: string;
  readonly reason: string;
}

/**
 * manifest 不合格。**指名那一列**（Loader 的列 id）、插件 id（讀得到的話），再分「缺」與「不合格」兩類，
 * 讓後台插件頁與啟動結算不用解析訊息。
 */
export class ManifestError extends Error {
  constructor(
    /** 列 id。 */
    readonly row: string,
    /** manifest 自己宣告的 `id`；缺或不是字串時 `undefined`。 */
    readonly plugin: string | undefined,
    /** 缺的必填欄位（巢狀路徑，例如 `reload.config`）。 */
    readonly missing: readonly string[],
    /** 在場但不合格的欄位。 */
    readonly invalid: readonly ManifestIssue[],
  ) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`缺少必填欄位 ${missing.join('、')}`);
    for (const issue of invalid) parts.push(`${issue.field}：${issue.reason}`);
    super(
      `列 ${row}${plugin === undefined ? '' : `（插件 ${plugin}）`}的 manifest 不合格：${parts.join('；')}`,
    );
    this.name = 'ManifestError';
  }
}

const nonEmpty = z.string().min(1);
const version = z.string().refine((value) => semver.valid(value) !== null, '不是 semver 版本');
const contractVersion = z
  .string()
  .refine(isPlainVersion, '要是三段數字的版本（例如 1.2.0），不收預發版本、v 開頭與空白');
const range = z
  .string()
  .refine((value) => versionIntervals(value) !== undefined, '不是 semver 範圍');

/** 同一份清單裡一個服務只能寫一次；重複的那一項報在它的 `token`。 */
function distinctTokens(
  items: readonly { readonly token: string }[],
  context: z.core.$RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, { token }] of items.entries()) {
    if (seen.has(token)) {
      context.addIssue({
        code: 'custom',
        path: [index, 'token'],
        message: `服務 ${token} 宣告了兩次`,
      });
    }
    seen.add(token);
  }
}

/** `config` 必須是 zod `strictObject`：未知鍵讓載入失敗是登記過的偏離。 */
export function isStrictObjectSchema(value: unknown): value is z.ZodObject {
  const def = (
    value as {
      _zod?: { def?: { type?: string; catchall?: { _zod?: { def?: { type?: string } } } } };
    }
  )?._zod?.def;
  return def?.type === 'object' && def.catchall?._zod?.def?.type === 'never';
}

const zodSchema = z.custom<z.ZodType>(
  (value) => typeof (value as { safeParse?: unknown } | null | undefined)?.safeParse === 'function',
  '要是 zod schema',
);

const manifestShape = z.strictObject({
  id: nonEmpty,
  version,
  owner: nonEmpty,
  provides: z
    .array(z.strictObject({ token: nonEmpty, version: contractVersion }))
    .superRefine(distinctTokens),
  consumes: z
    .array(
      z.strictObject({
        token: nonEmpty,
        range,
        optional: z.boolean().optional(),
        provider: z.literal('host').optional(),
      }),
    )
    .superRefine(distinctTokens),
  config: z.custom<z.ZodObject>(isStrictObjectSchema, 'config 必須是 zod strictObject'),
  reload: z.strictObject({ code: z.enum(CODE_RELOADS), config: z.enum(CONFIG_RELOADS) }),
  capabilities: z.array(nonEmpty),
  contract: z.enum(CONTRACTS).optional(),
  subscribes: z
    .array(nonEmpty)
    .refine((names) => new Set(names).size === names.length, '事件名不能重複')
    .optional(),
  hooks: z.record(nonEmpty, z.strictObject({ input: zodSchema, output: zodSchema })).optional(),
});

function lookup(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * 載入期驗證一份 manifest。
 *
 * @param raw - 插件匯出的那份東西，沒驗過。
 * @param row - 這一列的 id，**錯誤要指名它**：manifest 自己缺 `id` 時也一樣。
 * @returns 驗過的 manifest。
 * @throws {@link ManifestError} 缺必填欄位、欄位不合格、有未知欄位，或宣告了尚未放行的 `code: 'coexist'`。
 */
export function validateManifest(raw: unknown, row: string): Manifest {
  const missing = REQUIRED_FIELDS.filter((path) => lookup(raw, path) === undefined);
  const plugin = lookup(raw, 'id');
  const pluginId = typeof plugin === 'string' && plugin !== '' ? plugin : undefined;
  const invalid: ManifestIssue[] = [];

  const parsed = manifestShape.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.join('.');
      if (missing.includes(field as (typeof REQUIRED_FIELDS)[number])) continue;
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          invalid.push({ field: [field, key].filter(Boolean).join('.'), reason: '不認得的欄位' });
        }
        continue;
      }
      // 缺的欄位已經在 `missing`；它底下的子欄位不再重複報。
      if (missing.some((path) => field.startsWith(`${path}.`))) continue;
      invalid.push({ field: field === '' ? '(根)' : field, reason: issue.message });
    }
  }
  // 不掛在 `safeParse` 成功的分支裡：別的欄位也有問題時，這一條照樣要一起報，作者不用修一輪再撞一輪。
  if (lookup(raw, 'reload.code') === 'coexist') {
    invalid.push({
      field: 'reload.code',
      reason:
        "'coexist' 還不放行：兩版並存要等版本路由的案例驗過才收（#1416 Q4），先宣告就是沒驗過的承諾；請宣告 'restart'",
    });
  }

  if (lookup(raw, 'subscribes') !== undefined && lookup(raw, 'contract') !== 'v2') {
    invalid.push({ field: 'subscribes', reason: "只有 contract: 'v2' 能宣告訂閱" });
  }
  if (lookup(raw, 'hooks') !== undefined && lookup(raw, 'contract') !== 'v2') {
    invalid.push({ field: 'hooks', reason: "只有 contract: 'v2' 能宣告 hook" });
  }

  if (missing.length > 0 || invalid.length > 0) {
    throw new ManifestError(row, pluginId, missing, invalid);
  }
  // zod 的 record 回的是複本；`hooks` 的值要跟插件宣告的是同一個物件。
  const hooks = (raw as Manifest).hooks;
  return { ...(parsed.data as Manifest), ...(hooks !== undefined && { hooks }) };
}

/** 宣告一份 manifest：只為了讓型別推得出來，執行期原樣回傳。驗證在載入期做，不在這裡。 */
export function defineManifest(manifest: Manifest): Manifest {
  return manifest;
}

/** 較嚴的那一個：`order` 由鬆到嚴。 */
function stricter<T extends string>(order: readonly T[], a: T, b: T): T {
  return order.indexOf(a) >= order.indexOf(b) ? a : b;
}

/**
 * 一次改動真正的生效時機：manifest 與宿主算出的那一半，**每一軸取較嚴的**。
 *
 * @param manifest - 插件宣告的。
 * @param host - 宿主機械算出的；宿主在某一軸上沒意見就省略那一格。
 */
export function effectiveReload(manifest: Reload, host: Partial<Reload> = {}): Reload {
  return {
    code: stricter(CODE_RELOADS, manifest.code, host.code ?? manifest.code),
    config: stricter(CONFIG_RELOADS, manifest.config, host.config ?? manifest.config),
  };
}
