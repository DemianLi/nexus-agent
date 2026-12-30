/**
 * 合成的大日誌：先讓產品自己寫兩輪（每輪一批 `read_file`，每個結果 1,024 字），拿那份日誌當範本，再把第二輪照格式規則重複：
 * `seq` 接著編，指到 `seq` 的欄位（`modelCall`、`messageSeqs`）一起位移，每一份的 id 都換新的。
 * 寫完用產品的讀取路徑驗過一次（`openJsonlSessionStore(...).open(id).read()`）。
 */

import { randomUUID } from 'node:crypto';
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { openJsonlSessionStore, projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { createSessionLogBudget } from '../session-log-budget.js';
import { Group, HARNESS, OUT, log, runTurn } from './group-node-driver.js';
import { turnProblems } from './group-node.js';

/** 一輪幾個工具結果：讓一輪約 1.07 MiB，230 輪就是 `docs/internals/capacity.md` 那份的 247 MiB。 */
export const CALLS = Number(process.env.CALLS ?? '380');

interface StoredEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: Record<string, unknown>;
}

export async function makeTemplate(): Promise<void> {
  const group = await Group.start('template');
  try {
    const slot = await group.open(10);
    for (const turn of [1, 2]) {
      const result = await runTurn(slot.client, slot.thread, {
        slot: 10,
        turn,
        mode: 'batch',
        chunks: 5,
        gapMs: 0,
        calls: CALLS,
      });
      log('範本', turn, result.outcome, result.totalMs, turnProblems(result));
    }
    const dir = join(group.at.home, 'sessions', projectKey(HARNESS.replace(/\/$/u, '')));
    cpSync(sessionPathsIn(dir, slot.thread).log, `${OUT}/template.jsonl`);
  } finally {
    await group.stop();
  }
  // 驗一份 3 輪的：格式規則錯了在這裡就拋。
  process.env.TEMPLATE = `${OUT}/template.jsonl`;
  const home = join(OUT, 'verify');
  mkdirSync(join(home, 'thread-roots'), { recursive: true });
  const made = installBigLog(home, HARNESS, 3);
  const store = openJsonlSessionStore({
    directory: made.directory,
    logBudget: createSessionLogBudget(Infinity),
  });
  const opened = await store.open(made.thread, 'read');
  const events = await opened.read();
  log('驗過', {
    events: events.length,
    expected: made.events,
    bytes: made.bytes,
    perTurnMiB: made.bytes / 3 / 1048576,
  });
  if (events.length !== made.events) throw new Error('讀回來的事件數不對');
}

const ID =
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|call_[0-9a-f-]{12})\b/gu;

function shift(event: StoredEvent, by: number): StoredEvent {
  const data = { ...event.data };
  if (typeof data.modelCall === 'number') data.modelCall += by;
  if (Array.isArray(data.messageSeqs))
    data.messageSeqs = data.messageSeqs.map((seq: number) => seq + by);
  return { ...event, seq: event.seq + by, time: event.time + by, data };
}

/** 在 `home` 底下放一份 `turns` 輪的日誌，回它的 thread id。 */
export function installBigLog(
  home: string,
  cwd: string,
  turns: number,
): { thread: string; directory: string; bytes: number; events: number } {
  const lines = readFileSync(process.env.TEMPLATE!, 'utf8').trimEnd().split('\n');
  const header = JSON.parse(lines[0]!) as Record<string, unknown>;
  const events = lines.slice(1).map((line) => JSON.parse(line) as StoredEvent);
  const firstEnd = events.findIndex((e) => e.type === 'turn/end') + 1;
  const second = events.slice(firstEnd, events.findLastIndex((e) => e.type === 'turn/end') + 1);
  const thread = randomUUID();
  const directory = join(home, 'sessions', projectKey(cwd.replace(/\/$/u, '')));
  const root = join(home, 'thread-roots', `thread-${randomUUID().replaceAll('-', '')}`);
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { log: path } = sessionPathsIn(directory, thread);
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'wx', 0o600);
  let bytes = writeSync(fd, `${JSON.stringify({ ...header, id: thread, workspaceRoot: root })}\n`);
  let count = 0;
  const write = (batch: readonly StoredEvent[]): void => {
    bytes += writeSync(fd, `${batch.map((e) => JSON.stringify(e)).join('\n')}\n`);
    count += batch.length;
  };
  write(events.slice(0, firstEnd));
  for (let copy = 0; copy < turns - 1; copy += 1) {
    const fresh = new Map<string, string>();
    const renamed = JSON.stringify(second.map((e) => shift(e, copy * second.length))).replace(
      ID,
      (id) => {
        const known = fresh.get(id);
        if (known !== undefined) return known;
        const next = id.startsWith('call_') ? `call_${randomUUID().slice(0, 12)}` : randomUUID();
        fresh.set(id, next);
        return next;
      },
    );
    write(JSON.parse(renamed) as StoredEvent[]);
  }
  closeSync(fd);
  return { thread, directory, bytes, events: count };
}
