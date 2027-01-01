/**
 * 經宿主連 MCP server：每條對話行程不自己連，向宿主的 `mcp/client` 服務 `open` 一份綁定、再用 `call` 送請求，
 * 宿主整台共用一份連線。協議與切塊見 `docs/internals/mcp-host.md`。
 *
 * 這一層只做一件事：**長得像 SDK 的 `Client`**（{@link HostMcpClient}），交給 {@link attemptsOn} 的 `open` 縫。下游的
 * `connectGeneration`、`toolCallOf`、`Supervisor`、資源來源都不知道連線在宿主那邊。
 *
 * **兩層重連，各管各的**：宿主自己對 MCP server 退避重連，呼叫時沒有活著的連線就當場重連、確定沒執行的重做一次（綁定不變、不通知這一側）；
 * 工具要藏起來或放回來時（停用、啟用，與不會再連的那幾種），宿主在掛著的 `open` 上推 `{ state: { hidden } }`，這一側記在 {@link HostMcpClient.hidden}。
 * 綁定沒了（宿主的 `open` 呼叫結束，包括宿主連線斷了）之後，這一側自己重新 `open`，失敗就照退避再試，直到開成或 `close()`；宿主連線回來（`onReady`）或下一次呼叫進來時不等退避、馬上開。同一時間只有一個（單飛）。所以這個 client 只在自己 `close()` 時呼叫 `onclose`（SDK 的 client 也是；
 * TS 的 `Supervisor` 靠它確認這一代關掉了），宿主重起、server 掉線都不呼叫，`Supervisor` 不會因此重連，也不吃那一列的 `reconnect` 設定。
 *
 * **使用者的一句話最多等一次**（{@link HostOpenOptions.reconnectWaitMs}，預設 {@link DEFAULT_RECONNECT_WAIT_MS}）：等重新 `open` 與宿主等重連共用同一份額度，記在 {@link WaitBudget}。
 * 每次 `call` 帶剩下的額度，宿主回用完之後剩的；用光了就不再等，連著的照樣執行。哪一句由 {@link HostOpenOptions.sentence} 給。
 *
 * **失敗是哪一種**：宿主放在 `call` 收尾值的 `failure` 裡，這一側判的（等不到宿主、太忙、送出後宿主連線斷了、結果拼不回）用同一個 `McpCallFailure`。
 * server 回答的錯誤宿主以服務的錯收尾，照原文。
 *
 * 取代 SDK 替我們做的事，逐項：逾時取消（逾時由宿主算；這一側只在有傳 `timeout` 時留一個更晚的保險計時，防宿主卡死）、`resources/list` 翻頁（呼叫端逐頁走，這裡原樣轉）、掉線分類（宿主自己重連，這一側不分類）、
 * 探活（stdio 的請求逾時、被取消或送不出去之後，宿主在背景探一次，沒回應就照掉線走、收掉子行程重連；HTTP 不探；見 `docs/internals/mcp-host.md`〈橋〉；這裡的 `listTools` 回開時的清單、不送到 server）、`taskSupport`（宿主的清單沒有 `execution`，宿主路徑上擋不到 `taskSupport: 'required'`，已知差異，見 `docs/internals/mcp-host.md`〈跟 TS 的差距〉）。
 *
 * @module
 */

import type { Tool } from '@modelcontextprotocol/client';
import { isMcpFailureKind, McpCallFailure } from '@nexus/mcp-pool';

/** 宿主交連線的服務名。 */
export const MCP_HOST_SERVICE = 'mcp/client';

/** 使用者的一句話，同一台 server 最多等重連多久（毫秒），`reconnectWaitMs` 的預設；同宿主的 `DEFAULT_RECONNECT_WAIT`。 */
export const DEFAULT_RECONNECT_WAIT_MS = 10_000;

/** 額度用光之後，送出之前仍給這麼久（毫秒）：綁定還在就送得出去，宿主自己會馬上回；綁定不在也很快就失敗。 */
const SPENT_GRACE_MS = 250;

/** 宿主說太忙（同時的呼叫滿了）之後，最多再試多久（毫秒）。不算在等重連的額度裡。 */
export const BUSY_WAIT_MS = 5_000;

/** 保險計時比「剩下的額度加執行時限、加兩次建立連線」再晚多久（毫秒）：宿主自己的寬限與結果在路上的時間。 */
const SAFETY_MARGIN_MS = 10_000;

/** `setTimeout` 收得下的上限，超過會變成 1 毫秒。 */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * 宿主回給這一層、要依它分流的錯誤碼。字串要跟宿主上線的一致（`@nexus/host-bridge` 的 `HOST_ERROR_CODES`、`HOST_ABSENCE_CODES`）：
 * 外掛不相依那個套件，型別擋不到對不上，由 harness 的測試釘住。
 */
export const HOST_CODES = {
  badPayload: 'bad_payload',
  unavailable: 'host_unavailable',
  lost: 'host_lost',
  absent: 'host_absent',
  busy: 'busy',
} as const;

/**
 * 綁定沒了或重新 `open` 失敗之後，隔多久再試（毫秒）：從這裡起每連續失敗一次加倍，連上就歸回。有呼叫在等時封頂
 * {@link REBIND_RETRY_MAX_MS}；沒有時封頂 {@link REBIND_IDLE_MAX_MS}，每次再試宿主都可能真的去連一次 server。
 */
const REBIND_RETRY_MS = 50;
const REBIND_RETRY_MAX_MS = 1_000;
const REBIND_IDLE_MAX_MS = 30_000;

/** 一份宿主的 `open`／`call` 呼叫選項。 */
export interface HostCallOptionsLike {
  readonly signal?: AbortSignal;
  /** 串流的方法每推一塊叫一次。 */
  readonly onChunk?: (chunk: unknown) => void;
  /** 呼叫編號配好、送出之前叫一次：`call` 的 `open` 欄位要指到 `open` 那一個的編號。 */
  readonly onId?: (id: number) => void;
  readonly callId?: string;
  /** 誰在呼叫，原樣帶給門面。 */
  readonly caller?: unknown;
}

/**
 * 宿主門面（`@nexus/host-bridge` 的 `HostBridge`）在這一層用到的部分。結構型別：外掛不相依 host-bridge 套件。
 * 沒有宿主時服務表上掛的是一律回 `host_absent` 的門面；走不走宿主看 `MCP_HOST_ROW_SERVICE` 有沒有掛。錯誤用 `code` 分：`host_lost`（送出去之後斷線）、`host_unavailable`／`host_absent`（沒送出去）。
 */
export interface HostCaller {
  call(
    service: string,
    method: string,
    payload: unknown,
    options?: HostCallOptionsLike,
  ): Promise<unknown>;
  onReady(listener: () => void): () => void;
  /**
   * 開對話時沒連上的，之後每輪開頭再試、連上就補上工具（`rounds.ts`）。只有 per-thread 的對話行程標；CLI 經組合行程接宿主時不標。
   */
  readonly lateMount?: true;
}

/** 宿主回了，但說這一台沒連上（{@link HostMcpClient.open}）。訊息是宿主給的原因，只進日誌。 */
export class HostNotConnected extends Error {
  override name = 'HostNotConnected';
  /** @param hidden - 這一台停用中：再試也不會連。 */
  constructor(
    message: string,
    readonly hidden: boolean,
  ) {
    super(message);
  }
}

/** 宿主 `open` 的文件：工具、帶出處標頭的指引、連不上時的原因。 */
interface OpenDocument {
  readonly tools: readonly Tool[];
  readonly instructions: string;
  readonly warning: string | null;
  /** 開的當下這一台的工具要不要藏著。 */
  readonly hidden?: boolean;
  /** `tools` 不是 server 回的（起動時不連線的兩個門面）。真的清單沒有這一欄。 */
  readonly unlisted?: true;
}

/** 拼塊時核對的摘要。 */
interface Summary {
  readonly chunks: number;
  readonly bytes: number;
}

/** 字串塊拼回一份文字，並核對塊數與位元組數。 */
export class Reassembly {
  readonly #pieces: string[] = [];

  push(chunk: unknown): void {
    if (typeof chunk !== 'string') throw new Error('宿主送來的塊不是字串');
    this.#pieces.push(chunk);
  }

  /** @throws 塊數或 UTF-8 位元組數與 `summary` 對不上（缺塊）。 */
  text(summary: Summary): string {
    const text = this.#pieces.join('');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (this.#pieces.length !== summary.chunks || bytes !== summary.bytes) {
      throw new Error(
        `宿主的結果拼不回：收到 ${String(this.#pieces.length)} 塊 ${String(bytes)} 位元組，宣告 ${String(summary.chunks)} 塊 ${String(summary.bytes)} 位元組`,
      );
    }
    return text;
  }
}

function isSummary(value: unknown): value is Summary {
  if (typeof value !== 'object' || value === null) return false;
  const { chunks, bytes } = value as Record<string, unknown>;
  return Number.isSafeInteger(chunks) && Number.isSafeInteger(bytes);
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/** 使用者的一句話還能等多久。同時在等的只算一次；宿主那一側等掉的由它回報（{@link WaitBudget.settle}）。 */
class WaitBudget {
  #left: number;
  #waiting = 0;
  #since = 0;
  /** 宿主等重連等了多久；等宿主自己回來的不算。 */
  waitedMs = 0;

  constructor(
    /** 送給宿主的編號，新的一句比舊的大。 */
    readonly turn: number,
    ms: number,
  ) {
    this.#left = ms;
  }

  #settle(): void {
    if (this.#waiting === 0) return;
    const now = performance.now();
    this.#left = Math.max(0, this.#left - (now - this.#since));
    this.#since = now;
  }

  /** 到這一刻還剩多久（毫秒，整數）。 */
  get left(): number {
    this.#settle();
    return Math.ceil(this.#left);
  }

  /** 開始等；回的函式叫了就算等完，冪等。 */
  start(): () => void {
    this.#settle();
    if (this.#waiting === 0) this.#since = performance.now();
    this.#waiting += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#settle();
      this.#waiting -= 1;
    };
  }

  /** 宿主回報這一句的帳：剩的以小的為準。 */
  settle(leftMs: number, waitedMs: number): void {
    this.#settle();
    this.#left = Math.min(this.#left, leftMs);
    this.waitedMs = Math.max(this.waitedMs, waitedMs);
  }
}

/** 宿主 `call` 收尾的值裡，塊的摘要以外的。 */
interface Ending {
  readonly wait?: { readonly leftMs?: unknown; readonly waitedMs?: unknown };
  readonly failure?: { readonly code?: unknown; readonly message?: unknown };
}

/** 宿主回的帶出處標頭的指引去掉標頭，還給 `instructionsOf`（它會再加一次）。 */
function rawInstructions(attributed: string, serverName: string): string | undefined {
  if (attributed === '') return undefined;
  const header = `### MCP server: ${serverName}\n\n`;
  return attributed.startsWith(header) ? attributed.slice(header.length) : attributed;
}

/** {@link HostMcpClient.open} 的選項。 */
export interface HostOpenOptions {
  /** 宿主 `open` 收的 `server`：{@link McpHostRowBuilder} 的成品。 */
  readonly server: { readonly serverName: string } & Readonly<Record<string, unknown>>;
  /** 要宣告反問能力的旗標，原樣給宿主；宿主路徑上反問的 `_meta` 由宿主一家帶，這一側不送。 */
  readonly elicitation: boolean;
  /** 使用者的一句話最多等多久（毫秒），預設 {@link DEFAULT_RECONNECT_WAIT_MS}：等宿主回來、等宿主重連都算在裡面。 */
  readonly reconnectWaitMs?: number;
  /** 現在是使用者的第幾句；不知道（沒接上會話）回 `undefined`，那時每次呼叫各算一句。 */
  readonly sentence?: () => number | undefined;
  /** 重新 `open` 失敗等記錄。 */
  readonly log?: (message: string) => void;
  /** 舉起就放掉這一份綁定，還在 `open` 的也放棄。 */
  readonly signal?: AbortSignal;
}

/** SDK 的 `callTool` 選項裡這一層讀的那幾個。 */
interface CallOptions {
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly callId?: string;
  readonly caller?: unknown;
}

/** 額度到期時 abort 的 reason，據此回連不上。 */
const DEADLINE = Symbol('reconnect-deadline');

/** 保險計時到期時 abort 的 reason。 */
const SAFETY = Symbol('safety-deadline');

/**
 * 宿主回的錯文字裡 {@link isConnectionLost} 會認成「這一代斷了」的幾句（server 層的 JSON-RPC 錯誤原樣帶來），換成認不得的寫法：
 * 連線在宿主那邊，這一側的監督者不該為它重連。
 */
function neutralized(error: unknown, depth = 0): unknown {
  if (typeof error === 'string') return neutralText(error);
  if (!(error instanceof Error) || depth >= 5) return error;
  const message = neutralText(error.message);
  // `isConnectionLost` 沿 `cause` 往下找，所以整條 cause 鏈都要換。
  const cause = neutralized(error.cause, depth + 1);
  if (message === error.message && cause === error.cause) return error;
  return Object.assign(new Error(message, { cause }), {
    ...(codeOf(error) !== undefined && { code: codeOf(error) }),
  });
}

function neutralText(text: string): string {
  return text
    .replace(/\bNot connected\b/gu, 'not connected')
    .replace(/\bConnection closed\b/gu, 'connection closed')
    .replace(/MCP error -32000/gu, 'MCP error (-32000)');
}

/** 長得像 SDK `Client`、底下是宿主綁定的連線。結構上夠 {@link attemptsOn} 與 {@link toolCallOf} 用。 */
export class HostMcpClient {
  /** 只在自己 `close()` 時叫一次；宿主重起、server 掉線都不叫（宿主自己重連，這一側的重新 `open` 不算掉線）。 */
  onclose?: () => void;

  readonly #caller: HostCaller;
  readonly #options: HostOpenOptions;
  readonly #abort = new AbortController();
  readonly #unsubscribe: () => void;
  readonly #waiters = new Set<() => void>();
  /** 第一次 `open` 的清單；之後重新 `open` 回的不蓋它（宿主可能回空清單加 `warning`）。 */
  #document: OpenDocument | undefined;
  #hidden = false;
  /** 當前綁定的呼叫編號；空窗（還沒綁、宿主斷線）是 `undefined`。 */
  #bound: number | undefined;
  /** 下一次重新 `open` 之前隔多久，還沒照有沒有呼叫在等封頂。 */
  #retryMs = REBIND_RETRY_MS;
  #retryTimer: NodeJS.Timeout | undefined;
  /** 這一段空窗記過的失敗原因：同一句不重複記。同一台壞著時原因可能在幾句之間來回。 */
  readonly #loggedFailures = new Set<string>();
  /** 已經失效的綁定編號：宿主對它們回「沒有已經 ready 的綁定」時，當作沒送出、改送新的。 */
  readonly #stale = new Set<number>();
  /** 重新 `open` 的單飛：同一時間只有一個。 */
  #rebinding = false;
  #attempts = 0;
  #closed = false;
  /** 使用者現在這一句的額度。 */
  #budget: { readonly sentence: number | undefined; readonly wait: WaitBudget } | undefined;

  private constructor(caller: HostCaller, options: HostOpenOptions) {
    this.#caller = caller;
    this.#options = options;
    this.#unsubscribe = caller.onReady(() => {
      // 第一次的 open 由 `open` 自己發；這裡只管之後宿主重連回來。
      if (this.#document !== undefined) this.#ensureBinding();
    });
  }

  /**
   * 向宿主 `open` 這一台，等 `ready`。
   *
   * @throws 宿主取用失敗（`failOnStartupError`）、連不上而帶 `warning`（{@link HostNotConnected}），或拼不回清單；訊息是宿主給的。
   */
  static async open(caller: HostCaller, options: HostOpenOptions): Promise<HostMcpClient> {
    const { signal } = options;
    if (signal?.aborted === true) throw abortError(signal);
    const client = new HostMcpClient(caller, options);
    signal?.addEventListener('abort', () => void client.close(), { once: true });
    try {
      client.#document = await client.#openOnce();
    } catch (error) {
      client.#unsubscribe();
      throw error;
    }
    if (client.#document.warning !== null) {
      const { warning, hidden } = client.#document;
      await client.close();
      throw new HostNotConnected(warning, hidden === true);
    }
    return client;
  }

  /** 宿主說這一台的工具現在要藏起來（停用，或不會再重連）。照最後一次 `open` 的清單文件與它之後推的 `state`。 */
  get hidden(): boolean {
    return this.#hidden;
  }

  /** `listTools` 回的清單是不是 server 回的；不是的話不能拿來核對設定裡的工具名。 */
  get listed(): boolean {
    return this.#document?.unlisted !== true;
  }

  /** 發一次 `open`，ready 時回清單；ready 之後的結局（斷線、取消）在背景處理，只清自己那一次的綁定。 */
  #openOnce(): Promise<OpenDocument> {
    const attempt = ++this.#attempts;
    return new Promise<OpenDocument>((resolve, reject) => {
      const text = new Reassembly();
      let id: number | undefined;
      let ready = false;
      const lose = (error: unknown): void => {
        if (this.#bound !== undefined && this.#bound === id) {
          this.#stale.add(this.#bound);
          this.#bound = undefined;
        }
        if (!ready) {
          reject(error);
          return;
        }
        // 自己關的不記、不再開。
        if (this.#closed) return;
        this.#options.log?.(
          `宿主的綁定沒了：${error instanceof Error ? error.message : String(error)}`,
        );
        // 不能只等 onReady：組合模式下它說的是對話行程自己那一條，可能比組合行程那一條先回來。
        this.#retryLater();
      };
      this.#caller
        .call(
          MCP_HOST_SERVICE,
          'open',
          { server: this.#options.server, elicitation: this.#options.elicitation },
          {
            signal: this.#abort.signal,
            onId: (value) => {
              id = value;
            },
            onChunk: (chunk) => {
              if (typeof chunk === 'string') {
                text.push(chunk);
                return;
              }
              const { ready: summary, state } = (chunk ?? {}) as {
                ready?: unknown;
                state?: { hidden?: unknown };
              };
              if (ready && typeof state?.hidden === 'boolean') {
                if (attempt === this.#attempts) this.#hidden = state.hidden;
                return;
              }
              if (!isSummary(summary)) throw new Error('宿主 open 送來認不得的塊');
              const document = JSON.parse(text.text(summary)) as OpenDocument;
              ready = true;
              if (attempt === this.#attempts) {
                if (this.#bound !== undefined) this.#stale.add(this.#bound);
                this.#bound = id;
                this.#hidden = document.hidden === true;
              }
              this.#wake();
              resolve(document);
            },
          },
        )
        .then(
          () => {
            // open 不收尾；收尾了就是綁定沒了。
            lose(new Error('宿主的 open 呼叫結束了'));
          },
          (error: unknown) => {
            lose(error);
          },
        );
    });
  }

  /** 重新 `open` 的唯一入口，單飛。失敗就排下一次。 */
  #ensureBinding(): void {
    if (this.#closed || this.#bound !== undefined || this.#rebinding) return;
    this.#rebinding = true;
    void this.#openOnce().then(
      () => {
        this.#rebinding = false;
        this.#retryMs = REBIND_RETRY_MS;
        this.#loggedFailures.clear();
      },
      (error: unknown) => {
        this.#rebinding = false;
        if (this.#closed) return;
        const reason = error instanceof Error ? error.message : String(error);
        if (!this.#loggedFailures.has(reason)) {
          this.#loggedFailures.add(reason);
          this.#options.log?.(`重新向宿主 open 失敗：${reason}`);
        }
        // 沒有宿主不會好轉：只替在等的呼叫再試。
        if (codeOf(error) === HOST_CODES.absent && this.#waiters.size === 0) return;
        this.#retryLater();
      },
    );
  }

  /** 隔一下再經 {@link #ensureBinding} 開一次，不在失敗得很快時空轉。 */
  #retryLater(): void {
    const delay =
      this.#waiters.size > 0 ? Math.min(this.#retryMs, REBIND_RETRY_MAX_MS) : this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, REBIND_IDLE_MAX_MS);
    clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => {
      this.#ensureBinding();
    }, delay);
    this.#retryTimer.unref();
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  /** 等到有綁定；`signal` 中止或關了回 `undefined`。 */
  #awaitBound(signal: AbortSignal): Promise<number | undefined> {
    // 沒人等的時候間隔已經拉長，有呼叫進來就從頭算，不然短的額度等不到第二次。
    this.#retryMs = REBIND_RETRY_MS;
    this.#ensureBinding();
    if (this.#bound !== undefined) return Promise.resolve(this.#bound);
    return new Promise((resolve) => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish);
        this.#waiters.delete(check);
        resolve(this.#bound);
      };
      const check = (): void => {
        if (this.#bound !== undefined || this.#closed) finish();
      };
      this.#waiters.add(check);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  /** 使用者現在這一句的額度；換了一句，或不知道是哪一句，就給新的。 */
  #waitBudget(): WaitBudget {
    const sentence = this.#options.sentence?.();
    const current = this.#budget;
    if (current !== undefined && sentence !== undefined && current.sentence === sentence) {
      return current.wait;
    }
    const wait = new WaitBudget(
      (current?.wait.turn ?? 0) + 1,
      this.#options.reconnectWaitMs ?? DEFAULT_RECONNECT_WAIT_MS,
    );
    this.#budget = { sentence, wait };
    return wait;
  }

  /**
   * 送一次請求到宿主那一份連線，拼回結果。
   *
   * 送出之前（等綁定、等宿主連線）用這一句的額度，到了就以自己的 `signal` 中止、不送出。送出之後（`onId` 叫過）由宿主接著用剩下的額度等重連、
   * 算執行逾時，這裡只留一個更晚的保險計時。
   *
   * @throws {McpCallFailure} 判得出原因的失敗。
   */
  async #request(method: string, params: unknown, options: CallOptions = {}): Promise<unknown> {
    const budget = this.#waitBudget();
    const limitMs = options.timeout;
    const { reconnectWaitMs = DEFAULT_RECONNECT_WAIT_MS } = this.#options;
    const fail = (kind: McpCallFailure['kind'], detail?: string, cause?: unknown): McpCallFailure =>
      new McpCallFailure(
        kind,
        {
          waitedMs: budget.waitedMs,
          ...(limitMs !== undefined && { limitMs }),
          ...(detail !== undefined && { detail }),
        },
        { cause },
      );
    const abort = new AbortController();
    const forward = (): void => {
      abort.abort(options.signal?.reason);
    };
    if (options.signal?.aborted === true) forward();
    options.signal?.addEventListener('abort', forward, { once: true });
    let timer: NodeJS.Timeout | undefined;
    let waited: (() => void) | undefined;
    const graceUntil = performance.now() + SPENT_GRACE_MS;
    /** 開始等宿主：用這一句剩下的額度。 */
    const waiting = (): void => {
      clearTimeout(timer);
      waited ??= budget.start();
      timer = setTimeout(
        () => {
          abort.abort(DEADLINE);
        },
        Math.min(MAX_TIMER_MS, Math.max(0, graceUntil - performance.now(), budget.left)),
      );
    };
    const sent = (): void => {
      clearTimeout(timer);
      waited?.();
      waited = undefined;
      if (limitMs === undefined) return;
      timer = setTimeout(
        () => {
          abort.abort(SAFETY);
        },
        // 宿主每送一次，執行時限外另留一段給建立連線，最多是額度的一半；重送一次，加起來就是一份額度。
        Math.min(MAX_TIMER_MS, budget.left + limitMs + reconnectWaitMs + SAFETY_MARGIN_MS),
      );
    };
    const stopped = (): Error => {
      if (abort.signal.reason === DEADLINE) return fail('unreachable');
      if (abort.signal.reason === SAFETY) return fail('timeout');
      return abortError(options.signal);
    };
    let busyUntil: number | undefined;
    waiting();
    try {
      for (;;) {
        const open = await this.#awaitBound(abort.signal);
        if (abort.signal.aborted) throw stopped();
        if (open === undefined) throw fail('unreachable');
        // 編號在送出的這一刻才取、之後到 `call` 之間沒有 await：綁定結算過的編號不會被送出去。
        const current = this.#bound;
        if (current === undefined) continue;
        const text = new Reassembly();
        let summary: unknown;
        try {
          summary = await this.#caller.call(
            MCP_HOST_SERVICE,
            'call',
            {
              open: current,
              method,
              params: JSON.stringify(params),
              wait: { turn: budget.turn, ms: budget.left },
            },
            {
              signal: abort.signal,
              onChunk: (chunk) => text.push(chunk),
              onId: sent,
              ...(options.callId !== undefined && { callId: options.callId }),
              ...(options.caller !== undefined && { caller: options.caller }),
            },
          );
        } catch (error) {
          if (abort.signal.aborted) throw stopped();
          const code = codeOf(error);
          // 沒送出去（宿主還沒連上）：用剩下的額度重試。
          if (code === HOST_CODES.unavailable) {
            waiting();
            await new Promise((resolve) => setTimeout(resolve, 20));
            continue;
          }
          if (code === HOST_CODES.busy) {
            busyUntil ??= performance.now() + BUSY_WAIT_MS;
            if (performance.now() >= busyUntil) throw fail('busy');
            await new Promise((resolve) => setTimeout(resolve, 20));
            continue;
          }
          // 對已失效的編號回「沒有已經 ready 的綁定」：沒送進 server，改送新綁定；對當前編號的是真錯。
          if (
            code === HOST_CODES.badPayload &&
            this.#stale.has(current) &&
            this.#bound !== current
          ) {
            waiting();
            continue;
          }
          if (code === HOST_CODES.absent) throw fail('unreachable', undefined, error);
          if (code === HOST_CODES.lost) {
            throw fail(
              'interrupted',
              'the host connection dropped while this call was running',
              error,
            );
          }
          throw neutralized(error);
        }
        const { wait, failure } = (summary ?? {}) as Ending;
        if (typeof wait?.leftMs === 'number' && typeof wait.waitedMs === 'number') {
          budget.settle(wait.leftMs, wait.waitedMs);
        }
        if (isMcpFailureKind(failure?.code)) {
          throw fail(
            failure.code,
            typeof failure.message === 'string' ? neutralText(failure.message) : undefined,
          );
        }
        if (!isSummary(summary)) throw fail('unusable', '宿主 call 的收尾不是塊數與位元組數');
        try {
          return JSON.parse(text.text(summary)) as unknown;
        } catch (error) {
          throw fail('unusable', error instanceof Error ? error.message : String(error), error);
        }
      }
    } finally {
      clearTimeout(timer);
      waited?.();
      options.signal?.removeEventListener('abort', forward);
    }
  }

  getInstructions(): string | undefined {
    return rawInstructions(this.#document?.instructions ?? '', this.#options.server.serverName);
  }

  /** 宿主不告訴這一側協定世代：inBand 只決定怎麼收結果（多輪反問），用的是送給 `open` 的那個 `elicitation`。 */
  getProtocolEra(): 'modern' | 'legacy' {
    return this.#options.elicitation ? 'modern' : 'legacy';
  }

  getServerCapabilities(): undefined {
    return undefined;
  }

  listen(): Promise<void> {
    return Promise.resolve();
  }

  /** 開的時候宿主給的整份清單；沒有下一頁。 */
  listTools(): Promise<{ tools: readonly Tool[] }> {
    return Promise.resolve({ tools: this.#document?.tools ?? [] });
  }

  /**
   * 呼叫一個工具。宿主路徑上 `_meta`（反問能力）由宿主一家帶；`toolCallOf` 照舊寫的，這裡拿掉。
   *
   * @throws {McpCallFailure} 判得出原因的失敗；server 回答的錯誤原樣丟。
   */
  callTool(params: unknown, options: CallOptions = {}): Promise<unknown> {
    const { _meta: _ignored, ...forwarded } = (params ?? {}) as Record<string, unknown>;
    return this.#request('tools/call', forwarded, options);
  }

  listResources(params?: { cursor: string }, options?: CallOptions): Promise<unknown> {
    return this.#request('resources/list', params ?? {}, options);
  }

  listResourceTemplates(params?: { cursor: string }, options?: CallOptions): Promise<unknown> {
    return this.#request('resources/templates/list', params ?? {}, options);
  }

  readResource(params: { uri: string }, options?: CallOptions): Promise<unknown> {
    return this.#request('resources/read', params, options);
  }

  /** 放掉綁定：取消 open 呼叫（宿主放掉綁定、連線留在池裡）、取消 `onReady` 登記與排著的再試、等綁定的呼叫立刻結算，第一次關時叫一次 `onclose`。冪等，不拋。 */
  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#unsubscribe();
      clearTimeout(this.#retryTimer);
      this.#abort.abort();
      this.#wake();
      this.onclose?.();
    }
    return Promise.resolve();
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error
    ? reason
    : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
}
