/**
 * 宿主的 MCP 連線池（[#1677](https://github.com/DemianLi/nexus-agent/issues/1677)）：**一份設定一份連線**，整個行程的組裝共用。
 *
 * serve 每條 thread 組一次 agent；沒有池的話每次組裝各連一次，一列 stdio 的 MCP 就是每條 thread 一個子行程。所以做成全域
 * 實例：serve 建一份池、經 {@link MCP_POOL_SERVICE} 交給每次組裝，plugin 拿到就向池
 * 取用。**池是選配的**：CLI 不提供，plugin 拿不到就照舊每次組裝自己連（同 #1418 的「可選，缺席就退回」）。
 *
 * ## 規則
 *
 * - **鍵是整份設定加實際的 elicitation 旗標**，`approval` 與 `repeatable` 除外（{@link poolKey}）。改了那一列的設定，下一條 thread 連到新的
 *   一份，開著的 thread 照舊用舊的。
 * - **舊的一份留到 serve 結束**（demian 2026-10-20 拍板 A′）：不數使用者、不回收，池只在 {@link McpConnectionPool.close} 關。
 *   代價是重啟之前出現過幾種設定版本，就最多有幾個子行程。
 * - **監督者一建立就擁有第一次連線**：表裡同步放進那一份，
 *   同一份設定同時取用只連一次。
 * - **建立那一份的取用等第一次連線落定**：寫了 `failOnStartupError: true`
 *   就拋、池裡不留；沒寫就在背景重試（`supervisor.ts`），連上之後開的 thread 拿得到工具。建池時給了
 *   {@link McpConnectionPoolOptions.firstAcquireWaitMs}，沒寫 `failOnStartupError` 的列最多只等那麼久，到期照下一條處理。
 * - **其餘的取用最多等 {@link FIRST_CONNECT_WAIT_MS}**（建池給了 {@link McpConnectionPoolOptions.sharedAcquireWaitMs} 就改等那麼久）：握手卡住時要等 SDK 的請求逾時才收（版本協商 `auto` 先試新協定、
 *   再試舊協定，各等 60 秒；#2125 實測 120 秒），不讓同一把鍵上之後的每一次組裝都跟著卡住。到期就照「連不上」處理這一份組裝：警告、沒有工具
 *   （`failOnStartupError: true` 就拋），連線照樣在背景繼續。偏離見下。
 * - **斷線空窗裡組的 thread 照最近一代的工具清單登記**（掉線只清 client，工具登記留著）：
 *   委派讀的是目前這一代，空窗期呼叫回 `server is disconnected`，重連之後同一條 thread
 *   叫得動。
 * - **放棄重連之後**（Q5 (b)）：下一次取用替這一份重開一個監督者、重新起算預算；開著的 thread 握著舊的那個，照舊隱藏工具。
 * - 重連進度寫進建池時給的日誌（serve 的伺服器日誌），不綁在哪一條 thread 上。
 *
 * **偏離登記：其餘取用的等待上限**（理由 1）。我們的工具在
 * 組裝那一刻就定了（`supervisor.ts` 檔頭偏離 2），不等就一支都拿不到，所以等一段；但等的是別人起的那一次，不能無限期。
 * {@link FIRST_CONNECT_WAIT_MS} 是一次正常握手的好幾倍（PM 審查實測 708 ms 連上），又遠短於 SDK 的請求逾時。
 *
 * **前提**：同一台 server 由整台 serve、跨使用者共用一份連線。server 記在連線上的狀態不再一條 thread 一份；部署方要保證它沒有
 * 連線級狀態，或自己隔開（#1678 第 ⑤ 條）。
 *
 * @module
 */

import { attemptsOn, closeGeneration } from './connection.js';
import { credentialFingerprint } from './credentials.js';
import { FIRST_CONNECT_WAIT_MS } from '@nexus/tools';

import type { ResolvedCredentials } from './credentials.js';
import type { Generation, Listed } from './connection.js';
import type { McpServerConfig } from './config.js';
import type { Redactor } from './redact.js';
import { Supervisor } from './supervisor.js';
import { McpUnreachableError } from './unreachable.js';

/** 池裡的一份：一個監督者，與它最近一代列出的工具。 */
export interface SharedConnection {
  /** 診斷訊息的前綴，例如 `mcp-client(github)`。 */
  readonly label: string;
  /** 這份連線的遮蔽器（憑證值與網址）；連線之後組裝端拋的錯誤用它遮。 */
  readonly redactor: Redactor;
  readonly supervisor: Supervisor<Generation>;
  /** 目前這一代的工具清單；斷線空窗裡是最近一代的；一代都還沒連上是 `undefined`。 */
  listed(): Listed | undefined;
}

/** 一次取用拿到的東西。 */
export interface Acquired {
  readonly shared: SharedConnection;
  /** 第一次連線失敗或等到期限還沒落定時的錯誤；連上過就是 `undefined`。 */
  readonly error: unknown;
}

/** 建池的選項。 */
export interface McpConnectionPoolOptions {
  /** 重連進度、放棄，都寫在這裡（serve 給伺服器日誌）。 */
  log(message: string): void;
  /** error 級的那幾句：關閉確認不到。省略即寫進 {@link log}。 */
  error?(message: string): void;
  /**
   * 建立那一份的取用最多等第一次連線多久（毫秒），只套在沒寫 `failOnStartupError` 的列：那種列連不上只警告、不算掉，
   * 截短等待不改變它掉不掉，只少了這一份組裝的工具。省略即等到落定（serve）。寫入口試掛給 {@link FIRST_CONNECT_WAIT_MS}。
   */
  firstAcquireWaitMs?: number;
  /**
   * 其餘的取用最多等第一次連線多久（毫秒）。省略即 {@link FIRST_CONNECT_WAIT_MS}，產品建池都省略；給測試用，讓結果不看機器多快。
   * 要是有限值且不超過 2147483647，超過 `setTimeout` 會當成馬上到期。
   */
  sharedAcquireWaitMs?: number;
}

/**
 * 池的鍵：設定拿掉 `approval` 與 `repeatable`、鍵排序之後的字串，加實際的 elicitation 旗標。
 *
 * - **拿掉 `approval`**：它只決定每份註冊表的核准閘門，跟連線無關。放進鍵的話，只改核准宣告也會多起一個活到重啟的子行程。
 * - **拿掉 `repeatable`**：同理，它只記錄哪些工具可以重做。
 * - **elicitation 旗標是實際的那一個**（設定開著、而且這次組裝有人可以回答）：它是握手時宣告給 server 的 client 能力，旗標
 *   不同的組裝不能共用一條連線（Q3 (a)）。
 * - **憑證引用放名字（在設定裡）加代入值的指紋**（[#1989](https://github.com/DemianLi/nexus-agent/issues/1989)）：值換了，下一次
 *   取用連新的一份，舊的照上面「舊的一份留到 serve 結束」留著。指紋是行程內隨機金鑰的 HMAC，鍵裡沒有值。
 */
export function poolKey(
  config: McpServerConfig,
  elicitation: boolean,
  credentials: ResolvedCredentials = new Map(),
): string {
  const { approval: _approval, repeatable: _repeatable, ...connection } = config;
  const key = `${stableStringify(connection)}\0elicitation=${String(elicitation)}`;
  const fingerprint = credentialFingerprint(credentials);
  return fingerprint === '' ? key : `${key}\0credentials=${fingerprint}`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 行程級的 MCP 連線池，見檔頭。 */
export class McpConnectionPool {
  private readonly options: McpConnectionPoolOptions;
  /** 鍵 → 目前那一份（還在連第一次的也在）。 */
  private readonly entries = new Map<string, SharedConnection>();
  /** 建過的每一份，含被重開取代的：關池時全部收。 */
  private readonly opened: SharedConnection[] = [];
  private closing: Promise<void> | undefined;

  constructor(options: McpConnectionPoolOptions) {
    this.options = options;
  }

  /**
   * 取這份設定的那一份連線；沒有就建，已放棄重連就重開。建立那一份的取用等第一次連線落定（建池給了
   * `firstAcquireWaitMs`、又沒寫 `failOnStartupError` 時最多等那麼久），其餘最多等 `sharedAcquireWaitMs`（省略即 {@link FIRST_CONNECT_WAIT_MS}）。**找表與建立之間沒有 `await`**，同時來的取用不會各建一份。
   *
   * @param credentials - 這一列已解析的憑證（名字 → 值）。值不同就是另一份連線；鍵裡只放名字與值的指紋。
   * @throws 第一次就連不上（或等到期限還沒連上）而且寫了 `failOnStartupError: true`；池已經關了。
   */
  async acquire(
    config: McpServerConfig,
    elicitation: boolean,
    credentials: ResolvedCredentials = new Map(),
  ): Promise<Acquired> {
    if (this.closing !== undefined) throw new Error('MCP 連線池已經關了');
    const key = poolKey(config, elicitation, credentials);
    const existing = this.entries.get(key);
    if (existing === undefined || existing.supervisor.gaveUp) {
      const shared = this.open(key, config, elicitation, credentials);
      const wait = config.failOnStartupError ? undefined : this.options.firstAcquireWaitMs;
      if (wait !== undefined && (await within(shared.supervisor.ready, wait)) === undefined) {
        return { shared, error: stillConnecting(shared, wait) };
      }
      const outcome = await shared.supervisor.ready;
      if (outcome.ok) return { shared, error: undefined };
      if (config.failOnStartupError) {
        if (this.entries.get(key) === shared) this.entries.delete(key);
        await shared.supervisor.dispose();
        throw new McpUnreachableError(outcome.error);
      }
      return { shared, error: outcome.error };
    }
    const sharedWait = this.options.sharedAcquireWaitMs ?? FIRST_CONNECT_WAIT_MS;
    const outcome = await within(existing.supervisor.ready, sharedWait);
    const error =
      outcome === undefined
        ? stillConnecting(existing, sharedWait)
        : outcome.ok
          ? undefined
          : outcome.error;
    if (error !== undefined && config.failOnStartupError) throw new McpUnreachableError(error);
    return { shared: existing, error };
  }

  /**
   * 收掉池裡每一份（含被重開取代的、還在連第一次的），每一份的期限照監督者的 `GENERATION_CLOSE_TIMEOUT_MS`、同時收。
   * **不等第一次連線**：監督者的 dispose 自己把那一次算進期限。冪等。
   */
  close(): Promise<void> {
    this.closing ??= Promise.all(this.opened.map((shared) => shared.supervisor.dispose())).then(
      () => {},
    );
    return this.closing;
  }

  /** 建一份並**同步**放進表裡；第一次連線交給監督者。 */
  private open(
    key: string,
    config: McpServerConfig,
    elicitation: boolean,
    credentials: ResolvedCredentials,
  ): SharedConnection {
    const { serverName } = config;
    const label = `mcp-client(${serverName})`;
    const { log } = this.options;
    const error = this.options.error ?? log;
    let last: Listed | undefined;
    const attempts = attemptsOn(config, elicitation, credentials, undefined, error);
    const supervisor = new Supervisor<Generation>(
      {
        label,
        policy: config.reconnect,
        // 同 plugin 自己連的那條：收掉上一代的 SDK client 再開一個新的，新子行程、新的 HTTP session。
        connect: () => attempts.connect(),
        abandon: () => attempts.abandon(),
        close: closeGeneration,
        closed: (generation) => generation.closed,
        // dispose 最後收掉最近開的 client：被期限丟下、還在握手的嘗試，或 abandon 沒收乾淨的殘留，連一次都沒連上的也算。
        release: () => attempts.close(),
        watch(generation, onDown) {
          // 每採用一代都會走到這裡：記下它的工具清單，斷線空窗裡組的 thread 照它登記（檔頭）。
          last = generation.listed;
          generation.onDown = onDown;
        },
        report: log,
        error,
      },
      attempts.first(),
      // `failOnStartupError` 那一列第一次就連不上不在背景重試：建立那一份的取用拋出去、收掉這一份。
      { retryFirstFailure: !config.failOnStartupError },
    );
    const shared: SharedConnection = {
      label,
      redactor: attempts.redactor,
      supervisor,
      listed: () => supervisor.current()?.listed ?? last,
    };
    this.entries.set(key, shared);
    this.opened.push(shared);
    return shared;
  }
}

/** 等到期限、第一次連線還沒落定時，這份組裝拿到的錯誤。 */
function stillConnecting(shared: SharedConnection, ms: number): Error {
  return new Error(
    `${shared.label}: still connecting after ${String(ms)}ms — this assembly goes without its tools; the connection keeps trying in the background`,
  );
}

/** `work` 在 `ms` 內落定就回它的值，逾時回 `undefined`。計時器 `unref`、落定就清掉。 */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      resolve(undefined);
    }, ms);
    timeout.unref();
    void work.then((value) => {
      clearTimeout(timeout);
      resolve(value);
    });
  });
}
