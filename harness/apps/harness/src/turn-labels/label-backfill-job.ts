/**
 * 補貼標籤的**那一份工作**（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）：整台同時只有一份，管理網頁與命令列開的都是它。
 *
 * ## 按下去就定了
 *
 * 要做哪幾題在開始的那一刻從統計表算出來（`TurnStats.backlog`，預覽也是同一支），連同當時清單的 `addedVersion` 寫進檔案。
 * 之後只會變少：輪到時已經有標籤、有人更正、對話被刪除的跳過。之後才問的、之後清單再多出來的主題都不算進來。
 *
 * ## 檔案（home 底下的 {@link LABEL_BACKFILL_DIR}）
 *
 * - `job.json`：在做的，或最後做的那一份：{@link JobFile}。整份原子取代。
 * - `<id>.done.jsonl`：做完一題加一行 `[threadId, turnSeq, outcome]`。最後一行可能只寫了一半，那一題重做；已經貼上的不會再送。
 *
 * serve 重啟接著做 `state` 是 `running` 的那一份。按停止先把 `stopped` 寫進檔再中止，跟收尾的中止是兩回事，所以停了的不會自己復活。
 * 標籤功能關著時照樣讀得到狀態、停得掉，只是不前進。
 *
 * ## 暫時做不了的
 *
 * 對話行程名額滿、連不上：過一會再試，先做別條，一條連續 `giveUpMs`（{@link BACKFILL_TIMING}） 都沒有進展才把剩下的記成失敗。
 * 寫者說再試也打不開的（工作區搬過、日誌壞了）當場記成失敗，不佔著這一份。
 * 對話真的不在了才記成已刪除，由前台自己查，不靠寫者回的錯。
 *
 * ## 稽核
 *
 * 開始先記，記不進去就不開始。停止與結束記不進去照樣停、照樣結束，留在 `job.json` 之後補記。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { LABEL_BACKFILL_OUTCOMES } from '@nexus/wire';
import type {
  LabelBackfillJob,
  LabelBackfillOutcome,
  LabelBackfillState,
  LabelBackfillStatus,
} from '@nexus/wire';

import type { AccountAudit, LabelBackfillRecord } from '../accounts/account-audit.js';
import { isMissing, orIfAbsent, writeAtomic } from '../atomic-file.js';
import type { TurnBacklogReady, TurnStats } from '../turn-stats/turn-stats-query.js';
import { readTurnTopics } from './topic-list.js';
import type { TurnLabelWriter } from './turn-label-writer.js';

/** home 底下放補貼的地方，命令列的交件匣也在裡面（`label-backfill-spool.ts`）。 */
export const LABEL_BACKFILL_DIR = 'label-backfill';
export const JOB_FILE = 'job.json';

/** 等多久再試。 */
export interface BackfillTiming {
  /** 一條對話暫時做不了時，第一次隔多久再試；每次加倍，到 `retryMaxMs` 為止。 */
  readonly retryMinMs: number;
  readonly retryMaxMs: number;
  /** 一條對話連續多久沒有進展就放棄。 */
  readonly giveUpMs: number;
  /** 沒寫進去的檔與稽核隔多久再補。 */
  readonly settleMs: number;
}

export const BACKFILL_TIMING: BackfillTiming = {
  retryMinMs: 1_000,
  retryMaxMs: 60_000,
  // 短於命令列預設等的一小時，它才看得到放棄之後的結果。
  giveUpMs: 1_800_000,
  settleMs: 5_000,
};

/** 誰開始、誰停的。`host` 是在主機上用命令列。 */
export type BackfillActor = 'host' | { readonly accountId: string; readonly loginId: string };

/** `[from, to)`，epoch 毫秒；省略就不限。 */
export interface BackfillRange {
  readonly from?: number;
  readonly to?: number;
}

/** 做完或停下時的數字，命令列印的也是它。 */
export interface BackfillReport {
  /** 要做的題目分在幾條對話裡。 */
  readonly threads: number;
  /** 開始時定下的題數。 */
  readonly requests: number;
  readonly labeled: number;
  readonly skipped: number;
  readonly failed: number;
  readonly deleted: number;
  /** 被停止的，數字只到停的那一刻。 */
  readonly stopped: boolean;
  /** 打不開而放棄的對話。 */
  readonly errors: readonly string[];
}

/** {@link JOB_FILE} 的內容。 */
interface JobFile {
  readonly v: 1;
  readonly id: string;
  readonly by: string | null;
  readonly from: number | null;
  readonly to: number | null;
  readonly startedAt: number;
  readonly addedVersion?: number;
  readonly turns: readonly (readonly [threadId: string, turnSeqs: readonly number[]])[];
  readonly state: LabelBackfillState;
  /** 結束記過了、結果交出去了。停止寫進檔之後死掉的，重啟補做這一步。 */
  readonly ended: boolean;
  /** 還沒寫進稽核檔的。 */
  readonly unaudited: readonly LabelBackfillRecord[];
}

export type StartResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: 'disabled' | 'busy' | 'changed' | 'nothing' | 'not_ready' | 'unavailable';
    };

export interface LabelBackfillOptions {
  readonly home: string;
  /** 這台會貼標籤：關著時不開始、不接著做。 */
  readonly enabled: boolean;
  readonly stats: Pick<TurnStats, 'backlog'>;
  readonly writer: Pick<TurnLabelWriter, 'backfill'>;
  /** 這條對話現在：在、正在刪（會刪成也可能退回來）、不在了。 */
  readonly fate: (threadId: string) => Promise<'live' | 'deleting' | 'gone'>;
  readonly audit: AccountAudit;
  readonly warn: (line: string) => void;
  /** 省略是 {@link BACKFILL_TIMING}。 */
  readonly timing?: BackfillTiming;
}

/**
 * 一條對話現在在不在。正在刪的跟不在了要分開：刪除可能退回來，那時還要接著補。
 *
 * @param access - 讀它的設定檔與擁有者；已刪除、不存在都是 `undefined`。
 */
export async function threadFate(
  threadId: string,
  hiddenReason: (threadId: string) => Promise<'deleting' | 'deleted' | undefined>,
  access: (threadId: string) => Promise<unknown>,
): Promise<'live' | 'deleting' | 'gone'> {
  if ((await hiddenReason(threadId)) === 'deleting') return 'deleting';
  return (await access(threadId)) === undefined ? 'gone' : 'live';
}

/** 還沒做完的一條對話。 */
interface Pending {
  readonly threadId: string;
  readonly turnSeqs: Set<number>;
  notBefore: number;
  /** 連著幾次沒有進展。 */
  misses: number;
  /** 從什麼時候起一直沒有進展。 */
  stuckSince: number | undefined;
}

type Counts = Record<LabelBackfillOutcome, number>;

/** 一份工作與它在記憶體裡的進度。 */
interface Job {
  file: JobFile;
  readonly counts: Counts;
  readonly pending: Pending[];
  readonly errors: string[];
  waiting: boolean;
  /** 檔案跟不上記憶體：上一次沒寫進去。 */
  unsaved: boolean;
}

const zero = (): Counts => ({ labeled: 0, skipped: 0, failed: 0, deleted: 0 });

const totalOf = (file: JobFile): number =>
  file.turns.reduce((total, [, turnSeqs]) => total + turnSeqs.length, 0);

const actorFields = (actor: BackfillActor) =>
  actor === 'host'
    ? { byHostOwner: true as const }
    : { by: actor.accountId, byLoginId: actor.loginId };

/** 一台 serve 的前台一個。用 {@link openLabelBackfill} 開。 */
export class LabelBackfill {
  readonly #options: LabelBackfillOptions;
  readonly #dir: string;
  readonly #timing: BackfillTiming;
  readonly #closing = new AbortController();
  #job: Job | undefined;
  /** 停止現在這一份；跟 {@link close} 的中止分開。 */
  #stopping = new AbortController();
  #running: Promise<void> = Promise.resolve();
  #current:
    { readonly threadId: string; readonly abort: () => void; settled: Promise<void> } | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #settling: Promise<void> | undefined;

  constructor(options: LabelBackfillOptions, job: Job | undefined) {
    this.#options = options;
    this.#dir = join(options.home, LABEL_BACKFILL_DIR);
    this.#timing = options.timing ?? BACKFILL_TIMING;
    this.#job = job;
    if (job === undefined) return;
    this.#settleLater();
    if (job.file.state === 'running' && options.enabled) this.#launch(job);
    if (job.file.state !== 'running' && !job.file.ended) {
      void this.#inTurn(() => this.#finish(job));
    }
  }

  get enabled(): boolean {
    return this.#options.enabled;
  }

  status(): LabelBackfillStatus {
    const job = this.#job;
    return { enabled: this.enabled, job: job === undefined ? null : viewOf(job) };
  }

  /** 現在按下去會送哪幾題。 */
  async plan(
    range: BackfillRange,
    askedBefore: number,
  ): Promise<
    | (TurnBacklogReady & { readonly addedVersion: number | undefined })
    | Exclude<Awaited<ReturnType<TurnStats['backlog']>>, TurnBacklogReady>
  > {
    const { addedVersion } = await readTurnTopics(this.#options.home);
    const answer = await this.#options.stats.backlog({
      ...(range.from !== undefined && { from: range.from }),
      to: Math.min(range.to ?? askedBefore, askedBefore),
      ...(addedVersion !== undefined && { addedVersion }),
    });
    return answer.state === 'ready' ? { ...answer, addedVersion } : answer;
  }

  /**
   * 定下名單、記稽核、開始做。回來時已經寫進檔案，serve 這時死掉也會接著做。
   *
   * @param expected - 按的人看到的題數；重算出來更多就不開始。省略不比。
   * @param id - 省略就產生一個。
   */
  start(request: {
    readonly range: BackfillRange;
    readonly askedBefore: number;
    readonly actor: BackfillActor;
    readonly expected?: number;
    readonly id?: string;
  }): Promise<StartResult> {
    const refused = (error: Extract<StartResult, { ok: false }>['error']): StartResult => ({
      ok: false,
      error,
    });
    return this.#inTurn(async () => {
      if (!this.enabled) return refused('disabled');
      if (this.#job?.file.state === 'running') return refused('busy');
      const { range, askedBefore, actor, expected, id = randomUUID() } = request;
      const plan = await this.plan(range, askedBefore);
      if (plan.state !== 'ready') return refused('not_ready');
      const total = plan.unlabeled + plan.relabel;
      if (total === 0) return refused('nothing');
      if (expected !== undefined && total > expected) return refused('changed');
      const { audit, warn } = this.#options;
      const span = { from: range.from ?? null, to: range.to ?? null };
      const file: JobFile = {
        v: 1,
        id,
        by: actor === 'host' ? null : actor.accountId,
        ...span,
        startedAt: Date.now(),
        ...(plan.addedVersion !== undefined && { addedVersion: plan.addedVersion }),
        turns: plan.conversations.map(({ threadId, turnSeqs }) => [threadId, turnSeqs] as const),
        state: 'running',
        ended: false,
        unaudited: [],
      };
      const previous = this.#job;
      try {
        await audit.record({
          event: 'turn_label_backfill',
          action: 'start',
          jobId: id,
          ...span,
          threads: file.turns.length,
          requests: total,
          ...actorFields(actor),
        });
        await mkdir(this.#dir, { recursive: true, mode: 0o700 });
        // 上一份還沒補記的稽核跟著這一份走，不然檔一換就沒了。
        const unaudited = previous?.file.unaudited ?? [];
        await writeAtomic(join(this.#dir, JOB_FILE), JSON.stringify({ ...file, unaudited }));
        this.#job = jobOf({ ...file, unaudited }, []);
      } catch (error) {
        warn(`[補標] 稽核紀錄或工作檔寫不進去，沒有開始：${String(error)}`);
        return refused('unavailable');
      }
      if (previous !== undefined) await rm(this.#doneFile(previous.file.id), { force: true });
      this.#stopping = new AbortController();
      this.#launch(this.#job);
      return { ok: true };
    });
  }

  /**
   * 停下，不再做；回來時手上那一題也停了。
   *
   * @returns `false`：那一份已經不在做了。
   */
  stop(id: string, actor: BackfillActor): Promise<boolean> {
    return this.#inTurn(async () => {
      const job = this.#job;
      if (job === undefined || job.file.id !== id || job.file.state !== 'running') return false;
      await this.#record(job, {
        event: 'turn_label_backfill',
        action: 'stop',
        jobId: id,
        ...actorFields(actor),
      });
      job.file = { ...job.file, state: 'stopped' };
      await this.#save(job);
      this.#stopping.abort();
      await this.#running;
      await this.#finish(job);
      return true;
    });
  }

  /** 要刪這條對話：手上正在做它就中止，回來時寫入方已經放手；之後由 `fate` 決定還做不做。 */
  async yieldThread(threadId: string): Promise<void> {
    const current = this.#current;
    if (current?.threadId !== threadId) return;
    current.abort();
    await current.settled;
  }

  /** 收尾：同步中止手上那一題。沒做完的留在檔案裡，下一次起來接著做。 */
  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.all([this.#running, this.#tail, this.#settling]);
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(work);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  #doneFile(id: string): string {
    return doneFileOf(this.#dir, id);
  }

  #launch(job: Job): void {
    const signal = AbortSignal.any([this.#closing.signal, this.#stopping.signal]);
    this.#running = this.#run(job, signal).then(
      () => {
        if (signal.aborted) return;
        // 排在後面做：按停止的人可能正等著這一份跑完。
        void this.#inTurn(async () => {
          if (job.file.state !== 'running') return;
          job.file = { ...job.file, state: 'done' };
          await this.#finish(job);
        });
      },
      (error: unknown) => this.#options.warn(`[補標] 做不下去：${String(error)}`),
    );
  }

  async #run(job: Job, signal: AbortSignal): Promise<void> {
    let done: FileHandle | undefined;
    try {
      done = await open(this.#doneFile(job.file.id), 'a', 0o600);
      // 上一次可能死在寫到一半：先換行，接著寫的才不會黏在那半行後面。
      await done.write('\n');
    } catch (error) {
      this.#options.warn(`[補標] 進度檔打不開，重啟後會從頭檢查：${String(error)}`);
    }
    let writes: Promise<unknown> = Promise.resolve();
    const settle = (thread: Pending, turnSeq: number, outcome: LabelBackfillOutcome): void => {
      if (!thread.turnSeqs.delete(turnSeq)) return;
      job.counts[outcome] += 1;
      const line = `${JSON.stringify([thread.threadId, turnSeq, outcome])}\n`;
      writes = writes
        .then(() => done?.write(line))
        .catch((error: unknown) =>
          this.#options.warn(`[補標] 進度寫不進去，重啟後那一題會再檢查一次：${String(error)}`),
        );
    };
    try {
      while (!signal.aborted && job.pending.length > 0) {
        const thread = job.pending.find((each) => each.notBefore <= Date.now());
        job.waiting = thread === undefined;
        if (thread === undefined) {
          const next = Math.min(...job.pending.map((each) => each.notBefore));
          await sleep(Math.max(0, next - Date.now()), undefined, { signal, ref: false }).catch(
            () => undefined,
          );
          continue;
        }
        await this.#runThread(job, thread, signal, settle);
        if (thread.turnSeqs.size === 0) job.pending.splice(job.pending.indexOf(thread), 1);
      }
    } finally {
      job.waiting = false;
      await writes;
      await done?.close();
    }
  }

  /** 做一條對話，到做完、做不下去或中止為止。 */
  async #runThread(
    job: Job,
    thread: Pending,
    signal: AbortSignal,
    settle: (thread: Pending, turnSeq: number, outcome: LabelBackfillOutcome) => void,
  ): Promise<void> {
    const { fate, writer, warn } = this.#options;
    const { threadId } = thread;
    const now = await fate(threadId).catch(() => 'live' as const);
    if (signal.aborted) return;
    if (now === 'gone') {
      for (const turnSeq of [...thread.turnSeqs]) settle(thread, turnSeq, 'deleted');
      return;
    }
    if (now === 'deleting') {
      thread.notBefore = Date.now() + this.#timing.retryMinMs;
      return;
    }
    const yielding = new AbortController();
    const left = thread.turnSeqs.size;
    const work = writer
      .backfill(
        threadId,
        {
          turnSeqs: [...thread.turnSeqs],
          ...(job.file.addedVersion !== undefined && { addedVersion: job.file.addedVersion }),
        },
        (turnSeq, outcome) => settle(thread, turnSeq, outcome),
        AbortSignal.any([signal, yielding.signal]),
      )
      .catch((error: unknown) => {
        warn(`[補標] 對話 "${threadId}" 交不過去：${String(error)}`);
        return { ok: false, error: 'unavailable' } as const;
      });
    this.#current = {
      threadId,
      abort: () => yielding.abort(),
      settled: work.then(() => undefined),
    };
    const result = await work;
    this.#current = undefined;
    if (signal.aborted || thread.turnSeqs.size === 0) return;
    // 排在「打不開」前面：讓給刪除的那一刻，寫者回什麼都不算數。
    if (yielding.signal.aborted) {
      thread.notBefore = Date.now() + this.#timing.retryMinMs;
      return;
    }
    const giveUp = (why: string): void => {
      job.errors.push(`${threadId}：${why}`);
      warn(`[補標] 對話 "${threadId}" ${why}，剩下的題目記成失敗`);
      for (const turnSeq of [...thread.turnSeqs]) settle(thread, turnSeq, 'failed');
    };
    if (!result.ok && result.error === 'cannot_open') return giveUp('打不開');
    if (thread.turnSeqs.size < left) {
      thread.stuckSince = undefined;
      thread.misses = 0;
    }
    thread.stuckSince ??= Date.now();
    if (Date.now() - thread.stuckSince >= this.#timing.giveUpMs) return giveUp('一直打不開');
    const { retryMinMs, retryMaxMs } = this.#timing;
    thread.notBefore = Date.now() + Math.min(retryMinMs * 2 ** thread.misses, retryMaxMs);
    thread.misses += 1;
  }

  /** 做完或停下之後：命令列開的把結果交出去、記結束、寫檔。 */
  async #finish(job: Job): Promise<void> {
    const { id, by, state } = job.file;
    if (by === null) {
      // 排在寫檔前面：這中間死掉的話，重啟後會再交一次。
      await writeAtomic(join(this.#dir, `${id}.result.json`), JSON.stringify(reportOf(job))).catch(
        (error: unknown) => this.#options.warn(`[補標] 結果寫不進去：${String(error)}`),
      );
    }
    await this.#record(job, {
      event: 'turn_label_backfill',
      action: 'end',
      jobId: id,
      outcome: state === 'stopped' ? 'stopped' : 'done',
      ...job.counts,
    });
    job.file = { ...job.file, ended: true };
    await this.#save(job);
  }

  /** 記一筆；記不進去就留在工作裡，之後補。 */
  async #record(job: Job, record: LabelBackfillRecord): Promise<void> {
    try {
      await this.#options.audit.record(record);
    } catch (error) {
      this.#options.warn(`[補標] 稽核紀錄寫不進去，之後補記：${String(error)}`);
      job.file = {
        ...job.file,
        unaudited: [...job.file.unaudited, { ...record, occurredAt: Date.now() }],
      };
      this.#settleLater();
    }
  }

  async #save(job: Job): Promise<void> {
    try {
      await writeAtomic(join(this.#dir, JOB_FILE), JSON.stringify(job.file));
      job.unsaved = false;
    } catch (error) {
      this.#options.warn(`[補標] 工作檔寫不進去，之後再寫：${String(error)}`);
      job.unsaved = true;
      this.#settleLater();
    }
  }

  /** 沒寫進去的隔一段時間再補，補完為止。 */
  #settleLater(): void {
    this.#settling ??= (async () => {
      const { signal } = this.#closing;
      while (!signal.aborted) {
        await sleep(this.#timing.settleMs, undefined, { signal, ref: false }).catch(
          () => undefined,
        );
        if (signal.aborted) return;
        if (await this.#inTurn(() => this.#settle())) return;
      }
    })().finally(() => {
      this.#settling = undefined;
    });
  }

  /** @returns 都補好了。 */
  async #settle(): Promise<boolean> {
    const job = this.#job;
    if (job === undefined) return true;
    let changed = job.unsaved;
    try {
      for (const record of job.file.unaudited) {
        await this.#options.audit.record(record);
        job.file = { ...job.file, unaudited: job.file.unaudited.filter((each) => each !== record) };
        changed = true;
      }
      if (changed) await writeAtomic(join(this.#dir, JOB_FILE), JSON.stringify(job.file));
      job.unsaved = false;
      return true;
    } catch {
      job.unsaved = changed;
      return false;
    }
  }
}

/** 命令列與稽核用的數字。 */
export function reportOf(job: Pick<Job, 'file' | 'counts' | 'errors'>): BackfillReport {
  return {
    threads: job.file.turns.length,
    requests: totalOf(job.file),
    ...job.counts,
    stopped: job.file.state === 'stopped',
    errors: job.errors,
  };
}

function viewOf({ file, counts, waiting, unsaved }: Job): LabelBackfillJob {
  return {
    id: file.id,
    state: file.state,
    by: file.by,
    from: file.from,
    to: file.to,
    startedAt: file.startedAt,
    total: totalOf(file),
    counts: { ...counts },
    waiting,
    auditPending: unsaved || file.unaudited.length > 0,
  };
}

type DoneLine = readonly [threadId: string, turnSeq: number, outcome: LabelBackfillOutcome];

function jobOf(file: JobFile, done: readonly DoneLine[]): Job {
  const threads = new Map<string, Pending>(
    file.turns.map(([threadId, turnSeqs]) => [
      threadId,
      {
        threadId,
        turnSeqs: new Set(turnSeqs),
        notBefore: 0,
        misses: 0,
        stuckSince: undefined,
      },
    ]),
  );
  const counts = zero();
  for (const [threadId, turnSeq, outcome] of done) {
    if (threads.get(threadId)?.turnSeqs.delete(turnSeq) === true) counts[outcome] += 1;
  }
  const pending = [...threads.values()].filter((thread) => thread.turnSeqs.size > 0);
  return { file, counts, pending, errors: [], waiting: false, unsaved: false };
}

/** 讀回上一次的工作；沒有或讀不懂就是沒有。 */
async function readJob(home: string, warn: (line: string) => void): Promise<Job | undefined> {
  const dir = join(home, LABEL_BACKFILL_DIR);
  try {
    const text = await orIfAbsent(
      () => readFile(join(dir, JOB_FILE), 'utf8'),
      isMissing,
      undefined,
    );
    if (text === undefined) return undefined;
    const file = parseJobFile(JSON.parse(text));
    if (file === undefined) throw new Error('形狀不對');
    const lines = await orIfAbsent(() => readFile(doneFileOf(dir, file.id), 'utf8'), isMissing, '');
    return jobOf(file, lines.split('\n').flatMap(parseDoneLine));
  } catch (error) {
    // 丟掉的只是「還有哪幾題要做」：那些題目照樣沒有標籤，重按一次就有。
    warn(`[補標] 上一次的工作讀不了，不接著做，要補請重新開始：${String(error)}`);
    return undefined;
  }
}

function parseDoneLine(line: string): readonly DoneLine[] {
  try {
    const value = JSON.parse(line) as DoneLine;
    return LABEL_BACKFILL_OUTCOMES.includes(value[2]) ? [value] : [];
  } catch {
    // 空行，或死掉時只寫了一半的最後一行。
    return [];
  }
}

function parseJobFile(value: unknown): JobFile | undefined {
  const file = value as JobFile | null;
  const valid =
    file?.v === 1 &&
    typeof file.id === 'string' &&
    /^[\w-]+$/u.test(file.id) &&
    ['running', 'stopped', 'done'].includes(file.state) &&
    Array.isArray(file.unaudited) &&
    Array.isArray(file.turns) &&
    file.turns.every(
      (entry: unknown) =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]),
    );
  return valid ? file : undefined;
}

/** 讀回上一次的工作；沒做完的馬上接著做。 */
export async function openLabelBackfill(options: LabelBackfillOptions): Promise<LabelBackfill> {
  return new LabelBackfill(options, await readJob(options.home, options.warn));
}

function doneFileOf(dir: string, id: string): string {
  return join(dir, `${id}.done.jsonl`); // session-file-exempt: 補貼逐題的進度檔，不是會話日誌
}
