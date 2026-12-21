/**
 * serve 每條 thread 組裝時重讀清單：量的是產品路徑（`runServe` 加真的 wire client），在兩條對話之間改設定。
 *
 * **「改設定」走真的寫入口**（`plugin-change.ts`）：home 的這一層是只增不改的變更紀錄。
 * 要寫「寫入口不會放行」的壞狀態（驗證之後才壞掉的設定、被人手動改壞的紀錄）走 `appendRaw`／`writeJournalText`。
 * 寫入口的試掛在這裡換成不掛：正式環境的寫入口是另一個行程，同一個行程裡試掛的 `apply` 會寫進同一個見證檔；
 * 試掛本身量在 `plugin-change-trial.test.ts`。
 *
 * 量具是一顆插進清單的假插件：每次 `apply` 把拿到的設定寫進一個見證檔，模組被求值一次就在另一個見證檔記一筆。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { bodyLog } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { projectKey } from './jsonl-session-store.js';
import { changePlugin } from './plugin-change.js';
import type { PluginChange, PluginChangeResult } from './plugin-change.js';
import type { JournalBody, JournalRecord } from './plugin-journal.js';
import {
  appendRaw,
  readJournalText,
  seedHomePatch,
  writeJournalText,
} from './plugin-journal.fixture.js';
import { sessionHeaderOf } from './session-files.fixture.js';
import {
  COMPOSITION_UNDER_TEST,
  FIXTURE_PATCH_DIR_PREFIX,
  PROCESS_MODEL_UNDER_TEST,
  startServeUnderTest,
  sayOrError as say,
} from './serve-under-test.fixture.js';
import type { ServeUnderTest } from './serve-under-test.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
let running: ServeUnderTest | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

interface Home {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  /** 每次 `apply` 拿到的設定，一行一筆。 */
  applied(): string[];
  /** 模組被求值了幾次。 */
  evaluations(): number;
  /** 照行程分：每個 pid 的 `apply` 拿到的設定，與那個行程把模組求值了幾次。 */
  byPid(): Map<string, { applied: string[]; evaluations: number }>;
  /** 起始的設定：寫成紀錄檔（等同第一次啟動時遷移的結果），要在 `runServe` 之前呼叫。 */
  seed(body: string): void;
  /** 走真的寫入口改一列（驗證、鎖、fsync 都在）。 */
  change(change: PluginChange): Promise<PluginChangeResult>;
  /** 不經驗證追加一筆。 */
  raw(body: JournalBody): Promise<JournalRecord>;
  /** 整份換掉紀錄檔的文字。 */
  text(body?: string): string;
}

/**
 * 一個私有的 harness home，裡面放那顆假插件。`failUnlessOk` 為真時，設定裡沒有 `ok: true` 就在 `apply` 裡拋。
 */
function home(failUnlessOk = false): Home {
  const dir = tempDir('nexus-thread-reread-');
  chmodSync(dir, 0o700);
  // per-thread 的對話行程寫不到 home 那一層（docs/operations.md〈行程模型：`single` 與 `per-thread`〉），紀錄檔放進寫根之一的 `cache/`。
  const written = join(dir, 'cache');
  mkdirSync(written, { mode: 0o700 });
  const appliedPath = join(written, 'applied.txt');
  const evaluatedPath = join(written, 'evaluated.txt');
  const module = join(dir, 'probe.ts');
  writeFileSync(
    module,
    [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(evaluatedPath)}, process.pid + '\\n');`,
      'export default {',
      "  name: 'probe',",
      '  apply(_registry, config) {',
      `    appendFileSync(${JSON.stringify(appliedPath)}, process.pid + '\\t' + JSON.stringify(config ?? null) + '\\n');`,
      `    if (${String(failUnlessOk)} && config?.ok !== true) throw new Error('故意在 apply 裡壞掉');`,
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  chmodSync(module, 0o600);
  const read = (path: string) =>
    (existsSync(path) ? readFileSync(path, 'utf8') : '').split('\n').filter(Boolean);
  const env = { [HARNESS_HOME_ENV]: dir };
  return {
    env,
    dir,
    applied: () => read(appliedPath).map((line) => line.slice(line.indexOf('\t') + 1)),
    evaluations: () => read(evaluatedPath).length,
    byPid() {
      const out = new Map<string, { applied: string[]; evaluations: number }>();
      const of = (pid: string) => {
        const entry = out.get(pid) ?? { applied: [], evaluations: 0 };
        out.set(pid, entry);
        return entry;
      };
      for (const pid of read(evaluatedPath)) of(pid).evaluations += 1;
      for (const line of read(appliedPath)) {
        const tab = line.indexOf('\t');
        of(line.slice(0, tab)).applied.push(line.slice(tab + 1));
      }
      return out;
    },
    seed: (body) => seedHomePatch(dir, body),
    change: (change) => changePlugin(change, { env, trial: async () => [] }),
    raw: (body) => appendRaw(dir, body),
    text(body) {
      if (body !== undefined) writeJournalText(dir, body);
      return readJournalText(dir);
    },
  };
}

/** 插一列假插件，帶這份設定（起始設定用）。 */
function probeRow(config: string, extra = ''): string {
  return `- insert:\n    - id: probe\n      name: './probe.ts'\n${config}${extra}`;
}

async function start(env: NodeJS.ProcessEnv, lines: string[]): Promise<ServeUnderTest> {
  const server = (await startServeUnderTest({
    argv: ['--port', '0'],
    log: bodyLog(lines),
    env,
  })) as ServeUnderTest;
  running = server;
  if (PER_THREAD) await warmReady(env[HARNESS_HOME_ENV]!);
  return server;
}

/**
 * per-thread 下等預熱的對話行程起好再交給案例：它起動時讀一次清單，案例在第一句之前就改清單，晚讀到的那一個起動就失敗。
 * 它試組完才開始聽自己的 socket，那個檔出現就是讀完了：不開組合模式是 `<home>/run/c<序號>.sock`；
 * 組合模式下那個檔是組合行程一起來就綁的（葉子還沒起），葉子自己聽的是 `c<序號>.l.sock`。
 */
const WARM_SOCKET = COMPOSITION_UNDER_TEST ? /^c\d+\.l\.sock$/u : /^c\d+\.sock$/u;

async function warmReady(home: string): Promise<void> {
  const run = join(home, 'run');
  await vi.waitFor(
    () => {
      expect(readdirSync(run).filter((name) => WARM_SOCKET.test(name))).not.toEqual([]);
    },
    { timeout: 30_000, interval: 50 },
  );
}

/**
 * 客戶端拿到回覆、跟 serve 寫進日誌的那幾行是兩條路，後者可能晚到（per-thread 下要經子行程的輸出管線才進 `lines`）：
 * 讀日誌的斷言等到對得上再往下，最多等 10 秒。
 */
async function untilLogged(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 10_000, interval: 50 });
}

/** `from` 之後進來的日誌。啟動那幾行列了每一列 plugin 的 id，只看某一步之後的要從那一步記下的位置切。 */
function logSince(lines: readonly string[], from: number): string {
  return lines.slice(from).join('\n');
}

async function header(dir: string, thread: string): Promise<{ configHash?: string }> {
  return (await sessionHeaderOf(join(dir, 'sessions', projectKey(process.cwd())), thread)).header;
}

/** 伺服器日誌裡讀清單的那幾行；per-thread 下 fixture 自己那一層覆蓋層（切 process-model）的那一行不算。 */
function listLines(lines: readonly string[]): string[] {
  return lines.filter(
    (line) => line.startsWith('[清單]') && !line.includes(FIXTURE_PATCH_DIR_PREFIX),
  );
}

const PER_THREAD = PROCESS_MODEL_UNDER_TEST === 'per-thread';

/**
 * per-thread 下照行程分的 `apply`（docs/operations.md〈行程模型：`single` 與 `per-thread`〉：每個行程各自求值、各自試組、各自記得試組掉了的列）。
 * 暖池的行程什麼時候起不一定，只斷言跟它無關的：每個行程模組求值一次；`apply` 最多兩次（起動試組、綁到的那一條組裝）；
 * `bad` 裡的壞值同一個行程不試第二次。
 */
function perProcess(h: Home, bad: readonly string[] = []): string[][] {
  const groups = [...h.byPid().values()];
  for (const group of groups) {
    expect(group.evaluations).toBe(1);
    expect(group.applied.length).toBeLessThanOrEqual(2);
    for (const value of bad) {
      expect(group.applied.filter((applied) => applied === value).length).toBeLessThanOrEqual(1);
    }
  }
  return groups.map((group) => group.applied);
}

/** 綁了 thread、組裝過的那幾個行程（起動試組一次、組裝一次）。 */
function assembled(groups: readonly string[][]): string[][] {
  return groups.filter((applied) => applied.length === 2);
}

describe('serve 每條 thread 重讀清單（#1405）', () => {
  it('兩條對話之間改了一列的設定：第二條拿到新值，開著的第一條不變；模組只求值一次', async () => {
    const h = home();
    h.seed(probeRow('      config:\n        tag: one\n'));
    const server = await start(h.env, []);
    expect(await say(server, 'a')).toBeUndefined();
    const written = await h.change({ op: 'config-set', id: 'probe', config: { tag: 'two' } });
    expect(written).toMatchObject({ outcome: 'recorded', effect: 'next-thread' });
    expect(await say(server, 'b')).toBeUndefined();
    // 第一條還開著，再說一句不重組。
    expect(await say(server, 'a')).toBeUndefined();
    if (PER_THREAD) {
      // a 的行程在改之前起：試組、組裝都是舊值；b 的行程組裝拿到新值；a 再說一句，沒有行程多組一次。
      const bound = assembled(perProcess(h));
      expect(bound).toHaveLength(2);
      expect(bound).toContainEqual(['{"tag":"one"}', '{"tag":"one"}']);
      expect(bound.map((applied) => applied[1])).toContain('{"tag":"two"}');
      return;
    }
    // 試組、a、b。
    expect(h.applied()).toEqual(['{"tag":"one"}', '{"tag":"one"}', '{"tag":"two"}']);
    // 不換程式碼版本：同一個 specifier 第二次拿到的是同一個模組。
    expect(h.evaluations()).toBe(1);
  }, 60000);

  it('兩條對話之間關掉一列：第二條不掛它', async () => {
    const h = home();
    h.seed(probeRow('      config:\n        tag: one\n'));
    const server = await start(h.env, []);
    expect(await say(server, 'a')).toBeUndefined();
    expect(await h.change({ op: 'disable', id: 'probe' })).toMatchObject({ outcome: 'recorded' });
    expect(await say(server, 'b')).toBeUndefined();
    if (PER_THREAD) {
      expect(assembled(perProcess(h))).toEqual([['{"tag":"one"}', '{"tag":"one"}']]);
      return;
    }
    expect(h.applied()).toHaveLength(2);
  }, 60000);

  it('會話 header 記的是那條對話自己那份清單', async () => {
    const h = home();
    h.seed(probeRow('      config:\n        tag: one\n'));
    const server = await start(h.env, []);
    expect(await say(server, 'a')).toBeUndefined();
    await h.change({ op: 'config-set', id: 'probe', config: { tag: 'two' } });
    expect(await say(server, 'b')).toBeUndefined();
    const a = await header(h.dir, 'a');
    const b = await header(h.dir, 'b');
    expect(a.configHash).toMatch(/^hmac-sha256:/u);
    expect(b.configHash).toMatch(/^hmac-sha256:/u);
    expect(b.configHash).not.toBe(a.configHash);
  }, 60000);

  it('清單讀不起來：只有那一條建不起來，伺服器照常，改好之後下一條建得起來', async () => {
    const h = home();
    h.seed(probeRow('      config:\n        tag: one\n'));
    const lines: string[] = [];
    const server = await start(h.env, lines);
    const good = h.text();
    // 紀錄中間壞了一行（後面還有合法的一筆）：讀端拋、指名第幾行。
    h.text(`${good}{這不是 JSON\n${good.split('\n')[0] ?? ''}\n`);
    const mark = lines.length;
    const refused = await say(server, 'a');
    expect(refused).toContain('原因記在 serve 的日誌');
    expect(refused).not.toContain('plugin-journal.jsonl');
    await untilLogged(() => {
      expect(logSince(lines, mark)).toContain('plugin-journal.jsonl');
      expect(logSince(lines, mark)).toMatch(/第 \d+ 行/u);
    });
    // 救援：備份、把壞行拿掉。
    h.text(good);
    await h.change({ op: 'config-set', id: 'probe', config: { tag: 'two' } });
    expect(await say(server, 'b')).toBeUndefined();
    if (PER_THREAD) {
      // 只有 b 組裝過；a 那一條建不起來。
      const bound = assembled(perProcess(h));
      expect(bound.map((applied) => applied[1])).toEqual(['{"tag":"two"}']);
      return;
    }
    expect(h.applied()).toEqual(['{"tag":"one"}', '{"tag":"two"}']);
  }, 60000);

  it('必掛的列掉了：只有那一條建不起來，日誌裡的原因同啟動那一次', async () => {
    const h = home();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    // 寫入口不會放行這個值；驗證之後才壞掉（例如手動改紀錄、或下一版收緊了設定格式）的狀態用 raw 造。
    await h.raw({
      op: 'config-set',
      id: 'browser-session',
      name: '#settings/browser-session',
      before: null,
      after: { maxAgeDays: 0 },
    });
    const mark = lines.length;
    const refused = await say(server, 'a');
    expect(refused).toContain('原因記在 serve 的日誌');
    await untilLogged(() => {
      expect(logSince(lines, mark)).toMatch(/起不來/u);
      expect(logSince(lines, mark)).toContain('browser-session');
    });
    // 恢復成繼承值之後，下一條建得起來。
    expect(await h.change({ op: 'config-reset', id: 'browser-session' })).toMatchObject({
      outcome: 'recorded',
    });
    expect(await say(server, 'b')).toBeUndefined();
  }, 60000);

  it('啟動時讀一次的列改了：寫入口回報 restart，伺服器日誌記一次「已儲存，待重啟」', async () => {
    const h = home();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    expect(await say(server, 'a')).toBeUndefined();
    expect(listLines(lines)).toEqual([]);
    const written = await h.change({
      op: 'config-set',
      id: 'thread-title',
      config: { maxWords: 3, maxBytes: 40 },
    });
    expect(written).toMatchObject({ outcome: 'recorded', effect: 'restart' });
    expect(await say(server, 'b')).toBeUndefined();
    expect(await say(server, 'c')).toBeUndefined();
    await untilLogged(() =>
      expect(listLines(lines)).toEqual([
        PER_THREAD
          ? '[清單] 「thread-title」改了，已儲存，待重啟：這一列在每個對話行程起動時讀一次：之後起來的對話行程用新值，已經起著的（含預熱池）照舊，要全部生效就重啟 serve'
          : '[清單] 「thread-title」改了，已儲存，待重啟：這一列在啟動時讀一次，新對話照舊用啟動時的值',
      ]),
    );
  }, 60000);

  it('兩條對話之間把一列可少掛的設定寫壞：那一列不掛，伺服器日誌只記一次', async () => {
    const h = home();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    await h.raw({
      op: 'config-set',
      id: 'todo',
      name: '@nexus/plugin-todo',
      before: null,
      after: { allowParallelInProgress: '不是布林' },
    });
    expect(await say(server, 'a')).toBeUndefined();
    expect(await say(server, 'b')).toBeUndefined();
    await untilLogged(() => {
      const dropped = lines.filter((line) => line.startsWith('[清單] 這一列沒掛上'));
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toContain('todo');
    });
  }, 60000);

  it('試組掉了的列：設定沒變就不再試，設定一改下一條重新試它', async () => {
    const h = home(true);
    h.seed(probeRow('      config:\n        ok: false\n'));
    const server = await start(h.env, []);
    expect(await say(server, 'a')).toBeUndefined();
    if (PER_THREAD) {
      // 每個行程起動時各試一次；a 組裝時不再試。
      expect(assembled(perProcess(h, ['{"ok":false}']))).toEqual([]);
    } else {
      // 只有試組那一次。
      expect(h.applied()).toEqual(['{"ok":false}']);
    }
    await h.change({ op: 'config-set', id: 'probe', config: { ok: true } });
    expect(await say(server, 'b')).toBeUndefined();
    if (PER_THREAD) {
      // b 的行程不管起動試組拿到哪一個值，組裝時用的是新值。
      const bound = assembled(perProcess(h, ['{"ok":false}']));
      expect(bound.map((applied) => applied[1])).toEqual(['{"ok":true}']);
      return;
    }
    expect(h.applied()).toEqual(['{"ok":false}', '{"ok":true}']);
  }, 60000);

  it('沒寫 id 的列試組掉了：設定一改下一條照樣重新試它（鍵要含那一列的宣告）', async () => {
    const h = home(true);
    const anonymous = (config: string): string => `- insert:\n    - name: './probe.ts'\n${config}`;
    h.seed(anonymous('      config:\n        ok: false\n'));
    const server = await start(h.env, []);
    expect(await say(server, 'a')).toBeUndefined();
    if (PER_THREAD) expect(assembled(perProcess(h, ['{"ok":false}']))).toEqual([]);
    else expect(h.applied()).toEqual(['{"ok":false}']);
    // 沒有 id 的列寫入口指不到：這一條只換整份起始設定（測試用），量的是重試的鍵。
    seedHomePatch(h.dir, anonymous('      config:\n        ok: true\n'));
    expect(await say(server, 'b')).toBeUndefined();
    if (PER_THREAD) {
      const bound = assembled(perProcess(h, ['{"ok":false}']));
      expect(bound.map((applied) => applied[1])).toEqual(['{"ok":true}']);
      return;
    }
    expect(h.applied()).toEqual(['{"ok":false}', '{"ok":true}']);
  }, 60000);

  it('試組掉了的列改成另一個壞值：只重試一次，之後的對話不再試', async () => {
    const h = home(true);
    h.seed(probeRow('      config:\n        note: 1\n'));
    const server = await start(h.env, []);
    await h.change({ op: 'config-set', id: 'probe', config: { note: 2 } });
    expect(await say(server, 'a')).toBeUndefined();
    expect(await say(server, 'b')).toBeUndefined();
    if (PER_THREAD) {
      // 每個行程各試一次：起動試組讀到哪個值就試哪個，組裝時只在鍵變了才再試。
      perProcess(h, ['{"note":1}', '{"note":2}']);
      return;
    }
    expect(h.applied()).toEqual(['{"note":1}', '{"note":2}']);
  }, 60000);

  it('讀清單的警告只記一次，進伺服器日誌', async () => {
    const h = home();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    // 寫入口不會為不存在的 id 追加；紀錄被手動改成這樣時，疊層警告後跳過。
    await h.raw({ op: 'disable', id: 'no-such-row', name: 'x', before: false, after: true });
    expect(await say(server, 'a')).toBeUndefined();
    expect(await say(server, 'b')).toBeUndefined();
    await untilLogged(() =>
      expect(lines.filter((line) => line.includes('no-such-row'))).toEqual([
        '[清單] patch：找不到 id 為 "no-such-row" 的條目，這一條跳過。',
      ]),
    );
  }, 60000);

  it('重讀時關核准閘門：那一條建不起來', async () => {
    const h = home();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    await h.raw({
      op: 'disable',
      id: 'approval-gate',
      name: '@nexus/core/approval-gate',
      before: false,
      after: true,
    });
    const mark = lines.length;
    expect(await say(server, 'a')).toContain('原因記在 serve 的日誌');
    await untilLogged(() => expect(logSince(lines, mark)).toContain('approval-gate'));
  }, 60000);
});
