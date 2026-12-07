/**
 * 會話日誌 header 的建置中繼資料：建置版本、插件清單、設定雜湊。
 *
 * 寫的一側由 `cli.ts` 在起動期叫一次 {@link resolveSessionHeaderMetadata}，`serve-run.ts` 在起動期建一支
 * {@link createSessionHeaderMetadataResolver}、每條 thread 拿自己那份清單叫一次，結果交給 `@nexus/core` 的
 * `attachSessionPersistence`；讀的一側（{@link readSessionHeaderMetadata}、{@link formatSessionHeaderMetadata}）給離線掃描。
 *
 * ## 三個來源，都不另造
 *
 * - **建置版本**：`build-version.ts`，跟 eval 結果檔同一支。
 * - **插件清單**：`loadDefaultPlugins` 交出來的 {@link LoadedPluginConfig.entries}——`--dump-config` 印的那一份。投影只留
 *   `name`、`id`、`disabled`。
 * - **設定雜湊**：同一份清單整份（含 `config`）的穩定序列化（`stable-stringify.ts`，同 eval 的題庫版本），取**帶鍵**的
 *   HMAC-SHA256。
 *
 * ## 為什麼雜湊要帶鍵
 *
 * 設定可能含金鑰或內網位址，所以內容不進日誌。但**無鍵雜湊也不安全**：出貨的 `cordis.yml` 在 repo 裡，誰都拿得到，一台
 * 機器上的未知數常常只剩 patch 裡的一兩個值——一個 `10.x.x.x` 的端點是兩千萬種可能，逐一算雜湊對上日誌只要幾秒。帶鍵之後
 * 拿到日誌的人沒有鍵，算不出任何一個候選的雜湊。
 *
 * 代價：**雜湊只能跟同一個 harness home 寫的比**。鍵是 home 底下的 {@link CONFIG_HASH_KEY_FILE}，讀寫規矩同瀏覽器會話密鑰
 * （`browser-session-secret.ts`），但是另一把：刪掉瀏覽器那一把是撤銷會話的開關，不該順便換掉每一份日誌的設定雜湊。
 * 鍵讀不到（權限過寬、內容認不得、建不出來）只少雜湊那一格並講一聲，不擋啟動——它是描述，不是功能。
 *
 * @module
 */

import { createHmac } from 'node:crypto';
import { join } from 'node:path';

import type {
  SessionHeaderBuildMetadata,
  StoredSessionBuild,
  StoredSessionHeader,
  StoredSessionPluginRow,
} from '@nexus/core';

import { outsideWorkspace } from './assembly-root.js';
import {
  loadHomeSecret,
  loadOrCreateHomeSecret,
  type HomeSecretRole,
} from './browser-session-secret.js';
import { processBuildVersion } from './build-version.js';
import { errorMessage } from './error-message.js';
import { resolveHarnessHome } from './harness-home.js';
import type { ConfigEntry } from './plugin-config.js';
import { stableStringify } from './stable-stringify.js';

/** 設定雜湊的鍵在 harness home 底下的檔名。 */
export const CONFIG_HASH_KEY_FILE = 'config-hash-key.json';

const CONFIG_HASH_KEY_ROLE: HomeSecretRole = {
  file: CONFIG_HASH_KEY_FILE,
  label: '設定雜湊的鍵檔',
  resetHint: '要重設就刪掉它——之後寫的日誌設定雜湊會換一套，跟之前的比不起來。',
};

/** 雜湊的前綴：換演算法或長度時讀的人分得出來。 */
export const CONFIG_HASH_PREFIX = 'hmac-sha256:';

/** 取前 16 個十六進位字元（64 位元）：給人比「兩份是不是同一套設定」，不拿來防偽。 */
const CONFIG_HASH_HEX_LENGTH = 16;

/**
 * 疊完的清單投影成 header 的插件清單：每一列只留 `name`、`id`、`disabled`，**不帶 `config`**。
 *
 * @param entries - {@link LoadedPluginConfig.entries}，或 `--dump-config` 印出來再讀回的那一份。
 * @returns 照清單順序的每一列。
 */
export function pluginRowsOf(entries: readonly ConfigEntry[]): StoredSessionPluginRow[] {
  return entries.map((entry) => ({
    name: entry.name,
    ...(entry.id !== undefined && { id: entry.id }),
    disabled: entry.disabled === true,
  }));
}

/**
 * 一段文字的帶鍵雜湊：`hmac-sha256:<16 個十六進位字元>`。**設定雜湊與快照裡的設定版本共用這一支**：
 * 同一把鍵、同一種寫法，讀的人不用分兩套。
 *
 * @param text - 要雜湊的文字（呼叫端用 `stableStringify` 序列化過）。
 * @param key - {@link CONFIG_HASH_KEY_FILE} 那一把。
 * @returns `hmac-sha256:<16 個十六進位字元>`。
 */
export function hmacHashOf(text: string, key: Uint8Array): string {
  const digest = createHmac('sha256', key).update(text).digest('hex');
  return `${CONFIG_HASH_PREFIX}${digest.slice(0, CONFIG_HASH_HEX_LENGTH)}`;
}

/**
 * 整份清單（含 `config`）的帶鍵雜湊。
 *
 * @param entries - 疊完的清單。
 * @param key - {@link CONFIG_HASH_KEY_FILE} 那一把。
 * @returns `hmac-sha256:<16 個十六進位字元>`。
 */
export function configHashOf(entries: readonly ConfigEntry[], key: Uint8Array): string {
  return hmacHashOf(stableStringify(entries), key);
}

/** {@link resolveSessionHeaderMetadata} 的輸入。 */
export interface ResolveSessionHeaderMetadataOptions {
  /** {@link LoadedPluginConfig.entries}。 */
  readonly entries: readonly ConfigEntry[];
  /** 決定 harness home 落在哪，同 `loadDefaultPlugins`。 */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 鍵讀不到時往哪裡講。 */
  readonly warn: (message: string) => void;
  /** 建置版本，省略即 {@link processBuildVersion}。測試注入，不靠跑測試那台機器有沒有 `.git`。 */
  readonly build?: StoredSessionBuild;
  /** `--workspace` 原樣與解析它的 cwd：鍵檔落在工作區底下就不用它。 */
  readonly workspace?: string;
  readonly cwd: string;
  /**
   * 鍵歸前台建，這個呼叫端（對話行程）只讀、不建。鍵檔還不在不擋起動，背景補讀（{@link waitForKey}）。
   */
  readonly readOnlyKey?: boolean;
  /** 鍵檔多久還不在就講一聲（之後照樣補讀）；省略即 {@link KEY_WARN_AFTER_MS}。測試縮短它。 */
  readonly keyWarnAfterMs?: number;
}

const KEY_WARN_AFTER_MS = 30_000;
const KEY_POLL_MS = 25;
const KEY_SLOW_POLL_MS = 1000;

/**
 * 算一次這個行程每一份新 header 都帶的那三格。**只在會落盤時叫**：落盤關掉的啟動不該在 home 底下建鍵檔。
 *
 * @param options - 清單、env、警告出口。
 * @returns 建置版本、插件清單，與雜湊（鍵讀不到就沒有這一格）。
 */
export async function resolveSessionHeaderMetadata(
  options: ResolveSessionHeaderMetadataOptions,
): Promise<SessionHeaderBuildMetadata> {
  const { entries, ...rest } = options;
  return (await createSessionHeaderMetadataResolver(rest))(entries);
}

/**
 * 讀（沒有就建）設定雜湊的鍵。**鍵檔落在工作區底下的話模型讀得到也改得動它，帶鍵就沒有意義：不建、不用**（拋）。
 *
 * @param options - env（決定 harness home）、`--workspace` 與 cwd。
 * @returns 鍵。
 * @throws 鍵檔在工作區底下、或讀不到也建不了。
 */
export async function loadConfigHashKey(
  options: Pick<ResolveSessionHeaderMetadataOptions, 'env' | 'workspace' | 'cwd'>,
): Promise<Buffer> {
  const home = resolveHarnessHome(options.env);
  outsideWorkspace(
    join(home, CONFIG_HASH_KEY_FILE),
    options.workspace,
    options.cwd,
    '設定雜湊的鍵檔',
  );
  return loadOrCreateHomeSecret(home, CONFIG_HASH_KEY_ROLE);
}

/**
 * 只讀設定雜湊的鍵，不建（對話行程用；建檔歸前台）。
 *
 * @returns 鍵；檔案還不在回 `undefined`。
 * @throws 鍵檔在工作區底下、權限過寬、內容認不得。
 */
export async function readConfigHashKey(
  options: Pick<ResolveSessionHeaderMetadataOptions, 'env' | 'workspace' | 'cwd'>,
): Promise<Buffer | undefined> {
  const home = resolveHarnessHome(options.env);
  outsideWorkspace(
    join(home, CONFIG_HASH_KEY_FILE),
    options.workspace,
    options.cwd,
    '設定雜湊的鍵檔',
  );
  return loadHomeSecret(home, CONFIG_HASH_KEY_ROLE);
}

/**
 * 起動期讀一次鍵與建置版本，交回一支「給一份清單算那三格」的函式。serve 每條 thread 組裝時重讀清單，
 * header 要描述那條 thread 實際掛的那一份，所以清單每條各給；鍵與建置版本是行程的性質，起動期讀一次；對話行程（`readOnlyKey`）鍵檔還不在時不擋起動，背景補讀到有為止，超過門檻只講一次。
 *
 * @param options - 同 {@link resolveSessionHeaderMetadata}，不帶清單。
 * @returns 給一份清單、回那三格的函式（鍵讀不到就沒有雜湊那一格）。
 */
export async function createSessionHeaderMetadataResolver(
  options: Omit<ResolveSessionHeaderMetadataOptions, 'entries'>,
): Promise<(entries: readonly ConfigEntry[]) => SessionHeaderBuildMetadata> {
  const build = options.build ?? processBuildVersion();
  let key: Buffer | undefined;
  try {
    key =
      options.readOnlyKey === true
        ? await readConfigHashKey(options)
        : await loadConfigHashKey(options);
  } catch (error) {
    options.warn(`會話日誌的 header 這一次不記設定雜湊：${errorMessage(error)}`);
    return (entries) => ({ build, plugins: pluginRowsOf(entries) });
  }
  if (key === undefined) {
    void waitForKey(options, (found) => {
      key = found;
    });
  }
  const read = (): Buffer | undefined => key;
  return (entries) => {
    const current = read();
    return {
      build,
      plugins: pluginRowsOf(entries),
      ...(current !== undefined && { configHash: configHashOf(entries, current) }),
    };
  };
}

/**
 * 前台還沒建好鍵檔（首次啟動，監督行程先補預熱池再起前台）：不擋起動，背景補讀到有為止，不設期限。
 * 前台先建鍵才收請求，新 thread 的 header 在那之後才寫；{@link KEY_POLL_MS} 內的落差之外拿得到鍵。
 * 超過 `keyWarnAfterMs` 還沒有只講一次，並放慢輪詢；真正的錯（權限、內容認不得）講一次就停。
 */
async function waitForKey(
  options: Omit<ResolveSessionHeaderMetadataOptions, 'entries'>,
  found: (key: Buffer) => void,
): Promise<void> {
  const warnAt = Date.now() + (options.keyWarnAfterMs ?? KEY_WARN_AFTER_MS);
  let warned = false;
  try {
    for (;;) {
      await new Promise((resolve) =>
        setTimeout(resolve, warned ? KEY_SLOW_POLL_MS : KEY_POLL_MS).unref(),
      );
      const key = await readConfigHashKey(options);
      if (key !== undefined) return found(key);
      if (!warned && Date.now() >= warnAt) {
        warned = true;
        options.warn(
          '會話日誌的 header 暫時不記設定雜湊：設定雜湊的鍵檔還不在（建檔由前台做），鍵檔出現後自動補上。',
        );
      }
    }
  } catch (error) {
    options.warn(`會話日誌的 header 這一次不記設定雜湊：${errorMessage(error)}`);
  }
}

// ───────────────────────── 讀的一側 ─────────────────────────

/**
 * 從一份已存的 header 讀回那四格。**判準是那一格在不在，不是 `version`**（續接會把舊檔的版本蓋成這一版而不回填）。
 *
 * 讀的是磁碟上的東西，形狀不對的那一格當成沒記，不拋：一格描述壞掉不該讓整份讀不了，`parseHeader` 也因此不驗這幾格。
 */
export interface SessionHeaderMetadataView {
  readonly build?: StoredSessionBuild;
  readonly plugins?: readonly StoredSessionPluginRow[];
  readonly configHash?: string;
  readonly modelEntryId?: string;
}

function isBuild(value: unknown): value is StoredSessionBuild {
  if (typeof value !== 'object' || value === null) return false;
  const { commit, dirty } = value as Record<string, unknown>;
  return (
    (commit === null || typeof commit === 'string') &&
    (dirty === null || typeof dirty === 'boolean')
  );
}

function isPluginRow(value: unknown): value is StoredSessionPluginRow {
  if (typeof value !== 'object' || value === null) return false;
  const { name, id, disabled } = value as Record<string, unknown>;
  return (
    typeof name === 'string' &&
    (id === undefined || typeof id === 'string') &&
    typeof disabled === 'boolean'
  );
}

/**
 * 讀回 header 上的建置中繼資料，見 {@link SessionHeaderMetadataView}。
 *
 * @param header - 讀回來的 header，原樣（舊版、或別的東西寫的都可能）。
 * @returns 形狀對得上的那幾格。
 */
export function readSessionHeaderMetadata(
  header: Pick<StoredSessionHeader, 'build' | 'plugins' | 'configHash' | 'modelEntryId'>,
): SessionHeaderMetadataView {
  const { build, plugins, configHash, modelEntryId } = header as Record<string, unknown>;
  return {
    ...(isBuild(build) && { build }),
    ...(Array.isArray(plugins) && plugins.every(isPluginRow) && { plugins }),
    ...(typeof configHash === 'string' && { configHash }),
    ...(typeof modelEntryId === 'string' && { modelEntryId }),
  };
}

/** 報表上 commit 的長度，同 git 的短 SHA。 */
const SHORT_COMMIT = 12;

/**
 * 印成報表上的一行。**沒記的格是「—」**（同離線掃描其餘欄位的慣例），記了但取不到的是「取不到」——那一格在，只是寫的那
 * 一刻沒有 git，兩件事不一樣。
 *
 * @param view - {@link readSessionHeaderMetadata} 的結果。
 * @returns 一行，不含縮排。
 */
export function formatSessionHeaderMetadata(view: SessionHeaderMetadataView): string {
  const build =
    view.build === undefined
      ? '—'
      : `${view.build.commit === null ? '取不到' : view.build.commit.slice(0, SHORT_COMMIT)}` +
        `（未提交的改動：${view.build.dirty === null ? '取不到' : view.build.dirty ? '有' : '無'}）`;
  const plugins =
    view.plugins === undefined
      ? '—'
      : `${view.plugins.length} 列（停用 ${view.plugins.filter((row) => row.disabled).length}）`;
  return (
    `建置 ${build} ｜模型 ${view.modelEntryId ?? '—'} ｜插件 ${plugins} ｜` +
    `設定雜湊 ${view.configHash ?? '—'}`
  );
}
