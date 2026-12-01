/**
 * serve 的伺服器日誌出口（[#1534](https://github.com/DemianLi/nexus-agent/issues/1534)）。
 *
 * 1. **輸出口可注入**：寫到 `write`，serve 交進來的是 `options.log ?? console.log`，所以既有測試抓得到、systemd 底下進 stdout。
 * 2. **`format: 'json'`**：一行一個 JSON 物件（`ts`、`level`、`logger`、`msg`、可選 `thread_id`），訊息裡的換行留在 `msg` 字串裡。偏離登記見 `settings/logger-console.ts` 偏離二。
 *
 * @module
 */

import { inspect } from 'node:util';

import { DEFAULT_SHOW_TIME, loggerConsoleConfigSchema } from './settings/logger-console.js';
import type { LogLevelName, LoggerConsoleConfig } from './settings/logger-console.js';
import type { TurnFailedFields } from './turn-failed-log.js';

export const LOG_LEVEL_NUMBERS: Readonly<Record<LogLevelName, number>> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

/** serve 自己的行用的 logger 名。 */
export const SERVE_LOGGER_NAME = 'serve';

const DEFAULT_THRESHOLD = LOG_LEVEL_NUMBERS.info;

const BUFFER_SIZE = 1000;

/** 一行輸出。 */
export type LogWrite = (line: string) => void;

export type LogType = LogLevelName;

export interface LogMessage {
  ts: number;
  name: string;
  type: LogType;
  level: number;
  args: unknown[];
  thread_id?: unknown;
  run_id?: unknown;
  session_id?: unknown;
  seq?: unknown;
  code?: unknown;
  status?: unknown;
  provider_request_id?: unknown;
}

export interface ServerLogger {
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

/** 把設定裡的等級名稱換成數字。 */
export function resolveLevelNumbers(
  levels: Readonly<Record<string, LogLevelName>>,
): Record<string, number> {
  const resolved: Record<string, number> = {};
  for (const [name, level] of Object.entries(levels)) resolved[name] = LOG_LEVEL_NUMBERS[level];
  return resolved;
}

/** 掛 exporter 時用的出廠設定：設定列壞了、起不來時也用它把緩衝裡的話印出來。 */
export function defaultLoggerConsoleConfig(): LoggerConsoleConfig {
  return loggerConsoleConfigSchema.parse({});
}

/** JSON 行上除了固定欄位之外、從 `meta` 帶出來的鍵，及它們要的型別。 */
const JSON_META_FIELDS = [
  ['thread_id', 'string'],
  ['run_id', 'string'],
  ['session_id', 'string'],
  ['seq', 'number'],
  ['code', 'string'],
  ['status', 'number'],
  ['provider_request_id', 'string'],
] as const;

type ColorLevel = false | 0 | 1 | 2 | 3;

const C16 = [6, 2, 3, 4, 5, 1];
const C256 = [
  20, 21, 26, 27, 32, 33, 38, 39, 40, 41, 42, 43, 44, 45, 56, 57, 62, 63, 68, 69, 74, 75, 76, 77,
  78, 79, 80, 81, 92, 93, 98, 99, 112, 113, 129, 134, 135, 148, 149, 160, 161, 162, 163, 164, 165,
  166, 167, 168, 169, 170, 171, 172, 173, 178, 179, 184, 185, 196, 197, 198, 199, 200, 201, 202,
  203, 204, 205, 206, 207, 208, 209, 214, 215, 220, 221,
];

function colorize(colors: ColorLevel, code: number, value: unknown, decoration = ''): string {
  if (!colors) return `${String(value)}`;
  return `\u001b[3${code < 8 ? code : `8;5;${code}`}${colors >= 2 ? decoration : ''}m${String(value)}\u001b[0m`;
}

function colorCode(name: string, colors: ColorLevel): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash << 3) - hash + name.charCodeAt(i) + 13;
    hash |= 0;
  }
  const palette = !colors ? [] : colors >= 2 ? C256 : C16;
  return palette[Math.abs(hash) % palette.length] as number;
}

function inspectValue(value: unknown, colors: ColorLevel): string {
  return inspect(value, {
    colors: !!colors,
    depth: Infinity,
    compact: true,
    breakLength: Infinity,
  });
}

function formatTime(template: string, time: Date): string {
  const digits = (n: number, length = 2): string => n.toString().padStart(length, '0');
  return template
    .replace('yyyy', time.getFullYear().toString())
    .replace('yy', time.getFullYear().toString().slice(2))
    .replace('MM', digits(time.getMonth() + 1))
    .replace('dd', digits(time.getDate()))
    .replace('hh', digits(time.getHours()))
    .replace('mm', digits(time.getMinutes()))
    .replace('ss', digits(time.getSeconds()))
    .replace('SSS', digits(time.getMilliseconds(), 3));
}

class ServerLogExporter {
  readonly #format: LoggerConsoleConfig['format'];
  readonly #write: LogWrite;
  readonly #colors: ColorLevel;
  readonly #showTime: string;
  readonly #levels: Record<string, number>;
  readonly #maxLength: number;

  constructor(config: LoggerConsoleConfig, write: LogWrite) {
    this.#format = config.format;
    this.#write = write;
    this.#colors = config.format === 'json' ? false : config.colors;
    this.#showTime = config.showTime;
    this.#levels = resolveLevelNumbers(config.levels);
    this.#maxLength = config.maxLength ?? 10240;
  }

  passes(message: LogMessage): boolean {
    const target = this.#levels[message.name] ?? this.#levels['default'] ?? DEFAULT_THRESHOLD;
    return target >= LOG_LEVEL_NUMBERS[message.type];
  }

  export(message: LogMessage): void {
    this.#write(this.#format === 'json' ? this.renderJson(message) : this.render(message));
  }

  formatBody(message: LogMessage): string {
    const args = message.args.slice();
    if (args[0] instanceof Error) {
      args[0] = args[0].stack || args[0].message;
      args.unshift('%s');
    } else if (typeof args[0] !== 'string') {
      args.unshift('%o');
    }

    let format = args.shift() as string;
    format = format.replace(/%([a-zA-Z%])/g, (match, char: string) => {
      if (match === '%%') return '%';
      switch (char) {
        case 's':
          return String(args.shift());
        case 'd':
        case 'i':
          return String(Math.trunc(Number(args.shift())));
        case 'f':
          return String(Number(args.shift()));
        case 'o':
        case 'O':
          return inspectValue(args.shift(), this.#colors);
        case 'c':
          args.shift();
          return '';
        case 'C':
          return colorize(this.#colors, colorCode(message.name, this.#colors), args.shift());
        default:
          return match;
      }
    });

    for (let arg of args) {
      if (typeof arg === 'object' && arg) arg = inspectValue(arg, this.#colors);
      format += ` ${String(arg)}`;
    }

    const maxLength = this.#maxLength;
    return format
      .split(/\r?\n/g)
      .map((line) => line.slice(0, maxLength) + (line.length > maxLength ? '...' : ''))
      .join('\n');
  }

  render(message: LogMessage): string {
    const prefix = `[${message.type[0]!.toUpperCase()}]`;
    let indent = 4;
    let output = '';
    if (this.#showTime) {
      indent += this.#showTime.length;
      output += colorize(this.#colors, 8, formatTime(this.#showTime, new Date(message.ts)));
    }
    const code = colorCode(message.name, this.#colors);
    output += `${prefix} ${colorize(this.#colors, code, message.name, ';1')} `;
    output += this.formatBody(message).replace(/\n/g, `\n${' '.repeat(indent)}`);
    return output;
  }

  /** 一則 → 一行 JSON。`JSON.stringify` 把 `\n` 轉成 `\\n`，所以換行留在 `msg` 裡、不會多出一行。 */
  renderJson(message: LogMessage): string {
    const extra: Record<string, string | number> = {};
    for (const [key, type] of JSON_META_FIELDS) {
      const value = message[key];
      if (typeof value === type) extra[key] = value as string | number;
    }
    return JSON.stringify({
      ts: new Date(message.ts).toISOString(),
      level: message.type,
      logger: message.name,
      msg: this.formatBody(message),
      ...extra,
    });
  }
}

/** serve 在一次執行裡用的伺服器日誌：說話的 logger，與「什麼時候把 exporter 掛上」。 */
export interface ServerLog {
  /** `serve` 這個名字的 logger；serve 自己的行一律從這裡講，等級照 `error`／`warn`／`info`。 */
  readonly serve: ServerLogger;
  /** 別的名字的 logger（例如 `invariant`）：門檻可以在清單的 `levels` 裡以名字單獨設。 */
  logger(name: string): ServerLogger;
  /**
   * `serve` logger，但這一條帶著結構化欄位（#1536）：JSON 模式多出 `thread_id`、`run_id`、`seq`、`code`、`status`、`provider_request_id`
   * 這幾個鍵，文字模式的行不變。**每次回新的 logger**，欄位不會漏到別的行。
   */
  serveWith(fields: TurnFailedFields): ServerLogger;
  /** 別處（樹上的 logger）已經成形的一則話倒進來，走同一組門檻與緩衝。 */
  ingest(message: LogMessage): void;
  /**
   * 用讀完清單的設定掛 exporter 並回放緩衝。**只有第一次有效**：已經掛過（例如更早的失敗路徑用了出廠設定）就不再掛第二顆，
   * 否則同一則話會印兩次。
   */
  mount(config: LoggerConsoleConfig): void;
  /**
   * 清單還沒讀完（或讀不出來）就起不來時，用出廠設定掛上，讓緩衝裡的話與接下來收尾的話印得出來。已經掛過就什麼都不做。
   * **起不來的每一條路在 dispose 根之前都要叫它**：沒掛 exporter 的根，dispose 時 `_unload` 記的錯只進緩衝。
   */
  mountDefault(): void;
}

function isAggregateError(error: unknown): error is Error & { errors: unknown[] } {
  return error instanceof Error && Array.isArray((error as { errors?: unknown }).errors);
}

/**
 * 開一份伺服器日誌，exporter 先不掛。
 */
export function createServerLog(write: LogWrite): ServerLog {
  let exporter: ServerLogExporter | undefined;
  const buffer: LogMessage[] = [];

  const ingest = (message: LogMessage): void => {
    if (exporter === undefined) {
      if (LOG_LEVEL_NUMBERS[message.type] > DEFAULT_THRESHOLD) return;
      buffer.push(message);
      if (buffer.length > BUFFER_SIZE) buffer.splice(0, buffer.length - BUFFER_SIZE);
      return;
    }
    if (exporter.passes(message)) exporter.export(message);
  };

  const mount = (config: LoggerConsoleConfig): void => {
    if (exporter !== undefined) return;
    const mounted = new ServerLogExporter(config, write);
    const replay = buffer.splice(0);
    exporter = mounted;
    for (const message of replay) {
      if (mounted.passes(message)) mounted.export(message);
    }
  };

  const make = (name: string, meta: Partial<LogMessage> = {}): ServerLogger => {
    const emit = (type: LogType, args: unknown[]): void => {
      const first = args[0];
      if (args.length === 1 && first instanceof Error) {
        if (first.cause) {
          emit(type, [first.cause]);
        } else if (isAggregateError(first) && first.errors.length) {
          for (const error of first.errors) emit(type, [error]);
          return;
        }
      }
      ingest({
        ts: Date.now(),
        type,
        level: LOG_LEVEL_NUMBERS[type],
        name,
        ...meta,
        args,
      });
    };
    return {
      error: (...args) => emit('error', args),
      warn: (...args) => emit('warn', args),
      info: (...args) => emit('info', args),
      debug: (...args) => emit('debug', args),
    };
  };

  return {
    serve: make(SERVE_LOGGER_NAME),
    logger: (name) => make(name),
    serveWith: (fields) => {
      const defined = Object.entries(fields).filter(([, value]) => value !== undefined);
      return make(SERVE_LOGGER_NAME, Object.fromEntries(defined) as Partial<LogMessage>);
    },
    ingest,
    mount,
    mountDefault: () => {
      mount(defaultLoggerConsoleConfig());
    },
  };
}

export { DEFAULT_SHOW_TIME };
