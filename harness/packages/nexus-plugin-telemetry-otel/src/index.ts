/**
 * 會話遙測的 OpenTelemetry 後端——[#89](https://github.com/DemianLi/nexus-agent/issues/89)
 * 兩張裡的第二張。
 *
 * **原樣配置 OTel JS SDK**：一個 `LoggerProvider`、一個 `BatchLogRecordProcessor`、
 * 一個 OTLP/HTTP 的 log exporter，把協調器交過來的每一筆 `SessionTelemetryRecord`
 * 映到 `logger.emit()`。**那一次呼叫之後的一切**——批次、重試、排隊、丟失策略——
 * 全部是 SDK 有文件的行為，靠兩個原樣轉交的選項物件設定。
 *
 * 這個套件自己擁有的只有兩件：**mode**，以及**一個外層的關機期限**（SDK 的 export
 * timeout 只包住 `exportCompleted`，包不住它前面那次 `forceFlush()` 的等待）。
 *
 * ## 為什麼自己一包
 *
 * 5 個 `@opentelemetry/*` 是這個 repo 第一次吃這種規模的執行期相依樹。照
 * `@nexus/plugin-quickjs` 與 `@nexus/plugin-mcp` 的先例：**重的相依歸 plugin 自己，
 * `@nexus/core` 保持輕**。
 *
 * ## 偏離（docs/plugin-contract.md〈偏離〉 的偏離規則；原本四條，第三條已撤，編號不重排）
 *
 * **一、預設是 `disabled`。**
 * （[#279](https://github.com/DemianLi/nexus-agent/issues/279) 拍板）往少送那一邊偏，同偏離二；
 * 而且 `feedback-only` 要 `exporter.url`，預設成它的話，什麼都沒給的那一列
 * 會從靜靜關閉變成在掛上時拋。
 *
 * **二、Resource 上沒有 `user.id`。** 沒有匿名識別可放，**不編一個**——退到不送。
 *
 * **三、（已撤）Config 驗證的時刻。**
 *
 * **四、`feedback-only` 只在回饋時送，這件事不住在這裡。** 協調器從
 * [#89](https://github.com/DemianLi/nexus-agent/issues/89) 起由組裝點
 * 組（`agent-factory.ts` 的 `attachTelemetry`，理由見下面 `plugin` 的說明），
 * 回饋時的補送與 `disabled` 收到回饋時的說明都跟著協調器住在那裡，讀的是這裡說出去的 `sharing`。這個後端收到的因此只有該送的，
 * `emit` 不必分 mode。
 *
 * ## 形狀（新契約，[#3411](https://github.com/DemianLi/nexus-agent/issues/3411)）
 *
 * `@nexus/sdk/v2` 的插件：`manifest`（`contract: 'v2'`，`provides` 是 `sessionTelemetry`）加 `apply(handles, config, signal)`，
 * **沒有 default**，不要任何 handle。**沒有一行 import `@nexus/core`**（#1420 的 lint 規則擋它），所以遙測接縫的型別在這裡照
 * 結構寫一份（{@link SessionTelemetryBackend}）；兩邊對得上由 `harness/apps/harness` 的型別檢查守。
 *
 * 服務**整個行程一份、每條 thread 共用**（那一列在樹上只掛一次），而協調器在每條 thread 收掉時轉發 `shutdown()`。所以
 * `shutdown()` 排掉的是**當下那一條 SDK 流水線**，之後的 `emit` 起一條新的；見 {@link OpenTelemetrySessionService}。
 *
 * @module @nexus/plugin-telemetry-otel
 */

import { MAX_TIMER_DELAY_MS } from '@nexus/timeout';
import { SeverityNumber } from '@opentelemetry/api-logs';
import type { AnyValue, Logger } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { CompressionAlgorithm } from '@opentelemetry/otlp-exporter-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

/** 這個 plugin 的名字，也是錯誤訊息的前綴。 */
export const PLUGIN_NAME = 'telemetry-otel';

/** 提供的服務名，宿主以它取這個後端（`@nexus/core` 的 `SESSION_TELEMETRY_SERVICE` 是同一個字串）。 */
export const SESSION_TELEMETRY_BACKEND = 'sessionTelemetry';

/** 服務的契約版本；宿主的範圍在 `harness/apps/harness` 的 `plugin-tree.ts`。 */
export const SESSION_TELEMETRY_CONTRACT_VERSION = '1.0.0';

/** 告警等級，同 `@nexus/core` 的 `SessionTelemetrySeverity`。 */
export type TelemetrySeverity = 'info' | 'warn' | 'error';

/** 交給後端的一筆記錄，同 `@nexus/core` 的 `SessionTelemetryRecord`。 */
export interface TelemetryRecord {
  readonly channel: 'ledger' | 'ops';
  readonly time: number;
  readonly severity: TelemetrySeverity;
  readonly attributes: Readonly<Record<string, string | number>>;
  readonly body: unknown;
}

/** 這個後端提供的服務，同 `@nexus/core` 的 `SessionTelemetryService`。 */
export interface SessionTelemetryBackend {
  readonly sharing: 'full' | 'feedback-only' | 'disabled';
  emit(record: TelemetryRecord): void;
  flush?(): void;
  shutdown(): Promise<void>;
}

/** instrumentation scope 的名字。ledger 與 ops 各一個，收端才分得開。 */
const LEDGER_SCOPE = '@nexus/plugin-telemetry-otel';
const OPS_SCOPE = '@nexus/plugin-telemetry-otel/ops';
const SCOPE_VERSION = '0.0.0';

/**
 * 共享策略。是 seam 的 `SessionTelemetrySharingStatus` 開出來的兩個，`sharing` 直接等於它。
 * seam 的詞彙留著 `full`，但這個後端**不開**、也不當別名
 * （部署方的設定不能授權新的捕獲，只有使用者自己送出的回饋可以，
 * [#750](https://github.com/DemianLi/nexus-agent/issues/750)）。
 *
 * - `feedback-only`：人送出回饋時，把日誌補送到那一顆；其餘時候一筆都不送（見模組說明的偏離四）。
 * - `disabled`：一筆都不送，連 SDK 都不建。
 */
export type TelemetryMode = 'feedback-only' | 'disabled';

const SUPPORTED_MODES: readonly string[] = ['feedback-only', 'disabled'];

/** 省略即關閉。**預設要是不送的那一個**，見模組說明的偏離一。 */
export const DEFAULT_TELEMETRY_MODE: TelemetryMode = 'disabled';

/** SDK 完整關機流程的外層預設寬限。 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 3_000;

/** seam 的三級告警詞彙映到 OTel 的 severity。 */
const SEVERITY: Record<
  TelemetrySeverity,
  { severityNumber: SeverityNumber; severityText: string }
> = {
  info: { severityNumber: SeverityNumber.INFO, severityText: 'INFO' },
  warn: { severityNumber: SeverityNumber.WARN, severityText: 'WARN' },
  error: { severityNumber: SeverityNumber.ERROR, severityText: 'ERROR' },
};

/**
 * 送去 collector 的那一端。
 *
 * **登記的偏離：這裡是一次 API 收窄。** 原本 `exporter` 是**原樣轉交**整個
 * `OTLPExporterNodeConfigBase`，SDK 有什麼欄位就收什麼；改成資料之後只留得下
 * **純資料的那幾格**，因為設定要從 YAML 讀得進來（#454），而那個型別允許傳函式
 * （`headers` 可以是 `HeadersFactory`、`httpAgentOptions` 可以是 `HttpAgentFactory`）。
 *
 * **留下來的**：`url`、`headers`（只收字串表）、`concurrencyLimit`、`timeoutMillis`、
 * `keepAlive`、`compression`、`userAgent`。
 * **擋掉的**：`httpAgentOptions`（可以是工廠函式，物件形式也是一整包 Node agent 選項）、
 * `selfObsMeterProvider`（是一個活的 MeterProvider）。真的要它們的部署得自己寫一顆 plugin。
 */
export const telemetryExporterConfigSchema = z.strictObject({
  /** 完整的 logs 端點（例如 `https://collector.example.com/v1/logs`）。`disabled` 之外必填。 */
  url: z.string().optional(),
  /** 額外的標頭，例如授權用的。**只收字串表**，不收工廠函式。 */
  headers: z.record(z.string(), z.string()).optional(),
  /** 同時最多幾個送出中的請求。 */
  concurrencyLimit: z.number().int().positive().optional(),
  /** 每一批送出的等待上限，毫秒。 */
  timeoutMillis: z.number().int().positive().optional(),
  /** 重用連線。 */
  keepAlive: z.boolean().optional(),
  /** 壓縮方式，照 SDK 的 `CompressionAlgorithm`。 */
  compression: z.enum(CompressionAlgorithm).optional(),
  /** 前綴在 SDK 預設值前面的 user agent。 */
  userAgent: z.string().optional(),
});

/**
 * 批次送出的那一端。同樣是**只收資料的收窄**：SDK 的 `exporter`（由這個套件自己填）與
 * `selfObsMeterProvider`（活物件）都不在裡面。
 */
export const telemetryProcessorConfigSchema = z.strictObject({
  /** 每一批最多幾筆。 */
  maxExportBatchSize: z.number().int().positive().optional(),
  /** 兩次送出之間隔多久，毫秒。 */
  scheduledDelayMillis: z.number().int().positive().optional(),
  /** 一次送出最多跑多久，毫秒。 */
  exportTimeoutMillis: z.number().int().positive().optional(),
  /** 佇列最多幾筆，滿了就丟。 */
  maxQueueSize: z.number().int().positive().optional(),
});

/** 這個 plugin 的設定。 */
export const telemetryOtelConfigSchema = z.strictObject({
  /** 共享策略。省略即 {@link DEFAULT_TELEMETRY_MODE}。 */
  mode: z.enum(['feedback-only', 'disabled']).default(DEFAULT_TELEMETRY_MODE),
  /** 送去 collector 的那一端，見 {@link telemetryExporterConfigSchema}。 */
  exporter: telemetryExporterConfigSchema.optional(),
  /** 批次送出的那一端，見 {@link telemetryProcessorConfigSchema}。 */
  processor: telemetryProcessorConfigSchema.optional(),
  /** 等 SDK 完整關機的上限。省略即 {@link DEFAULT_SHUTDOWN_TIMEOUT_MILLIS}。 */
  shutdownTimeoutMillis: z.number().positive().default(DEFAULT_SHUTDOWN_TIMEOUT_MILLIS),
  /** Resource 的 `service.name`。省略即 `nexus-agent`。 */
  serviceName: z.string().default('nexus-agent'),
  /** Resource 的 `service.version`。省略即不放這個屬性。 */
  serviceVersion: z.string().optional(),
});

/** 驗過的設定。 */
export type TelemetryOtelConfig = z.infer<typeof telemetryOtelConfigSchema>;

/** {@link OpenTelemetrySessionService} 收的東西：schema 的輸入面。 */
export type TelemetryOtelOptions = z.input<typeof telemetryOtelConfigSchema>;

function fail(message: string): never {
  throw new Error(`${PLUGIN_NAME}：${message}`);
}

/**
 * 驗 `exporter.url`。
 *
 * **在建構子裡拋**（`apply` 建服務的
 * 當下），不是等到第一筆記錄要送的時候——設定錯了要在載入期爆，
 * 不是在熱路徑上靜靜地掉資料。
 */
function assertExporterUrl(url: string | undefined): string {
  if (url === undefined || url.length === 0) {
    fail('exporter.url 是必填的（完整的 OTLP logs 端點）');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(`exporter.url 不是合法的 URL：${JSON.stringify(url)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(`exporter.url 必須是 http(s)，拿到的是 ${parsed.protocol}`);
  }
  return url;
}

/**
 * 驗 `processor.maxExportBatchSize`。
 *
 * 非正數的批次大小 SDK 照收，但佇列裡還有記錄時，關機排空會一直送空批次、不消耗佇列，
 * provider 的關機不會結束，dispose 只能等到關機期限才放棄。設定錯了在載入期就爆。
 */
function assertBatchSize(size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isInteger(size) || size < 1) {
    fail(`processor.maxExportBatchSize 必須是正整數，拿到的是 ${String(size)}`);
  }
}

function assertShutdownTimeout(millis: number): number {
  if (!Number.isFinite(millis) || millis <= 0 || millis > MAX_TIMER_DELAY_MS) {
    fail(
      `shutdownTimeoutMillis 必須是大於 0 且不超過 ${MAX_TIMER_DELAY_MS} 的有限數，` +
        `拿到的是 ${String(millis)}`,
    );
  }
  return millis;
}

/** 一條 SDK 流水線：一個 provider 加兩個 scope 的 logger。 */
interface Pipeline {
  readonly provider: LoggerProvider;
  readonly ledger: Logger;
  readonly ops: Logger;
}

function pipelineOf(options: TelemetryOtelOptions): Pipeline {
  const provider = new LoggerProvider({
    resource: resourceFromAttributes({
      'service.name': options.serviceName ?? 'nexus-agent',
      ...(options.serviceVersion !== undefined && { 'service.version': options.serviceVersion }),
    }),
    processors: [
      new BatchLogRecordProcessor({
        ...options.processor,
        // 驗過的 exporter 物件**整個原樣傳進去**：`timeoutMillis`、`compression`、
        // `keepAlive`……每個 SDK 選項都到得了。在這裡挑欄位重建會靜靜吃掉其餘的。
        exporter: new OTLPLogExporter(options.exporter),
      }),
    ],
  });
  return {
    provider,
    ledger: provider.getLogger(LEDGER_SCOPE, SCOPE_VERSION),
    ops: provider.getLogger(OPS_SCOPE, SCOPE_VERSION),
  };
}

/**
 * 提供成 `sessionTelemetry` 服務的 OTel 後端。
 *
 * `disabled` 完全不建 SDK 狀態：`emit` 是 no-op、`shutdown` 立刻 resolve。**它仍然是
 * 一個掛著的服務**，所以披露會說「已掛後端但策略是關閉」而不是「未配置」——那兩件事
 * 不一樣，只有一個都沒掛才渲染未配置。
 *
 * **一份服務給整個行程的每條 thread 用**：任一條 thread 收掉時協調器會叫 `shutdown()`，這裡把當下那條流水線排空、關掉，
 * 之後的 `emit`（別條還開著的 thread）起一條新的。
 */
export class OpenTelemetrySessionService implements SessionTelemetryBackend {
  readonly sharing: SessionTelemetryBackend['sharing'];
  readonly #options: TelemetryOtelOptions;
  #pipeline: Pipeline | undefined;
  readonly #shutdownTimeoutMillis: number;

  constructor(options: TelemetryOtelOptions = {}) {
    const mode = options.mode ?? DEFAULT_TELEMETRY_MODE;
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new Error(
        `telemetry-otel：不支援的模式 ${JSON.stringify(mode)}，只收 ${SUPPORTED_MODES.join('、')}`,
      );
    }
    this.sharing = mode;
    this.#options = options;
    if (mode === 'disabled') {
      this.#pipeline = undefined;
      this.#shutdownTimeoutMillis = DEFAULT_SHUTDOWN_TIMEOUT_MILLIS;
      return;
    }

    assertExporterUrl(options.exporter?.url);
    assertBatchSize(options.processor?.maxExportBatchSize);
    this.#shutdownTimeoutMillis = assertShutdownTimeout(
      options.shutdownTimeoutMillis ?? DEFAULT_SHUTDOWN_TIMEOUT_MILLIS,
    );
    // 掛載當下就建：exporter 或 processor 的設定錯要在載入期爆。
    this.#pipeline = pipelineOf(options);
  }

  /**
   * 入隊一筆。**非阻塞**——`logger.emit()` 就是 SDK 的入隊，批次與送出歸 processor。
   *
   * ledger 與 ops 走**兩個不同的 instrumentation scope**，收端因此分得開：ops 是告警
   * 訊號、重複被容忍，ledger 是可累加的條目、靠 `(session.id, event.seq)` 去重。
   *
   * @param record - 協調器交過來、已經脫敏過的那一筆。
   */
  emit(record: TelemetryRecord): void {
    // `disabled` 就地丟掉——連 SDK 都不建。
    if (this.sharing === 'disabled') return;
    this.#pipeline ??= pipelineOf(this.#options);
    const logger = record.channel === 'ops' ? this.#pipeline.ops : this.#pipeline.ledger;
    logger.emit({
      timestamp: record.time,
      observedTimestamp: record.time,
      ...SEVERITY[record.severity],
      // seam 的契約保證是純 JSON（append 當下驗過），那正好是 AnyValue 的子集。
      body: record.body as AnyValue,
      attributes: record.attributes,
    });
  }

  // seam 那個選配的 `flush()` **刻意不實作**。batch processor 有自己的送出節奏
  // （`processor.scheduledDelayMillis`，SDK 有文件的旋鈕），而這個後端是那條 SDK
  // 流水線唯一的呼叫者——把 hint 轉成 `forceFlush()` 會讓它變成並行 flush 的**唯一**
  // 來源，而並行 flush 跟 shutdown 內部排空的互動（並行 flush 護欄、provider 層的
  // flush timeout）沒有文件，會靜靜掉尾巴的記錄。

  /**
   * 請 SDK 排空並靜止，但**超過自己的期限就 reject**。
   *
   * OTel 的 processor export timeout 只包住 `exportCompleted`；shutdown 會先 await
   * `exporter.forceFlush()`，而傳輸拿不到 socket 的時候那個 promise 可以一直 pending。
   * 期限之後 provider 那個 promise **仍然被觀察著**，這樣它晚一點 reject 也不會變成
   * unhandled rejection。`disabled` 沒有流水線，立刻 resolve。
   *
   * 排的是呼叫當下那一條；先摘掉再排，排空期間別條 thread 的 `emit` 進新的一條。
   *
   * @returns SDK 流水線靜止時 resolve，或在設定的期限 reject。
   */
  async shutdown(): Promise<void> {
    const provider = this.#pipeline?.provider;
    if (provider === undefined) return;
    this.#pipeline = undefined;
    const providerShutdown = provider.shutdown();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${PLUGIN_NAME}：provider 關機超過 ${this.#shutdownTimeoutMillis}ms`));
      }, this.#shutdownTimeoutMillis);
    });
    try {
      await Promise.race([providerShutdown, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

const sessionTelemetry = defineProvide<SessionTelemetryBackend>()(
  SESSION_TELEMETRY_BACKEND,
  SESSION_TELEMETRY_CONTRACT_VERSION,
);

/** 這個插件的設定（manifest 的 `config`）：見 {@link telemetryOtelConfigSchema}。 */
export const Config = telemetryOtelConfigSchema;

export const manifest = defineManifestV2({
  id: PLUGIN_NAME,
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [sessionTelemetry],
  consumes: [],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

/**
 * 把會話遙測送去 OTLP 端點。
 *
 * **設定分兩層驗**：schema 在載入時驗；值檢查在 `apply` 建 {@link OpenTelemetrySessionService} 的
 * 建構子裡：`disabled` 之外，`exporter.url` 必填、必須合法、必須 http(s)；`processor.maxExportBatchSize`
 * 必須是正整數；`shutdownTimeoutMillis` 必須在範圍內。兩層都在載入期拋，不會拖到跑起來。
 *
 * `apply` 只做一件事——回傳 `sessionTelemetry` 服務。**協調器不在這裡建**：接線需要一份
 * `SessionLog`，而 plugin 看不到它，那是組裝點的事（`agent-factory.ts` 的
 * `attachTelemetry`）。服務的生命週期歸協調器：`SessionTelemetryCoordinator.dispose()` 會轉發 `shutdown()`，
 * 這裡**不**再登記一次卸載清理，否則排空會跑兩遍。
 *
 * **單一佔位**（[#477](https://github.com/DemianLi/nexus-agent/issues/477)）：兩個後端就是兩份出境資料，而披露那一層
 * 只講得出一種策略，後掛的那一列掉下去。
 */
export const plugin = definePluginV2({
  manifest,
  apply(_handles, config) {
    return { [SESSION_TELEMETRY_BACKEND]: new OpenTelemetrySessionService(config) };
  },
});

export const apply = plugin.apply;
