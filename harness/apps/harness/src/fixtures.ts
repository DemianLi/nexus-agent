/**
 * 組裝點測試用的假 plugin。只給本套件的測試用，不從 `index.ts` 對外匯出。
 *
 * 正面路徑要兩個 plugin：一個是 `harness/packages/nexus-plugin-echo`（真的 workspace package，
 * 零 harness import、零 `@nexus/core` import——那是「契約沒有偷偷要求你伸手進組裝點內部」的證據；
 * 它是樹上的函式插件，經 `echo.fixture.ts` 的外殼或橋接列進清單），另一個就是
 * 這裡的 fixture。兩邊都要呼叫得到，才算證明了「一份清單 fold 出來的 agent 真的把各
 * plugin 的工具都接上了」。
 */

import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import type { StructuredTool } from '@langchain/core/tools';
import type {
  CommandRegistrationPoint,
  PluginEntry,
  SessionEvent,
  SessionStore,
  StoredSession,
} from '@nexus/core';
import type {
  AccountRole,
  ConversationState,
  Event,
  InboxPayload,
  PendingApproval,
  PendingInput,
  WireClient,
} from '@nexus/wire';
import {
  createWireClient,
  emptyConversation,
  INBOX,
  isApprovalPending,
  reduceConversation,
} from '@nexus/wire';
import { CHANNEL_SERVICE, createHostServicesPlugin, createRegistry } from '@nexus/core';
import type { NexusPlugin } from '@nexus/core';
import { mountPlanMode, planModeConfigSchema } from '@nexus/plugin-plan-mode';
import type { PlanModeConfig } from '@nexus/plugin-plan-mode';
import { runThreadSources } from '@nexus/tool-adapter';
import type { ToolThreadSource } from '@nexus/tools';
import { StateBackend } from 'deepagents';
import type { FileData } from 'deepagents';
import { parse, stringify } from 'yaml';
import { afterEach } from 'vitest';
import { z } from 'zod';
import { ACCOUNTS_FILE } from './accounts/account-file.js';
import type { Account } from './accounts/account-file.js';
import { AccountStore } from './accounts/account-store.js';
import { LoginSessions } from './accounts/login-sessions.js';
import { accountPolicyConfigSchema } from './settings/account-policy.js';
import { loadPluginConfig, serveShippedConfigPath } from './plugin-config.js';
import type { WireMessage } from './log-derived-history.fixture.js';
import type { PluginConfigSources } from './plugin-config.js';
import type { ScriptedTurn } from './scripted-model.js';
import { SCRIPT_MODEL_ID } from '@nexus/model';
import { LIVE_MODEL_ID } from '@nexus/model';
import { liveModelServices } from '@nexus/plugin-model-live';
import type { LiveModelConfig } from '@nexus/model';
import { liveModelSource } from './model-rows.js';
import type { LiveModelSource } from './model-rows.js';
import { serverLogBody, serverLogLevel } from './server-log-line.js';
import { composeAttachSessions } from './session-attach.js';
import type { AttachSessions, SessionAttachers } from './session-attach.js';
import { createWireHandler } from './wire-handler.js';
import type { WireAuth } from './wire-handler.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';
import type {
  IdleSweepingWireHandler,
  ThreadAgent,
  WireHandler,
  WireHandlerOptions,
} from './wire-handler.js';
import { systemPromptDefaultsEntry } from './system-prompt-middleware.js';

/**
 * 出貨那份清單，載一次就快取。
 *
 * **測試要的是產品真的組出來的那一份**，所以這裡讀的是 `harness/apps/harness/cordis.yml`，不是
 * 另一份寫死在測試裡的清單：一份「跟產品一樣」的副本守的是副本相等，不是產品是對的。
 *
 * **只讀出貨那一層，不疊使用者的 patch**：測試要的是「出廠是什麼樣」，而不是跑測試的這台
 * 機器上那個人的偏好。`loadPluginConfig` 不給 `userPatch` 就不讀 home——這比傳一個暫存目錄
 * 更直接，因為連「有沒有讀到」這件事都不必假設。
 *
 * **快取是安全的**：每個 plugin 都是模組層級的常數（設定是條目上的資料，不在閉包裡），
 * 所以兩次組裝共用同一顆 plugin 物件不會互相影響。
 *
 * **出貨清單一列都不該掉**（載入是逐列掉的）：掉了一列的話，測試會安靜地拿到一份少了東西的清單，
 * 所以這裡照樣拋，而不是交出殘缺的那一份。
 *
 * @returns 出貨清單，跟產品路徑上零設定時組出來的那一份相同。
 */
let shipped: Promise<readonly PluginEntry[]> | undefined;
export function shippedPlugins(): Promise<readonly PluginEntry[]> {
  shipped ??= loadShipped('出貨清單');
  return shipped;
}

async function loadShipped(
  label: string,
  sources: PluginConfigSources = {},
): Promise<readonly PluginEntry[]> {
  const { plugins, dropped, ignoredConfig } = await loadPluginConfig(sources);
  const problems = [
    ...dropped.map((drop) => drop.message),
    ...ignoredConfig.map((row) => `${row.id} 寫了沒有作用的 config`),
  ];
  if (problems.length > 0) throw new Error(`${label}有列沒掛上：${problems.join('；')}`);
  return plugins;
}

/**
 * 出貨清單拿掉 `time-context` 那一列。
 *
 * 那一列每次 agent 呼叫開頭追加一則帶**牆鐘時間**的使用者訊息，所以：數訊息／數事件／數輪數的測試多一格，
 * 「兩次跑出來逐位元組相同」的測試（重啟對照、相容層對照）因為兩次取樣的秒數不同而不再相同。這些測試問的是別的事，
 * 時間讀數本身的驗收（文字、節流、續接、前綴快取、接線紅燈）在 `time-context-on-tree.test.ts`，用固定時鐘跑。
 *
 * 用法：不相干的測試把 `await shippedPlugins()` 包一層；**要驗時間讀數的測試不要包**。走 `--patch` 的測試改在 patch 裡寫
 * `- id: time-context` ＋ `disabled: true`（{@link TIME_CONTEXT_OFF_PATCH_ROWS}）。
 *
 * @param plugins - 出貨清單（任何一份）。
 * @returns 少了 `time-context` 的同一份清單，其餘順序不變。
 */
export function withoutTimeContext(plugins: readonly PluginEntry[]): readonly PluginEntry[] {
  return plugins.filter((entry) => entry.id !== 'time-context');
}

/** {@link withoutTimeContext} 的 patch 版：接在任何一份 patch 文字後面，把那一列關掉。 */
export const TIME_CONTEXT_OFF_PATCH_ROWS = '- id: time-context\n  disabled: true\n';

/**
 * **serve 的**出貨清單：出貨那一層加上 serve 專屬層（`cordis.serve.yml`），跟 `serve` 零設定時組出來的那一份相同。
 * 要測「serve 才有的列」（每一輪的改動紀錄）用這一份；CLI 的測試用 {@link shippedPlugins}。同樣只讀出貨層、不疊 patch，同樣一列都不能掉。
 *
 * @returns serve 的出貨清單。
 */
let shippedServe: Promise<readonly PluginEntry[]> | undefined;
export function shippedServePlugins(): Promise<readonly PluginEntry[]> {
  shippedServe ??= loadShipped('serve 出貨清單', { shippedLayers: [serveShippedConfigPath()] });
  return shippedServe;
}

/**
 * 部署方把全開那一組加回權限表的 patch：出廠表只有
 * `read-only` 與 `workspace-write`，要量「加回之後跟今天一樣」的測試疊這一份。serve 的測試直接 `--patch` 它。
 */
export const FULL_ACCESS_PATCH = fileURLToPath(
  new URL('./presets-full-access.patch.yml', import.meta.url),
);

/**
 * 出貨清單疊上 {@link FULL_ACCESS_PATCH}：跟部署方用 `--patch` 加回全開之後組出來的那一份相同。
 * 走真的 patch 載入路徑，不在這裡手改條目——patch 檔寫壞了，這裡就拋。同樣一列都不能掉。
 *
 * @param options.serve - 底下是 serve 的出貨清單（{@link shippedServePlugins}）；省略是 CLI 的（{@link shippedPlugins}）。
 * @returns 權限表含 `danger-full-access` 的出貨清單。
 */
const shippedFullAccess = new Map<boolean, Promise<readonly PluginEntry[]>>();
export function shippedPluginsWithFullAccess(
  options: { readonly serve?: boolean } = {},
): Promise<readonly PluginEntry[]> {
  const serve = options.serve ?? false;
  let loaded = shippedFullAccess.get(serve);
  if (loaded === undefined) {
    loaded = loadShipped('加回全開的清單', {
      ...(serve && { shippedLayers: [serveShippedConfigPath()] }),
      overlays: [FULL_ACCESS_PATCH],
    });
    shippedFullAccess.set(serve, loaded);
  }
  return loaded;
}

export const OPTIONAL_ROWS_PATCH = fileURLToPath(
  new URL('./optional-rows.patch.yml', import.meta.url),
);

/** {@link OPTIONAL_ROWS_PATCH} 裡打開三列的部分，不含假模型腳本。 */
export function optionalRowsFlagsText(): string {
  return optionalRowsText((id) => id !== 'cli-script');
}

/** {@link OPTIONAL_ROWS_PATCH} 裡只換假模型腳本（`cli-script`）的部分。 */
export function echoScriptPatchText(): string {
  return optionalRowsText((id) => id === 'cli-script');
}

function optionalRowsText(keep: (id: string) => boolean): string {
  const rows = parse(readFileSync(OPTIONAL_ROWS_PATCH, 'utf8')) as { readonly id: string }[];
  const kept = rows.filter((row) => keep(row.id));
  if (kept.length === 0 || kept.length === rows.length) {
    throw new Error(`${OPTIONAL_ROWS_PATCH} 裡要同時有 cli-script 與其他列`);
  }
  return stringify(kept);
}

const shippedOptionalRows = new Map<boolean, Promise<readonly PluginEntry[]>>();
/** 出貨清單疊上 {@link OPTIONAL_ROWS_PATCH}；`serve` 選 serve 的出貨清單。 */
export function shippedPluginsWithOptionalRows(
  options: { readonly serve?: boolean } = {},
): Promise<readonly PluginEntry[]> {
  const serve = options.serve ?? false;
  let loaded = shippedOptionalRows.get(serve);
  if (loaded === undefined) {
    loaded = loadShipped('掛回停用列的清單', {
      ...(serve && { shippedLayers: [serveShippedConfigPath()] }),
      overlays: [OPTIONAL_ROWS_PATCH],
    });
    shippedOptionalRows.set(serve, loaded);
  }
  return loaded;
}

/**
 * 出貨清單上某一列的設定換成 `config`（整份替換）：跟部署方用 `--patch` 改那一列之後組出來的相同。
 *
 * **走真的 patch 載入路徑，不手改條目**：樹上的函式插件那一列是橋接列，直接 `{ ...entry, config }` 蓋掉條目的設定
 * 不會生效（樹上那一列的設定來自載入器，不是條目物件），所以要換設定一律走 patch。patch 檔寫在暫存目錄，載完就刪。
 *
 * @param rowId - 要換設定的列 id。
 * @param config - 那一列新的設定。
 * @param options.serve - 底下是 serve 的出貨清單（{@link shippedServePlugins}）；省略是 CLI 的（{@link shippedPlugins}）。
 * @returns 其餘照出貨清單的清單。
 */
export async function shippedPluginsWithConfig(
  rowId: string,
  config: object,
  options: { readonly serve?: boolean } = {},
): Promise<readonly PluginEntry[]> {
  return shippedPluginsWithConfigs([{ id: rowId, config }], options);
}

/** 同 {@link shippedPluginsWithConfig}，一次換好幾列的 `config`（每列整份替換）。 */
export async function shippedPluginsWithConfigs(
  rows: readonly { readonly id: string; readonly config: object }[],
  options: { readonly serve?: boolean } = {},
): Promise<readonly PluginEntry[]> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-patch-config-'));
  try {
    const patch = join(dir, 'row.patch.yml');
    // JSON 是合法的 YAML：不必在這裡再寫一份序列化。
    await writeFile(patch, JSON.stringify(rows));
    const { plugins, dropped } = await loadPluginConfig({
      ...(options.serve === true && { shippedLayers: [serveShippedConfigPath()] }),
      overlays: [patch],
    });
    if (dropped.length > 0) {
      throw new Error(`換設定的清單有列沒掛上：${dropped.map((drop) => drop.message).join('；')}`);
    }
    return plugins;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 出貨清單上那一列假模型（id `cli-script`，腳本是它的 config）。
 *
 * **給自己寫清單的測試**：直接餵 `createCliAgent` 一份手寫的條目（不是出貨清單）時，清單上沒有任何模型來源，
 * `agent-default-model` 的預設值指的那一列不存在，組裝當場拋。
 * 要假模型就把這一列放進自己的清單，拿到的就是產品出貨的那份腳本。
 *
 * @returns 出貨的 `cli-script` 條目。
 * @throws {Error} 出貨清單上找不到那一列——改了名，這裡要跟著改。
 */
export async function shippedModelRow(): Promise<PluginEntry> {
  const row = (await shippedPlugins()).find((entry) => entry.id === 'cli-script');
  if (row === undefined) throw new Error('出貨清單上沒有 cli-script 那一列');
  return row;
}

/**
 * 在出貨清單上**換一顆腳本模型**：覆寫 `cli-script` 那一列（`@nexus/plugin-model-script`）的 `config.turns`，把
 * `agent-default-model` 指向它——跟 `scripted-serve.ts` 那份 patch 的形狀一樣，只是這裡直接改條目、不經檔案。
 *
 * **給「要在產品組裝（`createCliAgent`）上跑一條自訂工具回合」的測試**：
 * 組裝是真的，只換模型。要讀模型實例（`boundToolNames`、`prompts`）就用 `createCliAgent` 回傳的 `model`。
 * 腳本是資料（`ScriptedTurn` 的 `content`／`toolCalls`／`usage`／`error`）；要共用 `shared` 狀態的案例留在手搭的組裝上。
 *
 * @param plugins - 底下那份清單，通常是 {@link shippedPlugins}，也可以是樹上載好的清單。
 * @param turns - 腳本。
 * @returns 換好模型的清單，原清單不動。
 * @throws {Error} 清單上找不到選擇列或 `cli-script` 那一列——出貨清單改了名，這裡要跟著改，不要靜靜退回出貨的腳本。
 */
export function withScriptedModel(
  plugins: readonly PluginEntry[],
  turns: readonly ScriptedTurn[],
): PluginEntry[] {
  let selected = false;
  let script = false;
  const rows = plugins.map((entry) => {
    if (entry.id === 'agent-default-model') {
      selected = true;
      return { ...entry, config: { provider: SCRIPT_MODEL_ID } };
    }
    if (entry.id !== SCRIPT_MODEL_ID) return entry;
    script = true;
    return { ...entry, config: { turns } };
  });
  if (!selected) throw new Error('清單上沒有 agent-default-model 那一列，換不了模型');
  if (!script) throw new Error(`清單上沒有 ${SCRIPT_MODEL_ID} 那一列，換不了模型`);
  return rows;
}

/**
 * 「有人在答」的答題管道，給掛了 `ask-user` 的測試用。
 * 工具沒有人提供 `channel` 時在呼叫當下拒絕，所以要實際問問題的測試得明著交一份，放在 `ask-user` 前面（它載入時就讀）。
 * 經 `createCliAgent` 的測試不需要：那條路徑自己算一份交出去。
 */
export const humanChannelPlugin = (): PluginEntry =>
  createHostServicesPlugin({ channel: { kind: 'human' } }, 'test-human-channel');

/**
 * 給**直接呼叫 `loadPlugins`** 的測試：出貨清單的 `system-prompt` 那一列折進 thread 時要讀這次組裝的 `model`／`cwd`，
 * 產品路徑上由 `createNexusAgent` 交；直接載清單的測試沒有經過它，自己補一份，放最前面，跟產品路徑同一個位置。
 * 經 `createNexusAgent` 或 `createCliAgent` 的測試不需要這個——那兩個入口自己交，再交一份後者蓋掉前者。
 *
 * @param plugins - 要載的清單，通常是出貨的那一份。
 * @returns 前面多一顆交預設值的條目。
 */
export function withSystemPromptVariables(plugins: readonly PluginEntry[]): PluginEntry[] {
  return [
    systemPromptDefaultsEntry({ model: 'test-model', cwd: '/' }, 'test-system-prompt-variables'),
    ...plugins,
  ];
}

/**
 * 「這條 thread 什麼都不接」：手搭 `ThreadAgent` 的測試用，它的 agent 是腳本或替身，與會話消費者無關。
 * **要量遙測或參與者的測試不該用它**，用 `createCliAgent` 回傳的 `attachSessions`（`ThreadAgent` 上這一格必填）。
 */
export const noSessions: AttachSessions = () => ({ detach: async () => {} });

/**
 * 一個真的、但沒有人註冊過任何命令的命令註冊點。
 *
 * `ThreadAgent.commands` 是必填的（理由見它自己的說明），所以只驗線的測試也得給一個。
 * **給真的註冊點而不是 `undefined as never`**：後者型別上騙得過去，但那樣 `slash.list`
 * 走到的就不是真的程式碼了。
 *
 * @returns 一個空的註冊點，只露出這條線用得到的兩支。
 */
export function emptyCommandPoint(): Pick<CommandRegistrationPoint, 'find' | 'list'> {
  return createRegistry().commands;
}

/**
 * 測試用的登入會話與認證。
 *
 * **換的是密鑰與帳號簿，不是那道檢查**：`createWireHandler` 的 `auth` 是必填的，測試把這一個交進去，
 * 請求再帶一顆它自己簽的帳號 cookie。產品路徑上的密鑰來自 harness home 的檔、帳號來自帳號簿（`serve-run.ts`）。
 * 有效期放寬到用假時鐘怎麼跳都不會過期：這裡測的是 handler 的行為，不是逾時（逾時在 `accounts/login-sessions.test.ts`）。
 */
export const TEST_BROWSER_SESSION_SECRET = Buffer.alloc(32, 7);
const TEST_ACCOUNT_ID = 'test-user';
const TEST_ACCOUNT: Account = {
  id: TEST_ACCOUNT_ID,
  role: 'developer-admin',
  passwordHashes: ['scrypt$test'],
  passwordChangedAt: 0,
  mustChangePassword: false,
  failedAttempts: 0,
  lockedUntil: null,
  lastLoginAt: null,
  createdAt: 0,
  disabled: false,
  resetToken: null,
};

/**
 * 認得 {@link TEST_ACCOUNT_ID} 這一個假帳號的登入會話表，用指定的密鑰與有效期。
 * 測試要「別把密鑰簽的」或「馬上過期的」會話時用它；預設的有效期放寬到假時鐘跳不過。
 */
export function testLoginSessions(
  secret: Buffer = TEST_BROWSER_SESSION_SECRET,
  limits: { readonly idleTimeoutMinutes: number; readonly maxSessionHours: number } = {
    idleTimeoutMinutes: 60 * 24 * 365 * 100,
    maxSessionHours: 24 * 365 * 100,
  },
): LoginSessions {
  return new LoginSessions(
    secret,
    limits,
    {
      get: (id) => (id === TEST_ACCOUNT_ID ? TEST_ACCOUNT : undefined),
      isDisabled: (id) => id !== TEST_ACCOUNT_ID,
    },
    () => Date.now(),
  );
}

export const TEST_BROWSER_AUTH = testLoginSessions();

/**
 * 主機擁有者身分，不看請求。對話行程（`/internal/…` 路由只給擁有者）的處理器在測試裡用它；前台那一側用
 * {@link TEST_BROWSER_AUTH} 的帳號身分。
 */
export const TEST_OWNER_AUTH: WireAuth = { authenticate: () => OWNER_PRINCIPAL };

/** 對 {@link testLoginSessions} 發一顆登入 cookie（`名字=值`）。 */
export function issueTestCookie(sessions: LoginSessions, authority: string): string {
  const issued = sessions.issue(
    authority,
    { id: TEST_ACCOUNT_ID, mustChangePassword: false },
    false,
  );
  if (issued === undefined) throw new Error('測試的登入會話表滿了');
  return issued.setCookie.split(';', 1)[0]!;
}

const testSessionCookies = new Map<string, string>();

/**
 * 對 {@link TEST_BROWSER_AUTH} 發一顆給某個 authority 的登入 cookie；同一個 authority 只發一次，之後共用。
 *
 * @param authority - 請求的 `Host`（cookie 的名字與簽章都綁它）。
 * @returns `名字=值`，可以直接放進 `cookie` 標頭。
 */
export function testSessionCookie(authority = 'localhost'): string {
  const cached = testSessionCookies.get(authority);
  if (cached !== undefined) return cached;
  const cookie = issueTestCookie(TEST_BROWSER_AUTH, authority);
  testSessionCookies.set(authority, cookie);
  return cookie;
}

/**
 * 把 handler 當 fetch 用時的請求：補上一個 loopback 的 `Host` 與一顆有效的會話 cookie。
 *
 * handler 在任何路徑判斷之前先過瀏覽器信任圍欄（`request-trust.ts`），再驗會話；而
 * `new Request(url)` 不會替你帶 `Host`——真的 HTTP/1.1 請求一定有，所以圍欄缺 Host 就拒、不退回去讀 URL。
 * 測試的 base URL（`http://wire.test` 之類）跟 Host 無關，保留原樣。呼叫端自己帶了 `cookie` 就不蓋。
 *
 * **帶了 `signal` 的話，這個請求要活到那個 signal 中止為止**：`new Request(url, { signal })` 的 `request.signal` 是
 * 一個「跟隨」原 signal 的衍生 signal，而 Node 只用弱參考把它掛在原 signal 上——沒人抓著那個 Request 的時候，一次完整
 * GC 會把它回收，之後原 signal 中止，衍生的那個永遠不會跟著中止。
 * 測試把 `AbortController` 交給 client、而 client 的 `fetch` 是 `handler.handle(loopbackRequest(…))`
 * 時，handler 那頭等 `request.signal` 中止來收線，收不到就卡到測試逾時（`token-meter-wire.test.ts` 的 `await draining` 量過：
 * 修之前四次跑掉三次，每次卡 30 秒；留住請求之後連跑都過）。真的 HTTP 請求不會遇到，Node 的伺服器自己抓著它。
 *
 * @param input - 請求 URL。
 * @param init - 其餘照 `fetch` 傳進來的原樣。
 * @returns 帶著 `host: localhost` 與 {@link TEST_BROWSER_AUTH} 認得的 cookie 的請求。
 */
export function loopbackRequest(input: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set('host', 'localhost');
  if (!headers.has('cookie')) headers.set('cookie', testSessionCookie('localhost'));
  const request = new Request(input, { ...init, headers });
  // 監聽器的閉包抓著 request：原 signal 活著它就活著，中止之後（`once`）自然放掉。
  init?.signal?.addEventListener('abort', () => void request, { once: true });
  return request;
}

const SERVE_TEST_ACCOUNT = 'serve-test';
export const SERVE_TEST_PASSWORD = 'serve-test-password-0001';
const serveCookies = new Map<string, Promise<string>>();

/**
 * 對一台真的 `runServe` 走產品路徑上的帳號登入，拿到登入 cookie。
 *
 * 帳號寫進那台 serve 的 home（`accounts.json`，同命令列的 `account add`），再 `POST auth/login`。
 * **同一台只登入一次**：登入端點全站共用一個速率桶，而且密碼雜湊很慢，每個請求都重新登入會撞到 429。
 *
 * @param running - `runServe` 回的那台（要有 `url` 與 `home`）。
 * @param options - `fresh`：不用記著的那一顆、重新登入。serve 重啟過之後登入的狀態都沒了（住在記憶體），要用它。
 *   `as`：改用這個帳號與角色登入（省略是 `developer-admin` 的測試帳號）。
 * @returns `名字=值`。
 */
export function loginToServe(
  running: { readonly url: string; readonly home: string },
  options: {
    readonly fresh?: boolean;
    readonly as?: { readonly id: string; readonly role: AccountRole };
  } = {},
): Promise<string> {
  const account = options.as ?? { id: SERVE_TEST_ACCOUNT, role: 'developer-admin' };
  const key = `${running.url}|${running.home}|${account.id}`;
  let cookie = options.fresh === true ? undefined : serveCookies.get(key);
  if (cookie === undefined) {
    cookie = (async () => {
      const store = AccountStore.load(join(running.home, ACCOUNTS_FILE), {
        policy: accountPolicyConfigSchema.parse({}),
      });
      const created = await store.create({
        id: account.id,
        role: account.role,
        password: SERVE_TEST_PASSWORD,
      });
      if (!created.ok && created.reason !== 'exists') {
        throw new Error(`測試帳號建不起來：${created.reason}`);
      }
      const response = await fetch(new URL('auth/login', `${running.url}/`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: account.id, password: SERVE_TEST_PASSWORD }),
      });
      const setCookie = response.headers.get('set-cookie');
      if (response.status !== 200 || setCookie === null) {
        throw new Error(`帳號登入失敗：${response.status}`);
      }
      return setCookie.split(';', 1)[0]!;
    })();
    serveCookies.set(key, cookie);
    cookie.catch(() => serveCookies.delete(key));
  }
  return cookie;
}

/**
 * 每個請求都帶同一顆 cookie 的 `fetch`。
 *
 * @param cookie - `名字=值`。
 * @returns 可以交給 `createWireClient` 的 `fetch`。
 */
export function fetchWithCookie(cookie: string): typeof globalThis.fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('cookie', cookie);
    return fetch(input, { ...init, headers });
  };
}

/**
 * 一台真的 serve 的 wire client：先走產品路徑上的帳號登入，之後每個請求都帶那顆 cookie。
 *
 * cookie 綁的是那台 server 的 authority（含 port），所以重開在別的 port 上要重新換一顆——
 * 對新的那台再叫一次這個函式就是。
 *
 * @param running - `runServe` 回的那台。
 * @returns 帶著會話的 client。
 */
export async function serveClient(running: {
  readonly url: string;
  readonly home: string;
}): Promise<WireClient> {
  const cookie = await loginToServe(running);
  return createWireClient({ baseUrl: running.url, fetch: fetchWithCookie(cookie) });
}

/**
 * 從下行折一輪，折到 root 那顆收尾的 `lifecycle`（`completed` 或 `failed`，含）為止。
 *
 * **判準是那顆 frame，不是 `status`**：人的話由 `inbox` 的 `claimed` 在開跑前畫，那一刻 `status` 還是 `idle`，
 * 看 `status` 的話這一輪還沒開跑就收手了。停在核准點時 root 照樣發 `completed`，所以停在那裡也會回來；人按停止時
 * 發的是 `failed`（帶 `aborted`）。下行在收尾之前斷掉就拋，不默默回半份。
 *
 * @param events - `openEvents` 開的那條下行，要在 `runStart` 之前開好。
 * @param from - 從哪一份狀態折起。同一條下行上說第二句時，把上一句折完的傳進來。
 * @returns 折到收尾那顆為止的狀態。
 */
export async function foldTurn(
  events: AsyncIterator<Event>,
  from: ConversationState = emptyConversation(),
): Promise<ConversationState> {
  let state = from;
  for (;;) {
    const next = await events.next();
    if (next.done === true) throw new Error('下行在 root 收尾之前就斷了');
    state = reduceConversation(state, next.value);
    const data = next.value.params.data as { event?: unknown; graph_name?: unknown } | null;
    if (
      next.value.method === 'lifecycle' &&
      next.value.params.namespace.length === 0 &&
      data?.graph_name === 'root' &&
      (data.event === 'completed' || data.event === 'failed')
    ) {
      return state;
    }
  }
}

/** fixture plugin 註冊的工具名。 */
export const NOTE_TOOL_NAME = 'take_note';

/**
 * 一個記筆記的假 plugin。
 *
 * 它同時示範了 plugin 端的三個註冊點：宣告能力、註冊工具、擋掉一組路徑。**那條 deny
 * 是刻意放的**——`permissions` 是 fold 的輸出裡唯一會被基座再驗一次的東西
 * （`createFilesystemMiddleware()` 只要看到規則就跑 `validatePermissionPaths()`：
 * 非絕對路徑、含 `..`、含 `~` 一律拋錯），而那道檢查 `fold.test.ts` 碰不到。正面路徑
 * 帶著一條真的 deny 走完，兩個驗證器才會在這裡碰一次面。
 *
 * @param options - `deny` 給 `false` 可以拿掉那條規則。
 * @returns 可載入的 plugin。
 */
export function createNotePlugin(options: { deny?: boolean } = {}): PluginEntry {
  return {
    plugin: {
      name: 'note',
      apply(registry) {
        registry.capabilities.provide('note');
        registry.tools.register(
          tool(({ text }) => `已記下：${text}`, {
            name: NOTE_TOOL_NAME,
            description: '把一段文字記下來。',
            schema: z.object({ text: z.string().describe('要記下的內容') }),
          }),
        );
        if (options.deny !== false) {
          registry.permissions.deny(['/secrets/**'], { except: ['/secrets/public/**'] });
        }
      },
    },
  };
}

/**
 * 一個只把 backend 掛到某個路徑前綴上的假 plugin。
 *
 * 用來證明**組裝點真的有給 default backend**：fold 對「有人掛了路由卻沒有兜底的那個」
 * 是報錯的，所以這個 plugin 載得起來本身就是那件事的證據。
 *
 * @param routePrefix - 掛載點，要以 `/` 開頭且結尾。
 * @returns 可載入的 plugin。
 */
export function createMountPlugin(routePrefix: string): PluginEntry {
  return {
    plugin: {
      name: 'mount',
      apply: (registry) => void registry.backend.mount(routePrefix, new StateBackend()),
    },
  };
}

/**
 * 一個什麼都不做、只有名字有意義的工具。
 * @param name - 工具名。
 * @returns 可註冊的工具。
 */
export function fakeTool(name: string): StructuredTool {
  return tool(() => `${name} 跑過了`, {
    name,
    description: `測試用的 ${name}`,
    schema: z.object({}),
  });
}

/**
 * 一個只註冊指定工具名的假 plugin，用來製造撞名。
 * @param name - 要註冊的工具名。
 * @param scope - 註冊到哪一層，省略即全域。
 * @returns 可載入的 plugin。
 */
export function createToolPlugin(name: string, scope?: string): PluginEntry {
  return {
    plugin: {
      name: `provides-${name}`,
      apply(registry) {
        registry.tools.register(fakeTool(name), scope === undefined ? undefined : { scope });
      },
    },
  };
}

/**
 * 從 `pendings` 取第 n 顆，並斷言它是**核准**請求。
 *
 * `pendings` 裝得下兩種中斷。**窄化寫成會拋的斷言而不是 `?.`**：「拿到的是問答那一顆」與
 * 「一顆都沒有」在 `?.` 之下都是 `undefined`，而那會讓一條測錯東西的測試綠著。
 */
export function approvalAt(pendings: readonly PendingInput[], index = 0): PendingApproval {
  const pending = pendings[index];
  if (pending === undefined || !isApprovalPending(pending)) {
    throw new Error(`pendings[${index}] 不是核准請求：${JSON.stringify(pending)}`);
  }
  return pending;
}

/** `pendings` 裡每一顆核准請求的工具名，攤平。 */
export function approvalToolNames(pendings: readonly PendingInput[]): string[] {
  return pendings.flatMap((pending) =>
    isApprovalPending(pending) ? pending.actions.map((action) => action.name) : [],
  );
}

/**
 * 讀一次 `invoke` 結果裡的虛擬檔案系統（`StateBackend` 寫進圖狀態的 `files`）。
 *
 * middleware 疊是動態的陣列，型別推不出 `files` 這一欄，所以測試經這個函式讀。
 *
 * @param result - `agent.invoke()` 的結果。
 * @returns 路徑對檔案資料；沒有就是空物件。
 */
export function virtualFilesOf(result: object): Record<string, FileData | undefined> {
  return (result as { files?: Record<string, FileData | undefined> }).files ?? {};
}

export { serverLogBody, serverLogLevel };

/**
 * 把 `runServe` 的 `log` 收進一個陣列、只留訊息本文。要驗**等級**的測試另給 `raw`：原樣的一行也收進去，
 * 再用 {@link serverLogLevel} 讀等級字母（本文那一份看不到等級）。
 */
export function bodyLog(sink: string[], raw?: string[]): (line: string) => void {
  return (line) => {
    raw?.push(line);
    sink.push(serverLogBody(line));
  };
}

/** 原樣的伺服器日誌行裡，本文以 `prefix` 開頭的那幾行的等級字母。 */
export function levelsOf(raw: readonly string[], prefix: string): (string | undefined)[] {
  return raw
    .filter((line) => serverLogBody(line).startsWith(prefix))
    .map((line) => serverLogLevel(line));
}

/**
 * 測試用的計劃指引。**plan-mode 套件沒有預設值**（部署必給），出貨的那一句寫在 `cordis.yml` 的 `plan-mode` 那一列；
 * 手搭組裝的測試不依賴那一句，只要有一句可以認得。要驗出貨那一句的測試改讀出貨清單（`plan-mode.test.ts` 的 `SHIPPED_GUIDANCE`）。
 */
export const TEST_PLAN_GUIDANCE =
  '【測試用計劃指引】現在在計劃模式，先探索與設計，不要動手改東西。';

/**
 * plan-mode 的相容層外殼：一個條目掛 `mountPlanMode`，逐條 thread 的那一半經 `runThreadSources` 接上這條 thread，給還在相容層手搭組裝的
 * 測試用。宿主那幾格照相容層的 registry 接。
 */
const planModeShell: NexusPlugin<PlanModeConfig> = {
  name: 'plan-mode',
  Config: planModeConfigSchema,
  async apply(registry, config) {
    const sources: ToolThreadSource[] = [];
    mountPlanMode(
      {
        registerTool: (tool) => void registry.tools.register(tool),
        registerCommand: (definition) => void registry.commands.register(definition),
        threadSource: (source) => void sources.push(source),
        forCall: (invocation) => registry.sessions.forCall(invocation),
        channel: () => registry.services.get(CHANNEL_SERVICE),
      },
      config,
    );
    await runThreadSources(
      registry,
      sources.map((threadSource) => ({ threadSource, services: [] })),
      { id: 'plan-mode', module: planModeShell },
    );
  },
};

/** 補上 {@link TEST_PLAN_GUIDANCE} 的 plan-mode 條目：手搭組裝的測試大多不關心指引寫什麼。 */
export function testPlanModePlugin(
  options: { startActive?: boolean; guidance?: string } = {},
): PluginEntry {
  return { plugin: planModeShell, config: { guidance: TEST_PLAN_GUIDANCE, ...options } };
}

export async function until(predicate: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export const isRootDone = (frame: Event): boolean =>
  frame.method === 'lifecycle' &&
  frame.params.namespace.length === 0 &&
  (frame.params.data as { graph_name?: unknown }).graph_name === 'root' &&
  ['completed', 'failed'].includes(String((frame.params.data as { event?: unknown }).event));

export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

export async function pullUntil<
  S extends {
    readonly events: AsyncGenerator<Event, void, undefined>;
    readonly frames: Event[];
    state: ConversationState;
  },
>(session: S, done: (session: S) => boolean): Promise<void> {
  while (!done(session)) {
    const next = await session.events.next();
    if (next.done === true) break;
    session.frames.push(next.value);
    session.state = reduceConversation(session.state, next.value);
  }
}

/**
 * 不能只看 `status === 'idle'`：中斷那一輪自己也會發一顆 `lifecycle completed / root`，還沒 resume 時那個停止條件就會成立。
 * 所以數模型講完幾輪話。
 */
export function settled(turns: number) {
  return (state: ConversationState): boolean =>
    state.status === 'idle' &&
    state.entries.filter((entry) => entry.kind === 'ai' && !entry.streaming).length >= turns;
}

export async function follow(client: WireClient, threadId: string): Promise<Event[]> {
  const frames: Event[] = [];
  const events = await client.openEvents(threadId);
  void (async () => {
    try {
      for await (const frame of events) frames.push(frame);
    } catch {
      // server 收掉時下行會斷，不是測試要量的事。
    }
  })();
  return frames;
}

export const silentIo = () => ({ input: new PassThrough(), output: new PassThrough() });

export function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part as { text?: string }).text ?? '').join('');
  }
  return '';
}

export const toolTextOf = (message: ToolMessage | undefined): string =>
  contentTextOf(message?.content);

export function wireTextOf(message: WireMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return JSON.stringify(message.content ?? '');
  return (message.content as { type?: unknown; text?: unknown }[])
    .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('');
}

export function wireClientOver(handler: Pick<WireHandler, 'handle'>, baseUrl: string): WireClient {
  return createWireClient({
    baseUrl,
    fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
  });
}

/** 沒傳 `attachSessions` 時照產品那樣接日誌（`composeAttachSessions`）。 */
export function wireHandlerOver(
  built: SessionAttachers & Pick<ThreadAgent, 'agent' | 'dispose'>,
  options: {
    onSessions?: (sessions: Parameters<AttachSessions>[0]) => void;
    commands?: ThreadAgent['commands'];
    attachSessions?: AttachSessions;
    stepInbox?: boolean;
    turnClock?: WireHandlerOptions['turnClock'];
  } = {},
): IdleSweepingWireHandler {
  return createWireHandler({
    auth: TEST_OWNER_AUTH,
    ...(options.turnClock !== undefined && { turnClock: options.turnClock }),
    createAgent: async () => ({
      agent: built.agent,
      commands: options.commands ?? emptyCommandPoint(),
      ...(options.stepInbox !== undefined && { stepInbox: options.stepInbox }),
      attachSessions:
        options.attachSessions ??
        ((sessions, backgroundPort) => {
          options.onSessions?.(sessions);
          return composeAttachSessions(built)(sessions, backgroundPort);
        }),
      dispose: built.dispose,
    }),
  });
}

export function memoryStore() {
  const written = new Map<string, SessionEvent[]>();
  const never = () => Promise.reject(new Error('協調器不該讀'));
  const store: SessionStore = {
    list: never,
    open: never,
    resume: never,
    create(header): StoredSession {
      const events: SessionEvent[] = [];
      written.set(header.id, events);
      return {
        append: (batch) => {
          events.push(...batch);
          return Promise.resolve();
        },
        flush: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
    },
  };
  return { store, written };
}

export function middlewareNames(agent: unknown): string[] {
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): string[] | null => {
    if (depth > 5 || node == null || typeof node !== 'object' || seen.has(node)) return null;
    seen.add(node);
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'middleware' && Array.isArray(value)) {
        return value.map((entry) => String((entry as { name?: string })?.name));
      }
      const found = walk(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const names = walk(agent, 0);
  if (!names) throw new Error('找不到 agent 的 middleware stack——基座的內部形狀變了。');
  return names;
}

export function recordingTool(calls: string[]) {
  return tool(
    ({ text }: { text: string }) => {
      calls.push(text);
      return `已記下：${text}`;
    },
    {
      name: 'take_note',
      description: '把一段文字記下來。',
      schema: z.object({ text: z.string().describe('要記下的內容') }),
    },
  );
}

/** 直接寫進 socket 的請求，才寫得出 absolute-form 的請求行與壞掉的網址（fetch 會先幫你正規化）。 */
export function rawRequest(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

/**
 * **刻意用 `next()` 而不是 `for await` ＋ `break`**：`break` 會替你呼叫
 * `iterator.return()` 把整條下行關掉。
 */
export async function drainUntilRootCompleted(
  events: AsyncGenerator<Event, void, undefined>,
): Promise<void> {
  for (;;) {
    const next = await events.next();
    if (next.done === true) return;
    const frame = next.value;
    if (frame.method !== 'lifecycle') continue;
    const data = frame.params.data as { event?: string; graph_name?: string };
    if (data.event === 'completed' && data.graph_name === 'root') return;
  }
}

export function namesOf(events: readonly SessionEvent[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'tool/call') {
      const { callId, name } = (event as SessionEvent<'tool/call'>).data;
      names.set(callId, name);
    }
  }
  return names;
}

export function chain(n: number): unknown[] {
  const root: unknown[] = [];
  let tail = root;
  for (let level = 1; level < n; level++) {
    const next: unknown[] = [];
    tail.push(next);
    tail = next;
  }
  return root;
}

export function inboxPushes(frames: readonly Event[]): InboxPayload[] {
  return frames.flatMap((frame) => {
    const data = frame.params.data as { name?: unknown; payload?: unknown } | null;
    return frame.method === 'custom' && data?.name === INBOX ? [data.payload as InboxPayload] : [];
  });
}

export function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(flatten).join('\n');
  if (content !== null && typeof content === 'object') {
    const text = (content as { text?: unknown }).text;
    return typeof text === 'string' ? text : JSON.stringify(content);
  }
  return String(content);
}

export function textOf(message: ToolMessage | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (content ?? [])
    .map((block) => ((block as { text?: unknown }).text as string | undefined) ?? '')
    .join('');
}

export function useCleanup() {
  const pending: (() => unknown)[] = [];
  afterEach(async () => {
    const errors: unknown[] = [];
    for (const close of pending.splice(0).reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, '收尾失敗');
  }, 60_000);

  const defer = (close: () => unknown): void => {
    pending.push(close);
  };
  return {
    defer,
    track<T extends { dispose(): unknown } | { close(): unknown }>(resource: T): T {
      defer(() => ('dispose' in resource ? resource.dispose() : resource.close()));
      return resource;
    },
  };
}

/**
 * 一份 `live-model` 設定的模型來源：插件的 `liveModelServices` 直接包成 {@link LiveModelSource}，不搭樹。
 * 給「拿一份手寫的 live 設定建模型、型錄或模型選擇」的測試；跟組裝根經清單那一列取到的是同一個插件的服務。
 *
 * @param config - 驗過的 `live-model` 設定。
 */
export function liveSourceOf(config: LiveModelConfig): LiveModelSource {
  return liveModelSource(LIVE_MODEL_ID, liveModelServices(config));
}
