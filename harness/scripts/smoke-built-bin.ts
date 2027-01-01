/**
 * 編出來的入口，用純 `node` 起得來（[#1502](https://github.com/DemianLi/nexus-agent/issues/1502) 刀 1 驗收 1）。
 *
 * 照 dsh `docs/testing.md`「Test the real entry path」：「真正的入口」是發佈的產物——`bin` 跑 `lib/*.js`、純 `node`、
 * 沒有 tsx，才看得到 tsx 蓋住的失敗（模組解析、靜靜吞掉的載入失敗）。這支在 `pnpm run build:lib` 之後跑，量：
 *
 * 1. `node harness/apps/harness/lib/<入口>.js --version` 印出 manifest 的版本，**stderr 是空的**（照 dsh `apps/cli/tests/built-bin.e2e.ts:650`）；
 * 2. 經 `node_modules/.bin` 那種符號連結啟動，同樣印得出來（比路徑的入口檢查在這裡會靜靜以 0 結束、什麼都不印）；
 * 3. 每支入口（`bin` 與 `exports` 指的檔，加上啟動器 per-thread 時起的那兩支）在 `lib/` 裡都要編出來；原始碼帶 `if (import.meta.main)` 的，
 *    產物裡也要留著自己的那一個（[#2657](https://github.com/DemianLi/nexus-agent/issues/2657)）：入口被另一個入口 import 時，打包把它的本體搬進
 *    共用 chunk，入口檔只剩一行 re-export，guard 在 chunk 裡永遠是 false，起起來什麼都不印、以 0 結束。這一條只查檔與 guard，不起行程；
 *    照產物真的起 per-thread 是 `verify-packed-install` 的步驟 7，只在 Linux 跑；
 * 4. **真的把出貨的 `nexus-serve --port 0` 起起來**（per-thread，只在 Linux；`harness/native/` 沒有原生執行檔就先編）（卡上驗收 1「起得來，印出網址」）：`--version` 在載入設定與插件之前就返回了，
 *    `#settings/*`、插件裸名解析到 `lib`、`cordis.yml` 與 web dist 的相對路徑都量不到。這一條經符號連結、用假 key 與放在 `/var/tmp` 的暫存 home
 *    （不放 `os.tmpdir()`：那裡有暫存目錄規則會干擾），等印出網址與插件清單、統計表的 worker 建好表（`turn-stats-probe.ts`），送 `SIGTERM`，要 exit 0；有逾時上限，暫存目錄一律收掉。
 *
 * 子行程的環境清掉 `NODE_OPTIONS`、`NODE_PATH`、`TSX_TSCONFIG_PATH`（宿主的 `--import tsx` 不能替它補洞）。
 *
 * @module
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { servePid, signalServe, spawnServe } from '../apps/harness/src/spawn-serve.js';
import { statsLogProblems, turnStatsProblems } from './turn-stats-probe.js';
import { buildNative } from './serve-from-source.js';
import { ROOT } from './workspace-packages.js';

const SUPERVISOR_PATH_IN_SOURCE = 'harness/native/nexus-supervisor';

const HARNESS = join(ROOT, 'harness/apps/harness');
const manifest = JSON.parse(readFileSync(join(HARNESS, 'package.json'), 'utf8')) as {
  version: string;
  bin: Record<string, string>;
  exports?: Record<string, string>;
};

const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
delete env.TSX_TSCONFIG_PATH;

const scratch = mkdtempSync(join(tmpdir(), 'smoke-built-bin-'));
const failures: string[] = [];
try {
  const binDir = join(scratch, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  for (const [name, target] of Object.entries(manifest.bin)) {
    const entry = join(HARNESS, target);
    const link = join(binDir, name);
    symlinkSync(entry, link);
    for (const [how, path] of [
      ['直接', entry],
      ['經符號連結', link],
    ] as const) {
      const result = spawnSync(process.execPath, [path, '--version'], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      });
      if (result.error !== undefined || result.status !== 0) {
        failures.push(
          `${name}（${how}）：起不來——${result.error?.message ?? `exit ${String(result.status)}：${result.stderr}`}`,
        );
        continue;
      }
      const output = result.stdout.trim();
      if (output !== manifest.version) {
        failures.push(
          `${name}（${how}）：--version 印了 ${JSON.stringify(output)}，要是 ${JSON.stringify(manifest.version)}`,
        );
      }
      // 照 dsh `built-bin.e2e.ts:650`：--version 不該在 stderr 吐任何東西（棄用警告、載入警告都算）。
      if (result.stderr !== '') {
        failures.push(
          `${name}（${how}）：--version 的 stderr 不是空的：${JSON.stringify(result.stderr)}`,
        );
      }
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

/**
 * 經符號連結用純 node 起 `nexus-serve --port 0`（per-thread），等到印出網址與插件清單，送 SIGTERM，要 exit 0。
 *
 * @returns 失敗訊息；空陣列代表通過。
 */
async function smokeServe(): Promise<string[]> {
  const problems: string[] = [];
  const scratch = mkdtempSync(join('/var/tmp', 'smoke-built-bin-serve-'));
  try {
    const home = join(scratch, 'home');
    mkdirSync(home);
    const binDir = join(scratch, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const link = join(binDir, 'nexus-serve');
    symlinkSync(join(HARNESS, manifest.bin['nexus-serve'] ?? 'lib/serve.js'), link);
    // `child` 是看守程式（這支腳本被 `SIGKILL` 時由它收 serve），結束碼與輸出是 serve 的。
    const child = spawnServe([link, '--port', '0'], {
      // 假 key：預設是假模型，但 serve 的載入路徑會讀憑證；home 放暫存，不碰真的 ~/.nexus-agent。
      env: { ...env, NEXUS_AGENT_HOME: home, NVIDIA_API_KEY: 'smoke-fake-key' },
      cwd: scratch,
    });
    const served = servePid(child);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.once('error', () => resolve(null));
    });
    const pid = await served.catch(() => undefined);
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (/nexus-agent 在 http:\/\/\S+/u.test(output) && /plugin：/u.test(output)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const printed = /nexus-agent 在 http:\/\/\S+/u.test(output);
    const plugins = /plugin：(.+)/u.exec(output)?.[1];
    if (!printed)
      problems.push(`nexus-serve 沒印出網址（或逾時）：${JSON.stringify(output.slice(-800))}`);
    else if (plugins === undefined || plugins === '（空）') {
      problems.push(`nexus-serve 起來了但插件清單是空的：${JSON.stringify(plugins)}`);
    }
    // 載不進來的插件列只會被丟掉並印一行警告、serve 照常起來，所以「印出網址」不代表每一列都載得進來。
    const unloadable = output.split('\n').filter((line) => line.includes('載不起來'));
    if (unloadable.length > 0) {
      problems.push(`nexus-serve 有插件載不進來：${JSON.stringify(unloadable.slice(0, 3))}`);
    }
    const tableProblems = await turnStatsProblems(home);
    if (tableProblems.length > 0) problems.push(...tableProblems, ...statsLogProblems(output));
    if (child.exitCode === null) signalServe(pid, 'SIGTERM');
    const killer = setTimeout(() => signalServe(pid, 'SIGKILL'), 30_000);
    const code = await exited;
    clearTimeout(killer);
    if (code !== 0) {
      problems.push(
        `nexus-serve 收到 SIGTERM 後 exit ${String(code)}，要 0：${JSON.stringify(output.slice(-800))}`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

/**
 * 每支入口在 `lib/` 裡有沒有編出來；原始碼帶 main guard 的，產物裡有沒有留著自己的 guard（見檔頭第 3 條）。
 *
 * @returns 失敗訊息；空陣列代表通過。
 */
async function entryGuardProblems(): Promise<string[]> {
  const problems: string[] = [];
  const guard = /\bif \(import\.meta\.main\)/u;
  // 前台與對話行程的名字取自啟動器，不取自 manifest：manifest 漏列時這裡要紅，不能跟著少查。
  const { PER_THREAD_ENTRIES } = (await import('../apps/harness/src/process-launcher.ts')) as {
    PER_THREAD_ENTRIES: Record<string, string>;
  };
  const targets = new Set([
    ...Object.values(manifest.bin),
    ...Object.values(manifest.exports ?? {}),
    ...Object.values(PER_THREAD_ENTRIES).map((name) => `./lib/${name}.js`),
  ]);
  for (const target of targets) {
    const built = join(HARNESS, target);
    if (!existsSync(built)) {
      problems.push(`${target} 沒有編出來：入口沒進 manifest 推得出的入口清單`);
      continue;
    }
    const source = join(HARNESS, target.replace(/^(\.\/)?lib\//u, 'src/').replace(/\.js$/u, '.ts'));
    if (!guard.test(readFileSync(source, 'utf8'))) continue;
    if (!guard.test(readFileSync(built, 'utf8'))) {
      problems.push(
        `${target} 裡沒有自己的 import.meta.main：本體被搬進共用 chunk，照產物起會什麼都不做`,
      );
    }
  }
  return problems;
}

failures.push(...(await entryGuardProblems()));
// per-thread 只在 Linux 起得來。CI 這一步沒有編好的原生執行檔，這裡自己編。
if (process.platform === 'linux') {
  if (!existsSync(join(ROOT, SUPERVISOR_PATH_IN_SOURCE))) buildNative();
  failures.push(...(await smokeServe()));
} else {
  console.log(
    `smoke-built-bin：${process.platform} 起不了 per-thread，略過起 serve 那一條（CI 在 Linux 跑）`,
  );
}

// 建置戳記只能出現在打包出來的產物（#1502 PM 判 A 的條件）：原始碼樹 build:lib 之後找不到戳記，
// `resolveBuildVersion` 回的仍是 git HEAD。戳記由刀 2 的 pack 寫，這裡只擋「build 順手寫了一個」。
const stamp = join(HARNESS, 'build-stamp.json');
if (existsSync(stamp))
  failures.push(`build:lib 之後原始碼樹裡出現了 ${stamp}：戳記只能由打包寫進產物`);
const stray = readdirSync(join(HARNESS, 'lib')).filter((name) => name.includes('build-stamp'));
if (stray.length > 0) failures.push(`harness/apps/harness/lib 裡有戳記檔：${stray.join('、')}`);
const { resolveBuildVersion } = (await import('../apps/harness/src/build-version.ts')) as {
  resolveBuildVersion: () => { commit: string | null };
};
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (resolveBuildVersion().commit !== head) {
  failures.push(`原始碼樹 build:lib 之後 resolveBuildVersion 回的不是 git HEAD（${head}）`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`smoke-built-bin：${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    `smoke-built-bin：${Object.keys(manifest.bin).join('、')} 純 node 起得來，版本 ${manifest.version}；入口都留著自己的 main guard；nexus-serve 經符號連結起得來、印出網址、SIGTERM 後 exit 0。`,
  );
}
