/**
 * 「vitest 主行程被 `SIGKILL` 之後不留行程」的量法：另起一次只跑一條測試的 vitest，等跑到指定的那一刻殺主行程，
 * 回報 10 秒後還活著的子孫。指定了 {@link OrphanRun.intermediate} 時，10 秒從它結束起算。
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

export interface Process {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

export interface OrphanRun {
  /** 跑 vitest 的套件目錄。 */
  readonly cwd: string;
  readonly file: string;
  /** `-t` 的樣式。 */
  readonly testName: string;
  /** 到了要殺的那一刻沒有：`tree` 是 vitest 主行程的子孫，`files` 是那一輪暫存目錄底下的檔名。 */
  readonly ready: (tree: readonly Process[], files: readonly string[]) => boolean;
  /**
   * 殺主行程時還在載入的中間行程（引數裡認得出它的一段）。同步載入期間它查不到呼叫端不在了，
   * 要多久看機器；它結束之後看守程式才開始收，所以先等它結束（上限 {@link NOTICE_MS}）。
   */
  readonly intermediate?: string;
}

/** 短於中間行程自己收手的時間（`smokeInstalledServe` 那一條給 60 秒）：它不理呼叫端時這裡要先到。 */
const NOTICE_MS = 30_000;

/** 解 `ps -o pid=,ppid=,stat=,args=` 的輸出，只留還活著的：殭屍（`Z`）與正在被收的（`X`）已經結束。 */
export function livingProcesses(stdout: string): Process[] {
  return stdout.split('\n').flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (found === null || /^[ZX]/u.test(found[3]!)) return [];
    return [{ pid: Number(found[1]), ppid: Number(found[2]), args: found[4]! }];
  });
}

function processes(): Process[] {
  return livingProcesses(
    spawnSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,args='], { encoding: 'utf8' }).stdout,
  );
}

/**
 * `known` 併入目前看得到的子孫：父行程死後子行程改掛別處，所以要邊輪詢邊累積。
 * 引數裡帶這一輪暫存目錄的也算：父行程一起好它就結束的那種，輪詢不一定趕得上。
 */
function descendants(known: Set<number>, scratch: string): Process[] {
  const all = processes();
  for (const { pid, args } of all) if (args.includes(scratch)) known.add(pid);
  for (let grown = true; grown;) {
    grown = false;
    for (const { pid, ppid } of all) {
      if (known.has(ppid) && !known.has(pid)) {
        known.add(pid);
        grown = true;
      }
    }
  }
  return all.filter(({ pid }) => known.has(pid));
}

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) => basename(name));
  } catch {
    // 走訪途中目錄被收掉。
    return [];
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function survivorsAfterKillingVitest(run: OrphanRun): Promise<string[]> {
  const scratch = mkdtempSync(join(tmpdir(), 'nexus-orphan-tree-'));
  const vitest = join(
    dirname(createRequire(join(run.cwd, 'package.json')).resolve('vitest/package.json')),
    'vitest.mjs',
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')),
  );
  const main = spawn(process.execPath, [vitest, 'run', run.file, '-t', run.testName], {
    cwd: run.cwd,
    env: { ...env, TMPDIR: scratch },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  main.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  main.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  const known = new Set([main.pid!]);
  try {
    const deadline = Date.now() + 90_000;
    for (;;) {
      const tree = descendants(known, scratch).filter(({ pid }) => pid !== main.pid);
      if (run.ready(tree, filesUnder(scratch))) break;
      if (main.exitCode !== null || Date.now() > deadline) {
        throw new Error(`沒跑到要殺的那一刻：\n${output}`);
      }
      await sleep(20);
    }
    main.kill('SIGKILL');
    known.delete(main.pid!);
    // 主行程的直接子行程已經收進 `known`，之後只從它們往下找。
    const { intermediate } = run;
    if (intermediate !== undefined) {
      const noticed = Date.now() + NOTICE_MS;
      const loading = (): boolean =>
        descendants(known, scratch).some(({ args }) => args.includes(intermediate));
      while (loading() && Date.now() < noticed) await sleep(200);
    }
    // 10 秒蓋得住看守程式的寬限（`serve-leash.mjs` 的 `GRACE_MS`，7 秒）。
    const gone = Date.now() + 10_000;
    let alive = descendants(known, scratch);
    while (alive.length > 0 && Date.now() < gone) {
      await sleep(200);
      alive = descendants(known, scratch);
    }
    return alive.map(({ pid, args }) => `${String(pid)} ${args}`);
  } finally {
    if (main.exitCode === null && main.signalCode === null) main.kill('SIGKILL');
    for (const { pid } of descendants(known, scratch))
      if (pid !== main.pid) signalPid(pid, 'SIGKILL');
    rmSync(scratch, { recursive: true, force: true });
  }
}
