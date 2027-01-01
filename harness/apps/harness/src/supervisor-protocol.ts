/**
 * 監督行程控制面的編解碼（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §五）：
 * 監督行程與對話行程（或一對裡的組合行程）、與前台之間的訊息。**純函式、不依賴任何套件**。格式的定義在
 * `harness/native/sandbox-spawner/src/supervisor_protocol.rs` 的檔頭；兩邊對同一份向量檔（`harness/native/sandbox-spawner/supervisor-vectors.json`）測。
 *
 * 框（長度前綴）與 spawner 的控制通道同一個格式，用 {@link frame}、{@link takeFrames}。四個方向各一對編解碼，種類 byte 在四個方向之間不重複：
 * 這兩條通道之間框送錯方向時，解碼器丟「不認得的種類」。跟 spawner 控制通道的種類 byte 有重疊（`R`、`E`），那條通道的框不在保證內。
 * 監督行程與宿主之間：CLI 自己當宿主的監督行程（`cli-composition.ts`），所以這裡只有編 {@link HostCommand}、解 {@link HostReport} 兩個方向；另兩個方向在 Rust 那一側。
 *
 * 每條通道的第一框都是 `hello`，帶 {@link PROTOCOL_VERSION}：監督行程一起起子行程就先送它的（帶這個行程連宿主用的 token），子行程送的第一框
 * 也要是 `hello`。版本要完全相等：兩邊一起出貨，對不上就是裝錯了。
 *
 * 編碼器不夾值：數字欄位超出 0 到 2³²−1 就丟 `RangeError`（小數截掉、`NaN` 寫成 0，照 Node 的 `writeUInt32LE`）；8 位元組的 `seq` 不是 0 以上的安全整數也丟。解碼遇到不是 UTF-8 的字串換成 U+FFFD，不丟錯。
 *
 * @module
 */

/** 框的長度前綴與切框，同 spawner 那一份。`takeFrames` 遇到超過 `MAX_FRAME` 的框丟 `SpawnerProtocolError`；`frame` 不檢查大小。 */
export { MAX_FRAME, frame, takeFrames } from './sandbox-protocol.js';

import { Reader } from './sandbox-protocol.js';

/** 控制面協定的版本，跟 `supervisor_protocol.rs` 的 `PROTOCOL_VERSION` 與向量檔的 `protocolVersion` 相同。 */
export const PROTOCOL_VERSION = 15;

/**
 * 前台在 serve 起好之前就失敗（設定或環境錯）時的結束碼，跟 `supervisor_protocol.rs` 的 `FRONT_EXIT_START` 與向量檔的 `frontExitStart` 相同。
 * 監督行程看它判斷前台起不來：第一個結束的前台就以它結束時整台停機，不一直重起它。
 */
export const FRONT_EXIT_START = 78;

/** 人對一筆結果不明的動作選了什麼，依碼（1 起）的順序：已經完成、再做一次、停在這裡。 */
export const CHOICES = ['done', 'redo', 'stop'] as const;

export type Choice = (typeof CHOICES)[number];

/** 人對一顆中斷的回答。`approval`：一般核准的准。`unknown-outcome`：「結果不明」那一題（`question` 是組合行程發的編號）每一筆的選擇，`log` 加 `seq` 認一筆。 */
export type Answer =
  | { readonly kind: 'approval' }
  | {
      readonly kind: 'unknown-outcome';
      readonly question: string;
      readonly answers: readonly {
        readonly log: string;
        readonly seq: number;
        readonly choice: Choice;
      }[];
    };

/** 一份「結果不明」的回答收得怎樣。`recorded`：第一個到的。`repeated`：跟記下的那份一樣。`answered`：別的答案先到了，`choices` 是記下的選擇，照這次送來的順序。`stale`：沒有這個問題，或清單對不上。 */
export type UnknownOutcomeResult =
  | { readonly type: 'recorded' }
  | { readonly type: 'repeated' }
  | { readonly type: 'answered'; readonly choices: readonly Choice[] }
  | { readonly type: 'stale' };

/** 組合行程回 `approve` 的回條。 */
export type RecorderReceipt =
  | { readonly kind: 'approval' }
  | {
      readonly kind: 'unknown-outcome';
      readonly question: string;
      readonly result: UnknownOutcomeResult;
    };

/** 前台拿到的回條。`none`：沒有可記的組合行程，監督行程直接回。 */
export type Receipt = { readonly kind: 'none' } | RecorderReceipt;

/** 監督行程 → 對話行程（或一對裡的組合行程）。`hello`：第一框，帶這個行程連宿主用的 token（只在這條通道上，不放環境變數與參數），與全機的模型請求並行上限 `modelRequests`（0 是不限；不是 0 時每個模型請求送出之前都要經 `acquire` 取名額）。`bind`：綁定一條 thread，預熱池裡的與一開始就為某條 thread 起的行程都走這一則。`drain`：對話行程確認仍閒置才回 `drained`，否則回 `busy`；收掉是接著關 stdin。`leaf`：只給組合行程，同一對裡葉子現在的 pid，以最後一則為準；對話行程收到不理。`approve`：只給組合行程，前台收到人核准了這顆中斷，或答了它問的「結果不明」；沒開核准帳本的也回 `approved`，對話行程收到不理。`granted`：回 `acquire`，這個 `request` 拿到名額了。`timed-out`：回 `acquire`，排隊超過監督行程的等待上限、已經離開隊伍，請求不送出；`waitedMs` 是它排了多久，`active`、`waiting`、`limit` 是判逾時那一刻全機在跑的名額數、排隊數（含它自己）與上限。 */
export type ConversationCommand =
  | {
      readonly type: 'hello';
      readonly version: number;
      readonly token: string;
      readonly modelRequests: number;
    }
  | { readonly type: 'bind'; readonly threadId: string }
  | { readonly type: 'drain' }
  | { readonly type: 'leaf'; readonly pid: number }
  | {
      readonly type: 'approve';
      readonly request: number;
      readonly interruptId: string;
      readonly answer: Answer;
    }
  | { readonly type: 'granted'; readonly request: number }
  | {
      readonly type: 'timed-out';
      readonly request: number;
      readonly waitedMs: number;
      readonly active: number;
      readonly waiting: number;
      readonly limit: number;
    };

/** 對話行程（或一對裡的組合行程）→ 監督行程。 */
export type ConversationReport =
  /** 第一框。`runsLoop`：agent loop 在這個行程；`turn`、`idle`、`busy` 與 `drain` 的回答只由宣告的行程送。版本不對、第一框不是它，或 `runsLoop` 是 `false`（監督行程還不起一對），監督行程以 `protocol` 收掉這個行程。 */
  | { readonly type: 'hello'; readonly version: number; readonly runsLoop: boolean }
  /** 根建好、插件載完，可以綁 thread。 */
  | { readonly type: 'ready' }
  /** 已綁定，帶回同一個 id。 */
  | { readonly type: 'bound'; readonly threadId: string }
  | { readonly type: 'turn'; readonly phase: 'begin' | 'end' }
  /** 變成閒置時送，帶送出時已經閒置了多久（毫秒，0 到 2³²−1；超過時送端送 2³²−1）。時間只送相對值：監督行程用自己的單調時鐘記收到的時間點。 */
  | { readonly type: 'idle'; readonly idleMs: number }
  /** 不再閒置；也是 `drain` 時仍不閒置的回答。 */
  | { readonly type: 'busy' }
  /** 一輪中定時送，監督行程用它判斷事件迴圈有沒有卡死。 */
  | { readonly type: 'heartbeat' }
  /** 回 `drain`：確認仍閒置、不再接新的請求，可以收了。 */
  | { readonly type: 'drained' }
  /** 回 `approve`，帶回同一個 `request`。 */
  | { readonly type: 'approved'; readonly request: number; readonly receipt: RecorderReceipt }
  /** 要一個模型請求的名額；`request` 是自己編的號（同一個行程裡不重複）。回 `granted` 或 `timed-out`。 */
  | { readonly type: 'acquire'; readonly request: number }
  /** 還拿到的名額。不認得的號監督行程不理。 */
  | { readonly type: 'release'; readonly request: number }
  /** 不排了（等待中被中止）。已經拿到（`granted` 還在路上）的監督行程當成 `release`；不認得的號不理。 */
  | { readonly type: 'cancel'; readonly request: number };

/** `ensure` 這次打開是為了什麼。`read-only`：只讀歷史（設計 §7-3），閒置時間短、名額滿時最先被逐出。 */
export type OpenMode = 'run' | 'read-only';

/** 前台 → 監督行程。`ensure` 的回答是 `up`、`down` 或 `capacity`；`release`：前台用完了這條 thread，只讀開啟的可以先收；已經轉成一般的（`ensure(run)` 或 `turn(begin)` 過）監督行程不理，照 `--idle-ms` 收。 */
export type FrontRequest =
  /** 第一框。版本不對或第一框不是它，監督行程整台停機、結束碼 3。 */
  | { readonly type: 'hello'; readonly version: number }
  | {
      readonly type: 'ensure';
      readonly threadId: string;
      readonly open: OpenMode;
      /** 這條 thread 的可寫根就是 `--workspace`（舊 thread）：行程要多給那一處的寫權；監督行程上得了這份限制時不拿預熱的給它。 */
      readonly sharedRoot: boolean;
    }
  | { readonly type: 'release'; readonly threadId: string }
  /** serve 起好、在聽了；`hello` 在這之前就送。 */
  | { readonly type: 'ready' }
  /** 回 `stop-admission`：不再收新的請求了。 */
  | { readonly type: 'admission-stopped' }
  /** 人核准了這條 thread 的一顆中斷，或答了它問的「結果不明」。回 `approved`：記它的組合行程回了，或沒有組合行程可記（監督行程直接回，回條是 `none`）。 */
  | {
      readonly type: 'approve';
      readonly request: number;
      readonly threadId: string;
      readonly interruptId: string;
      readonly answer: Answer;
    };

/** 對話行程為什麼結束，依碼（1 起）的順序。前七類見設計 §6-2；`protocol`：控制通道的第一框不是版本相同的 `hello`，或 `runsLoop` 是 `false`。 */
export const DEATH_CAUSES = [
  'heap',
  'memory',
  'host-oom',
  'stalled',
  'crash',
  'evicted',
  'shutdown',
  'protocol',
] as const;

export type DeathCause = (typeof DEATH_CAUSES)[number];

/** 監督行程 → 前台。 */
export type FrontEvent =
  /** 第一框，帶前台連宿主用的 token。 */
  | { readonly type: 'hello'; readonly version: number; readonly token: string }
  /** 停機的第一步：停收新的請求、關掉 listener 與下行，收好了回 `admission-stopped`。監督行程等它回答（有上限），之後才收對話行程。 */
  | { readonly type: 'stop-admission' }
  /** 這條 thread 的對話行程在 `socket` 上聽，前台直接連。 */
  | { readonly type: 'up'; readonly threadId: string; readonly socket: string }
  /** 結束了，或沒起成（`crash`）。 */
  | { readonly type: 'down'; readonly threadId: string; readonly cause: DeathCause }
  /** 名額滿、沒有可逐出的，這條沒起：前台回 `thread_at_capacity`。`current` 含預熱池與起動中的行程。 */
  | {
      readonly type: 'capacity';
      readonly threadId: string;
      readonly current: number;
      readonly limit: number;
    }
  /** 給 `/metrics`：活著的對話行程數（含預熱池）、預熱池大小、RSS 合計（KiB）、各類死因的累計。 */
  | {
      readonly type: 'stats';
      readonly live: number;
      readonly warm: number;
      readonly rssKib: number;
      readonly deaths: Readonly<Record<DeathCause, number>>;
    }
  /** 回 `approve`，帶回同一個 `request`。 */
  | { readonly type: 'approved'; readonly request: number; readonly receipt: Receipt };

const CMD_HELLO = 0x77; // w
const CMD_BIND = 0x62; // b
const CMD_DRAIN = 0x64; // d
const CMD_LEAF = 0x6c; // l
const CMD_APPROVE = 0x6e; // n
const CMD_GRANTED = 0x67; // g
const CMD_TIMED_OUT = 0x65; // e
const REP_HELLO = 0x56; // V
const REP_READY = 0x52; // R
const REP_BOUND = 0x42; // B
const REP_TURN = 0x54; // T
const REP_IDLE = 0x49; // I
const REP_BUSY = 0x59; // Y
const REP_HEARTBEAT = 0x48; // H
const REP_DRAINED = 0x44; // D
const REP_APPROVED = 0x57; // W
const REP_ACQUIRE = 0x43; // C
const REP_RELEASE = 0x55; // U
const REP_CANCEL = 0x58; // X
const REQ_HELLO = 0x46; // F
const REQ_ENSURE = 0x45; // E
const REQ_RELEASE = 0x4c; // L
const REQ_ADMISSION_STOPPED = 0x53; // S
const REQ_READY = 0x4f; // O
const REQ_APPROVE = 0x41; // A
const EV_HELLO = 0x66; // f
const EV_STOP_ADMISSION = 0x73; // s
const EV_UP = 0x75; // u
const EV_DOWN = 0x78; // x
const EV_CAPACITY = 0x63; // c
const EV_STATS = 0x6d; // m
const EV_APPROVED = 0x6f; // o

const PHASES = ['begin', 'end'] as const;
const BOOLEANS = [false, true] as const;
const OPEN_MODES: readonly OpenMode[] = ['run', 'read-only'];
const ANSWER_KINDS = ['approval', 'unknown-outcome'] as const;
const RECEIPT_KINDS = ['none', 'approval', 'unknown-outcome'] as const;
const RESULT_TYPES = ['recorded', 'repeated', 'answered', 'stale'] as const;

/** 內容解不開（截斷、框尾多餘、不認得的種類或列舉碼）丟這個；框太大是 `takeFrames` 丟的 `SpawnerProtocolError`，兩個都要接。 */
export class SupervisorProtocolError extends Error {
  override readonly name = 'SupervisorProtocolError';
}

class Writer {
  private readonly parts: Buffer[] = [];

  u8(value: number): this {
    this.parts.push(Buffer.from([value]));
    return this;
  }

  u32(value: number): this {
    const out = Buffer.alloc(4);
    out.writeUInt32LE(value);
    this.parts.push(out);
    return this;
  }

  /** 不是 0 以上的安全整數就丟 `RangeError`。 */
  u64(value: number): this {
    if (!Number.isSafeInteger(value)) throw new RangeError(`不是安全整數：${String(value)}`);
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(BigInt(value));
    return this.raw(out);
  }

  text(value: string): this {
    const raw = Buffer.from(value, 'utf8');
    return this.u32(raw.length).raw(raw);
  }

  private raw(value: Buffer): this {
    this.parts.push(value);
    return this;
  }

  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function writeAnswer(w: Writer, answer: Answer): Writer {
  w.u8(ANSWER_KINDS.indexOf(answer.kind));
  if (answer.kind === 'approval') return w;
  w.text(answer.question).u32(answer.answers.length);
  for (const { log, seq, choice } of answer.answers) {
    w.text(log)
      .u64(seq)
      .u8(CHOICES.indexOf(choice) + 1);
  }
  return w;
}

function readChoice(r: Reader): Choice {
  return r.pick(CHOICES, 1, '選擇');
}

function readList<T>(r: Reader, read: () => T): T[] {
  const out: T[] = [];
  for (let left = r.u32(); left > 0; left--) out.push(read());
  return out;
}

function readAnswer(r: Reader): Answer {
  const kind = r.pick(ANSWER_KINDS, 0, '回答');
  if (kind === 'approval') return { kind };
  return {
    kind,
    question: r.text(),
    answers: readList(r, () => ({ log: r.text(), seq: r.u64(), choice: readChoice(r) })),
  };
}

function writeReceipt(w: Writer, receipt: Receipt): Writer {
  w.u8(RECEIPT_KINDS.indexOf(receipt.kind));
  if (receipt.kind !== 'unknown-outcome') return w;
  const { question, result } = receipt;
  w.text(question).u8(RESULT_TYPES.indexOf(result.type));
  if (result.type !== 'answered') return w;
  w.u32(result.choices.length);
  for (const choice of result.choices) w.u8(CHOICES.indexOf(choice) + 1);
  return w;
}

function readReceipt(r: Reader): Receipt {
  const kind = r.pick(RECEIPT_KINDS, 0, '核准回條');
  if (kind !== 'unknown-outcome') return { kind };
  const question = r.text();
  const type = r.pick(RESULT_TYPES, 0, '回答結果');
  const result =
    type === 'answered' ? { type, choices: readList(r, () => readChoice(r)) } : { type };
  return { kind, question, result };
}

function readRecorderReceipt(r: Reader): RecorderReceipt {
  const receipt = readReceipt(r);
  if (receipt.kind === 'none') throw new SupervisorProtocolError('組合行程的回條不能是 none');
  return receipt;
}

function decoded<T>(payload: Buffer, read: (r: Reader, kind: number) => T | undefined): T {
  const r = new Reader(payload, SupervisorProtocolError);
  const value = read(r, r.u8());
  if (value === undefined) throw new SupervisorProtocolError('不認得的種類');
  r.end();
  return value;
}

/** 編一則給對話行程的命令（不含長度前綴，用 {@link frame} 加）。 */
export function encodeConversationCommand(command: ConversationCommand): Buffer {
  const w = new Writer();
  switch (command.type) {
    case 'hello':
      return w
        .u8(CMD_HELLO)
        .u32(command.version)
        .text(command.token)
        .u32(command.modelRequests)
        .done();
    case 'bind':
      return w.u8(CMD_BIND).text(command.threadId).done();
    case 'drain':
      return w.u8(CMD_DRAIN).done();
    case 'leaf':
      return w.u8(CMD_LEAF).u32(command.pid).done();
    case 'approve':
      w.u8(CMD_APPROVE).u32(command.request).text(command.interruptId);
      return writeAnswer(w, command.answer).done();
    case 'granted':
      return w.u8(CMD_GRANTED).u32(command.request).done();
    case 'timed-out':
      return w
        .u8(CMD_TIMED_OUT)
        .u32(command.request)
        .u32(command.waitedMs)
        .u32(command.active)
        .u32(command.waiting)
        .u32(command.limit)
        .done();
  }
}

/** 解一框給對話行程的命令。截斷、框尾多出來、不認得的種類都丟 {@link SupervisorProtocolError}。 */
export function decodeConversationCommand(payload: Buffer): ConversationCommand {
  return decoded<ConversationCommand>(payload, (r, kind) => {
    if (kind === CMD_HELLO) {
      return { type: 'hello', version: r.u32(), token: r.text(), modelRequests: r.u32() };
    }
    if (kind === CMD_BIND) return { type: 'bind', threadId: r.text() };
    if (kind === CMD_DRAIN) return { type: 'drain' };
    if (kind === CMD_LEAF) return { type: 'leaf', pid: r.u32() };
    if (kind === CMD_APPROVE) {
      return {
        type: 'approve',
        request: r.u32(),
        interruptId: r.text(),
        answer: readAnswer(r),
      };
    }
    if (kind === CMD_GRANTED) return { type: 'granted', request: r.u32() };
    if (kind === CMD_TIMED_OUT) {
      return {
        type: 'timed-out',
        request: r.u32(),
        waitedMs: r.u32(),
        active: r.u32(),
        waiting: r.u32(),
        limit: r.u32(),
      };
    }
    return undefined;
  });
}

/** 編一則對話行程的回報（不含長度前綴）。 */
export function encodeConversationReport(report: ConversationReport): Buffer {
  const w = new Writer();
  switch (report.type) {
    case 'hello':
      return w
        .u8(REP_HELLO)
        .u32(report.version)
        .u8(report.runsLoop ? 1 : 0)
        .done();
    case 'ready':
      return w.u8(REP_READY).done();
    case 'bound':
      return w.u8(REP_BOUND).text(report.threadId).done();
    case 'turn':
      return w.u8(REP_TURN).u8(PHASES.indexOf(report.phase)).done();
    case 'idle':
      return w.u8(REP_IDLE).u32(report.idleMs).done();
    case 'busy':
      return w.u8(REP_BUSY).done();
    case 'heartbeat':
      return w.u8(REP_HEARTBEAT).done();
    case 'drained':
      return w.u8(REP_DRAINED).done();
    case 'approved':
      return writeReceipt(w.u8(REP_APPROVED).u32(report.request), report.receipt).done();
    case 'acquire':
      return w.u8(REP_ACQUIRE).u32(report.request).done();
    case 'release':
      return w.u8(REP_RELEASE).u32(report.request).done();
    case 'cancel':
      return w.u8(REP_CANCEL).u32(report.request).done();
  }
}

/** 解一框對話行程的回報。截斷、框尾多出來、不認得的種類或一輪階段都丟 {@link SupervisorProtocolError}。 */
export function decodeConversationReport(payload: Buffer): ConversationReport {
  return decoded<ConversationReport>(payload, (r, kind) => {
    switch (kind) {
      case REP_HELLO:
        return { type: 'hello', version: r.u32(), runsLoop: r.pick(BOOLEANS, 0, ' loop 宣告') };
      case REP_READY:
        return { type: 'ready' };
      case REP_BOUND:
        return { type: 'bound', threadId: r.text() };
      case REP_TURN:
        return { type: 'turn', phase: r.pick(PHASES, 0, '一輪階段') };
      case REP_IDLE:
        return { type: 'idle', idleMs: r.u32() };
      case REP_BUSY:
        return { type: 'busy' };
      case REP_HEARTBEAT:
        return { type: 'heartbeat' };
      case REP_DRAINED:
        return { type: 'drained' };
      case REP_APPROVED:
        return { type: 'approved', request: r.u32(), receipt: readRecorderReceipt(r) };
      case REP_ACQUIRE:
        return { type: 'acquire', request: r.u32() };
      case REP_RELEASE:
        return { type: 'release', request: r.u32() };
      case REP_CANCEL:
        return { type: 'cancel', request: r.u32() };
      default:
        return undefined;
    }
  });
}

/** 編一則前台的要求（不含長度前綴）。 */
export function encodeFrontRequest(request: FrontRequest): Buffer {
  const w = new Writer();
  switch (request.type) {
    case 'hello':
      return w.u8(REQ_HELLO).u32(request.version).done();
    case 'ensure':
      return w
        .u8(REQ_ENSURE)
        .text(request.threadId)
        .u8(OPEN_MODES.indexOf(request.open))
        .u8(request.sharedRoot ? 1 : 0)
        .done();
    case 'release':
      return w.u8(REQ_RELEASE).text(request.threadId).done();
    case 'ready':
      return w.u8(REQ_READY).done();
    case 'admission-stopped':
      return w.u8(REQ_ADMISSION_STOPPED).done();
    case 'approve':
      w.u8(REQ_APPROVE).u32(request.request).text(request.threadId).text(request.interruptId);
      return writeAnswer(w, request.answer).done();
  }
}

/** 解一框前台的要求。截斷、框尾多出來、不認得的種類或打開方式都丟 {@link SupervisorProtocolError}。 */
export function decodeFrontRequest(payload: Buffer): FrontRequest {
  return decoded<FrontRequest>(payload, (r, kind) => {
    if (kind === REQ_ENSURE) {
      return {
        type: 'ensure',
        threadId: r.text(),
        open: r.pick(OPEN_MODES, 0, '打開方式'),
        sharedRoot: r.pick(BOOLEANS, 0, '可寫根種類'),
      };
    }
    if (kind === REQ_RELEASE) return { type: 'release', threadId: r.text() };
    if (kind === REQ_HELLO) return { type: 'hello', version: r.u32() };
    if (kind === REQ_READY) return { type: 'ready' };
    if (kind === REQ_ADMISSION_STOPPED) return { type: 'admission-stopped' };
    if (kind === REQ_APPROVE) {
      return {
        type: 'approve',
        request: r.u32(),
        threadId: r.text(),
        interruptId: r.text(),
        answer: readAnswer(r),
      };
    }
    return undefined;
  });
}

/** 編一則給前台的事件（不含長度前綴）。 */
export function encodeFrontEvent(event: FrontEvent): Buffer {
  const w = new Writer();
  switch (event.type) {
    case 'hello':
      return w.u8(EV_HELLO).u32(event.version).text(event.token).done();
    case 'stop-admission':
      return w.u8(EV_STOP_ADMISSION).done();
    case 'up':
      return w.u8(EV_UP).text(event.threadId).text(event.socket).done();
    case 'down':
      return w
        .u8(EV_DOWN)
        .text(event.threadId)
        .u8(DEATH_CAUSES.indexOf(event.cause) + 1)
        .done();
    case 'capacity':
      return w.u8(EV_CAPACITY).text(event.threadId).u32(event.current).u32(event.limit).done();
    case 'stats':
      w.u8(EV_STATS).u32(event.live).u32(event.warm).u32(event.rssKib);
      for (const cause of DEATH_CAUSES) w.u32(event.deaths[cause]);
      return w.done();
    case 'approved':
      return writeReceipt(w.u8(EV_APPROVED).u32(event.request), event.receipt).done();
  }
}

/** 解一框給前台的事件。截斷、框尾多出來、不認得的種類或死因都丟 {@link SupervisorProtocolError}。 */
export function decodeFrontEvent(payload: Buffer): FrontEvent {
  return decoded<FrontEvent>(payload, (r, kind) => {
    switch (kind) {
      case EV_HELLO:
        return { type: 'hello', version: r.u32(), token: r.text() };
      case EV_STOP_ADMISSION:
        return { type: 'stop-admission' };
      case EV_UP:
        return { type: 'up', threadId: r.text(), socket: r.text() };
      case EV_DOWN:
        return { type: 'down', threadId: r.text(), cause: r.pick(DEATH_CAUSES, 1, '死因') };
      case EV_CAPACITY:
        return { type: 'capacity', threadId: r.text(), current: r.u32(), limit: r.u32() };
      case EV_STATS: {
        const live = r.u32();
        const warm = r.u32();
        const rssKib = r.u32();
        const deaths = Object.fromEntries(DEATH_CAUSES.map((cause) => [cause, r.u32()])) as Record<
          DeathCause,
          number
        >;
        return { type: 'stats', live, warm, rssKib, deaths };
      }
      case EV_APPROVED:
        return { type: 'approved', request: r.u32(), receipt: readReceipt(r) };
      default:
        return undefined;
    }
  });
}

/** 宿主身分表上的角色，跟 `supervisor_protocol.rs` 的 `Role` 同順序。 */
export type HostRole = 'front' | 'conversation' | 'composition';
const HOST_ROLES: readonly HostRole[] = ['front', 'conversation', 'composition'];

/** 監督行程 → 宿主：第一框 `hello`、身分表（`grant`／`revoke`／`quarantine`）、表送完的 `synced`。格式與語意見 `supervisor_protocol.rs` 的 `HostCommand`。 */
export type HostCommand =
  | { readonly type: 'hello'; readonly version: number }
  | {
      readonly type: 'grant';
      readonly pid: number;
      readonly generation: number;
      readonly token: string;
      readonly role: HostRole;
      readonly thread: string;
    }
  | { readonly type: 'revoke'; readonly pid: number }
  | { readonly type: 'quarantine'; readonly pid: number }
  | { readonly type: 'synced' };

/** 宿主 → 監督行程，格式與語意見 `supervisor_protocol.rs` 的 `HostReport`。 */
export type HostReport =
  | { readonly type: 'hello'; readonly version: number }
  | { readonly type: 'ready' }
  | {
      readonly type: 'violation';
      readonly pid: number;
      readonly generation: number;
      readonly reason: string;
    }
  | {
      readonly type: 'unregistered';
      readonly pid: number;
      readonly conn: number;
      readonly reason: string;
    }
  | { readonly type: 'config-broken'; readonly reason: string }
  | {
      readonly type: 'denied';
      readonly pid: number;
      readonly generation: number;
      readonly service: string;
      readonly method: string;
    };

const HCMD_HELLO = 0x6b; // k
const HCMD_GRANT = 0x61; // a
const HCMD_REVOKE = 0x72; // r
const HCMD_SYNCED = 0x79; // y
const HCMD_QUARANTINE = 0x71; // q
const HREP_HELLO = 0x4b; // K
const HREP_READY = 0x51; // Q
const HREP_VIOLATION = 0x50; // P
const HREP_UNREGISTERED = 0x4e; // N
const HREP_CONFIG_BROKEN = 0x47; // G
const HREP_DENIED = 0x44; // D

/** 編一則給宿主的命令（不含長度前綴，用 {@link frame} 加）。 */
export function encodeHostCommand(command: HostCommand): Buffer {
  const w = new Writer();
  switch (command.type) {
    case 'hello':
      return w.u8(HCMD_HELLO).u32(command.version).done();
    case 'grant':
      return w
        .u8(HCMD_GRANT)
        .u32(command.pid)
        .u32(command.generation)
        .text(command.token)
        .u8(HOST_ROLES.indexOf(command.role))
        .text(command.thread)
        .done();
    case 'revoke':
      return w.u8(HCMD_REVOKE).u32(command.pid).done();
    case 'quarantine':
      return w.u8(HCMD_QUARANTINE).u32(command.pid).done();
    case 'synced':
      return w.u8(HCMD_SYNCED).done();
  }
}

/** 解一框宿主的回報。截斷、框尾多出來、不認得的種類都丟 {@link SupervisorProtocolError}。 */
export function decodeHostReport(payload: Buffer): HostReport {
  return decoded<HostReport>(payload, (r, kind) => {
    if (kind === HREP_HELLO) return { type: 'hello', version: r.u32() };
    if (kind === HREP_READY) return { type: 'ready' };
    if (kind === HREP_VIOLATION) {
      return { type: 'violation', pid: r.u32(), generation: r.u32(), reason: r.text() };
    }
    if (kind === HREP_UNREGISTERED) {
      return { type: 'unregistered', pid: r.u32(), conn: r.u32(), reason: r.text() };
    }
    if (kind === HREP_CONFIG_BROKEN) return { type: 'config-broken', reason: r.text() };
    if (kind === HREP_DENIED) {
      return {
        type: 'denied',
        pid: r.u32(),
        generation: r.u32(),
        service: r.text(),
        method: r.text(),
      };
    }
    return undefined;
  });
}
