import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';

/**
 * e2e 用的 serve：子行程起編好的 `harness/apps/harness/lib/`（per-thread 起出貨的 `serve.js`，沒設行程模型起測試入口 `serve-in-process.js`；整輪開始時由 `build-lib.global-setup.ts` 編），模型換成腳本提供者，網頁是 serve 自己供應的
 * 出貨 `dist/`（跟產品同源）。瀏覽器經帳號登入進去：起 serve 之前先用 B 的命令列子指令在它的 home 建一個帳號，
 *   測試再用 {@link E2eServe.signIn} 在頁面的 context 裡登入。
 *
 * - **子行程，不 import harness**：`@nexus/harness` 依賴 `@nexus/web`，反過來就成環；同行程起 serve 也要搬 harness 那一整套
 *   測試設定（模組解析、工具子行程與檔案鎖的 mock）。
 * - **腳本走 `--patch`**：跟
 *   `harness/apps/harness/src/scripted-serve.ts` 的 `scriptedPatchText` 同一個約定（照上一條不 import 它）。不另插一列：組合模式下
 *   v2 的列 id 要等於插件 id（`plugin-host.ts` 的 `checkModelRow`），別的 id 會被丟掉、thread 開不起來。腳本欄位見
 *   `harness/packages/nexus-plugin-model-script/src/index.ts` 檔頭。呼叫方可在前面多接幾列（`extraRows`）。
 * - **不比呼叫端活得久**：serve 經 harness 的看守程式（`serve-leash.mjs`，用路徑執行、不 import）起。呼叫端行程結束、
 *   父行程不在了（vitest 主行程被殺）或在一支測試裡起的那支測試結束（含逾時），serve 都收掉。
 * - **真模型那條路**：給了 `liveBaseUrl` 就帶 `--live`，只收本機（`127.0.0.1`）的假端點，金鑰是寫死的假值；要旁路模型（每輪標籤）的測試才用。
 * - **零憑證**：子行程（帳號 CLI 與 serve）的環境只有 `PATH` 與暫存的 `HOME`、
 *   `NEXUS_AGENT_HOME`，不繼承呼叫端的環境；cwd 與 home 都是暫存目錄，讀不到任何 `.env`，key 進不來。模型是行程內的腳本，不打模型端點。
 * - **行程模型**：跑 e2e 的環境設了 `NEXUS_E2E_PROCESS_MODEL=per-thread` 就用 per-thread 起（#2341，只在 Linux
 *   起得來），監督行程的路徑由 `NEXUS_SUPERVISOR_BIN` 給。
 * - **agent loop**：設了 `NEXUS_E2E_AGENT_LOOP` 就照它帶 `--agent-loop`，沒設是 serve 的預設 `langgraph`。
 * - 這幾個變數都在這一端讀，不傳進子行程，見 {@link e2eServeInvocation}。
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LEASH = fileURLToPath(
  new URL('../../harness/apps/harness/src/serve-leash.mjs', import.meta.url),
);
const SERVE = join(ROOT, 'harness', 'apps', 'harness', 'lib', 'serve.js');
/** 行程內起單一 server 的測試入口（不進出貨的產物），沒設 `NEXUS_E2E_PROCESS_MODEL` 時用它。 */
const SERVE_IN_PROCESS = join(ROOT, 'harness', 'apps', 'harness', 'lib', 'serve-in-process.js');

export const SUBMIT_RECORD_ROW = '- id: submit-record\n  disabled: false\n';

/** 起動日誌裡 serve 說自己在哪的那個網址。 */
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+\/)/;
const ACCOUNT_CLI = join(ROOT, 'harness', 'apps', 'harness', 'lib', 'account-cli.js');
/** e2e 用的帳號：只存在這台暫存的 serve 上。 */
export const E2E_ACCOUNT = { id: 'e2e-user', password: 'e2e-password-0001' } as const;
export const E2E_OTHER_ACCOUNT = { id: 'e2e-other', password: 'e2e-password-0002' } as const;

/**
 * patch 的約定跟 harness 對不上時 serve 照樣起得來：找不到的列印一行跳過，模型退回出廠那份腳本（同樣是假模型）。
 * 起動日誌裡有這行就拋，紅在起服務這一步，不是後面等不到回覆的逾時。
 */
const SKIPPED_PATCH = /patch：找不到[^\n]*/;
/** 起動日誌裡說用哪顆模型的那一行。沒帶 `--live` 時一律是假模型，所以它只擋得住誤帶 `--live`；patch 的 id 對不上由 `SKIPPED_PATCH` 擋。 */
const MODEL_LINE = /模型：(\S+)/;
const SCRIPTED_MODEL = '假模型（ScriptedChatModel）';

/** 腳本的一輪，欄位照 `ScriptedTurn`（只列這裡用到的）。 */
export interface ScriptTurn {
  readonly content: string;
  readonly toolCalls?: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
  readonly tokenDelayMs?: number;
}

/** 起 serve 之前要不要多建帳號。 */
export interface E2eAccounts {
  /** 也建 {@link E2E_OTHER_ACCOUNT}：換帳號、管別人帳號的測試才要。 */
  readonly otherAccount?: boolean;
}

/** 起的是哪兩支腳本、等網址多久。 */
export interface E2eEntry {
  /** per-thread 起的那一支。 */
  readonly serve: string;
  /** 沒設 `NEXUS_E2E_PROCESS_MODEL` 時起的行程內入口。 */
  readonly serveInProcess: string;
  readonly accountCli: string;
  readonly startTimeoutMs: number;
}

/** {@link startE2eServe} 用的那一組；這支工具自己的測試換掉其中幾項。 */
export const SHIPPED_ENTRY: E2eEntry = {
  serve: SERVE,
  serveInProcess: SERVE_IN_PROCESS,
  accountCli: ACCOUNT_CLI,
  startTimeoutMs: 60_000,
};

/** 頁面的 `request`（Playwright 的 `APIRequestContext`，跟頁面共用 cookie）。只列這裡用到的。 */
export interface SignInPage {
  readonly request: {
    post(
      url: string,
      options: { headers: Record<string, string>; data: unknown },
    ): Promise<{ ok(): boolean; status(): number }>;
  };
}

export interface E2eServe {
  /** serve 的網址（沒登入的話瀏覽器開它會被轉到登入頁）。 */
  readonly url: string;
  /** 用 e2e 帳號登入：cookie 落在那個頁面的 context 裡，之後開 `url` 就是登入的。`url` 省略是 {@link E2eServe.url}，重起之後要傳新的。 */
  signIn(page: SignInPage, url?: string): Promise<void>;
  /** serve 的 home（`NEXUS_AGENT_HOME`），例如嵌入方的服務憑證檔建在這裡。 */
  readonly home: string;
  /**
   * 收掉子行程、留著 home（`prepareHome` 不再跑，`extraRows` 照帶），換這份腳本在同一個 home 上再起一次，回傳新的網址
   * （port 重新分配）。腳本從第一輪重新吃：吃到第幾輪記在 serve 的記憶體裡，重起就歸零。
   * 新的起不來就跟 `close` 一樣整個收掉（home 與暫存目錄一起刪）再拋，錯誤同 {@link startE2eServe}；之後再呼叫 `close` 無害。
   */
  restart(turns: readonly ScriptTurn[]): Promise<string>;
  /** 這一次起動的看守程式（`serve-leash.mjs`）的 pid：serve 與它起的行程都是它的子孫。 */
  pid(): number;
  /** 這一次起動（{@link restart} 會歸零）以來子行程印出的 stdout 與 stderr，給測試失敗時附在訊息裡。 */
  output(): string;
  /** 收掉子行程與暫存目錄。 */
  close(): Promise<void>;
}

function scriptRows(turns: readonly ScriptTurn[]): string {
  return `- id: cli-script
  config: ${JSON.stringify({ turns })}
- id: agent-default-model
  config:
    provider: cli-script
`;
}

/** 帶 `--live` 時的假金鑰與設定列：端點只能在本機，失敗不重試。 */
const FAKE_LIVE_KEY = 'nvapi-fake-for-e2e';
function liveRows(baseUrl: string): string {
  if (new URL(baseUrl).hostname !== '127.0.0.1') {
    throw new Error(`e2e 的 --live 只准打本機的假端點，收到 ${baseUrl}`);
  }
  return `- id: live-model
  config:
    baseUrl: ${JSON.stringify(baseUrl)}
    retryPolicy: { mode: normal, maxRetries: 0 }
`;
}

/** 起 serve 的命令列參數（serve 腳本起，`node` 之後的部分）、patch 檔的內容，與起動之前要不要先建 home。 */
export interface E2eServeInvocation {
  readonly args: readonly string[];
  readonly patch: string;
  readonly createHome: boolean;
}

/**
 * 組出 {@link startE2eServe} 起 serve 用的東西，環境由呼叫端傳進來。
 *
 * - `NEXUS_E2E_PROCESS_MODEL` 沒設或是空字串：起行程內單一 server 的測試入口（`lib/serve-in-process.js`），不帶
 *   `--process-model`、不動 `process-model` 那一列；有 `prepareHome` 才先建 home。
 * - `per-thread`：加 `--process-model per-thread`，patch 最前面改 `process-model` 那一列，`supervisorBinary` 是 `NEXUS_SUPERVISOR_BIN`
 *   （旗標不收路徑）。沒給 `NEXUS_SUPERVISOR_BIN` 就拋，不退回 harness 的 `findSupervisorBinary`（`harness/apps/harness/src/process-launcher.ts`）。home 一律先建（`0700`）。
 * - 其他值拋錯。
 *
 * `NEXUS_E2E_COMPOSITION`（同 `harness/apps/harness/src/serve-under-test.fixture.ts`）是 `1` 時，per-thread 那一列多寫 `composition: true`，
 * 監督行程旁邊要有 `nexus-composition`；沒設或空字串不寫。其他值、或沒設 per-thread 卻設了它，都拋錯。
 *
 * `NEXUS_E2E_AGENT_LOOP` 沒設或是空字串不加旗標；`langgraph`、`native` 加 `--agent-loop <值>`，per-thread 時接在 `--process-model` 前面；其他值拋錯。
 */
export function e2eServeInvocation(options: {
  readonly turns: readonly ScriptTurn[];
  readonly extraRows: string;
  readonly prepareHome: boolean;
  readonly patchPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly liveBaseUrl?: string | undefined;
  /** 兩支入口；省略是出貨的 {@link SHIPPED_ENTRY}。 */
  readonly entry?: Pick<E2eEntry, 'serve' | 'serveInProcess'>;
}): E2eServeInvocation {
  const entry = options.entry ?? SHIPPED_ENTRY;
  const loop = options.env.NEXUS_E2E_AGENT_LOOP ?? '';
  if (loop !== '' && loop !== 'langgraph' && loop !== 'native') {
    throw new Error(
      `NEXUS_E2E_AGENT_LOOP 只認 langgraph、native（或不設），收到 ${JSON.stringify(loop)}`,
    );
  }
  const base = [
    entry.serve,
    '--port',
    '0',
    '--patch',
    options.patchPath,
    ...(loop === '' ? [] : ['--agent-loop', loop]),
    ...(options.liveBaseUrl === undefined ? [] : ['--live']),
  ];
  const modelRows =
    options.liveBaseUrl === undefined ? scriptRows(options.turns) : liveRows(options.liveBaseUrl);
  const rows = `${options.extraRows}${modelRows}`;
  const composition = options.env.NEXUS_E2E_COMPOSITION ?? '';
  if (composition !== '' && composition !== '1') {
    throw new Error(`NEXUS_E2E_COMPOSITION 只認 1（或不設），收到 ${JSON.stringify(composition)}`);
  }
  const model = options.env.NEXUS_E2E_PROCESS_MODEL ?? '';
  if (model === '' && composition === '1') {
    throw new Error('NEXUS_E2E_COMPOSITION=1 要同時設 NEXUS_E2E_PROCESS_MODEL=per-thread');
  }
  if (model === '') {
    return {
      args: [entry.serveInProcess, ...base.slice(1)],
      patch: rows,
      createHome: options.prepareHome,
    };
  }
  if (model !== 'per-thread') {
    throw new Error(
      `NEXUS_E2E_PROCESS_MODEL 只認 per-thread（或不設），收到 ${JSON.stringify(model)}`,
    );
  }
  const supervisor = options.env.NEXUS_SUPERVISOR_BIN ?? '';
  if (supervisor === '') {
    throw new Error(
      'NEXUS_E2E_PROCESS_MODEL=per-thread 要同時設 NEXUS_SUPERVISOR_BIN（監督行程執行檔的絕對路徑）',
    );
  }
  return {
    args: [...base, '--process-model', 'per-thread'],
    patch: `- id: process-model
  config:
    mode: per-thread
    supervisorBinary: ${JSON.stringify(supervisor)}
${composition === '1' ? '    composition: true\n' : ''}${rows}`,
    createHome: true,
  };
}

/** 子行程的整份環境。 */
function childEnv(
  home: string,
  harnessHome: string,
  live = false,
): Record<string, string | undefined> {
  return {
    ...(live && { NVIDIA_API_KEY: FAKE_LIVE_KEY }),
    PATH: process.env.PATH,
    HOME: home,
    NEXUS_AGENT_HOME: harnessHome,
  };
}

function exited(child: ChildProcess): Promise<void> {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once('exit', () => resolve()));
}

/**
 * 起一台 serve，模型是這份腳本。腳本每條 thread 從第一輪開始吃。
 *
 * @param turns - 腳本。
 * @param extraRows - 接在腳本前面的 patch 列（YAML 頂層清單項目，換行結尾），例如改 `host-tools` 那一列。
 * @param prepareHome - serve 起動之前在它的 home 裡放檔，例如嵌入身分對應表。目錄已經建好。
 * @param accounts - 多建哪些帳號。沒給就只建 {@link E2E_ACCOUNT}。
 * @param liveBaseUrl - 本機假端點的 OpenAI 相容網址；給了就走真模型那條路，`turns` 不用。
 * @returns serve 的網址、serve 的 home、子行程輸出、重起與收尾函式。起不來（逾時或先結束）、patch 有列沒套上、或模型不是腳本就拋，錯誤訊息帶起動日誌。
 *   `NEXUS_E2E_PROCESS_MODEL` 不是 `per-thread`／空、`NEXUS_E2E_AGENT_LOOP` 不是 `langgraph`／`native`／空，或 per-thread 卻沒給
 *   `NEXUS_SUPERVISOR_BIN`，也拋（見 {@link e2eServeInvocation}）。
 */
export function startE2eServe(
  turns: readonly ScriptTurn[],
  extraRows = '',
  prepareHome?: (home: string) => Promise<void>,
  accounts?: E2eAccounts,
  liveBaseUrl?: string,
): Promise<E2eServe> {
  return startE2eServeFrom(SHIPPED_ENTRY, turns, extraRows, prepareHome, accounts, liveBaseUrl);
}

/** 同 {@link startE2eServe}，起哪兩支腳本、等網址多久由呼叫方給。 */
export async function startE2eServeFrom(
  entry: E2eEntry,
  turns: readonly ScriptTurn[],
  extraRows = '',
  prepareHome?: (home: string) => Promise<void>,
  accounts: E2eAccounts = {},
  liveBaseUrl?: string,
): Promise<E2eServe> {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-web-e2e-'));
  let closed = false;
  let child: ChildProcess | undefined;
  const stop = async (): Promise<void> => {
    if (child === undefined) return;
    child.kill('SIGTERM');
    await exited(child);
    child = undefined;
  };
  // 可以重複呼叫：逾時之後還沒回來的起動，走到失敗那條路時要再清一次暫存目錄。
  const close = async (): Promise<void> => {
    closed = true;
    await stop();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    // 在任何 await 之前登記：起動還沒回來時那支測試就逾時，也收得到。
    onTestFinished(close);
  } catch {
    // 不在一支測試裡（`beforeAll`、一般腳本）：由呼叫端自己 `close`。
  }
  const patch = join(dir, 'script.patch.yml');
  const invoke = (script: readonly ScriptTurn[]): E2eServeInvocation => {
    return e2eServeInvocation({
      entry,
      turns: script,
      extraRows,
      prepareHome: prepareHome !== undefined,
      patchPath: patch,
      env: process.env,
      liveBaseUrl,
    });
  };
  let invocation: E2eServeInvocation;
  try {
    invocation = invoke(turns);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  await prepareHome?.(harnessHome);
  let output = '';
  const launch = async (next: E2eServeInvocation): Promise<string> => {
    await writeFile(patch, next.patch, 'utf8');
    // 跟 spawn 之間不能有 await。
    if (closed || process.connected === false) {
      throw new Error('這台 serve 已經收掉，或父行程不在了，不起');
    }
    const leash = spawn(process.execPath, [LEASH, ...next.args], {
      cwd: dir,
      env: childEnv(home, harnessHome, liveBaseUrl !== undefined),
      // 自成一組：呼叫端整組被殺時看守程式要活下來收 serve。
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = leash;
    // vitest 主行程被殺時 worker 會留著跑完手上的測試，管道不會自己關。
    const orphaned = (): void => void leash.stdin.end();
    process.once('disconnect', orphaned);
    leash.once('exit', () => process.off('disconnect', orphaned));
    output = '';
    const collect = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
    };
    leash.stdout.on('data', collect);
    leash.stderr.on('data', collect);
    return await listeningUrl(leash, entry.startTimeoutMs, liveBaseUrl !== undefined);
  };
  const restart = async (script: readonly ScriptTurn[]): Promise<string> => {
    const next = invoke(script);
    await stop();
    try {
      current = await launch(next);
      return current;
    } catch (error) {
      await close();
      throw error;
    }
  };
  const signIn = async (page: SignInPage, url?: string): Promise<void> => {
    const origin = new URL(url ?? current).origin;
    const response = await page.request.post(`${origin}/auth/login`, {
      headers: { origin },
      data: E2E_ACCOUNT,
    });
    if (!response.ok()) throw new Error(`e2e 帳號登入失敗：${String(response.status())}`);
  };
  let current = '';
  try {
    await addAccount(entry.accountCli, E2E_ACCOUNT, dir, home, harnessHome);
    if (accounts.otherAccount === true) {
      await addAccount(entry.accountCli, E2E_OTHER_ACCOUNT, dir, home, harnessHome);
    }
    const url = await launch(invocation);
    current = url;
    return {
      url,
      home: harnessHome,
      signIn,
      restart,
      pid: () => child!.pid!,
      output: () => output,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** 等子行程的起動日誌印出它在哪個網址；patch 有列沒套上、模型不是腳本、逾時或先結束就拋，訊息帶起動日誌。 */
function listeningUrl(child: ChildProcess, waitMs: number, live: boolean): Promise<string> {
  let log = '';
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`serve ${String(waitMs / 1000)} 秒內沒起來：\n${log}`)),
      waitMs,
    );
    const onData = (chunk: Buffer): void => {
      log += chunk.toString('utf8');
      const found = LISTENING_URL.exec(log);
      const model = MODEL_LINE.exec(log);
      if (found === null || model === null) return;
      clearTimeout(timer);
      const skipped = SKIPPED_PATCH.exec(log);
      if (skipped !== null) reject(new Error(`patch 有列沒套上（${skipped[0]}）：\n${log}`));
      else if (!live && model[1] !== SCRIPTED_MODEL) {
        reject(new Error(`serve 起來了，模型卻不是腳本（${model[1]}）：\n${log}`));
      } else resolve(found[1]!);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve 起動中結束（exit ${String(code)}）：\n${log}`));
    });
  });
}

async function addAccount(
  accountCli: string,
  account: { readonly id: string; readonly password: string },
  cwd: string,
  home: string,
  harnessHome: string,
): Promise<void> {
  const child = spawn(
    process.execPath,
    [accountCli, 'add', '--id', account.id, '--role', 'developer-admin'],
    { cwd, env: childEnv(home, harnessHome), stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stdin.end(`${account.password}\n`);
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  if (code !== 0) throw new Error(`建 e2e 帳號失敗（exit ${String(code)}）：\n${output}`);
}
