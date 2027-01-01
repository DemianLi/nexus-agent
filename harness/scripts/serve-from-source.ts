/**
 * 原始碼目錄的 `pnpm --filter @nexus/harness run serve`（與 `serve:live`）：先把原生執行檔編好、放進 `harness/native/`，
 * 再起 `serve`。啟動器往上找的就是那一個位置（`process-launcher.ts` 的 `SUPERVISOR_PATH`），宿主與組合行程在它旁邊。
 * 編不起來或沒有 Rust 就停下，不換成別的模式。`--help`、`--version`、印設定的旗標不用編。
 *
 * @module
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

import { isPrintOnly } from '../apps/harness/src/process-launcher.js';
import { ROOT } from './workspace-packages.js';
import { NATIVE_BINARIES } from './release/spawner.js';

const INSTALL_HINT =
  '安裝 Rust：https://rustup.rs（rustup 會照 harness/native/sandbox-spawner/rust-toolchain.toml 裝鎖定的版本）。spawner 的 TLS 相依還要一個 C 編譯器。';

/** 起 `cargo` 用的東西，測試換掉。 */
export interface BuildNativeOptions {
  /** repo 根。 */
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/** 啟動器不管有沒有執行檔都會拒絕的兩種，不先叫人裝工具編譯。 */
function refusedAnyway(argv: readonly string[], platform: NodeJS.Platform): boolean {
  const { values } = parseArgs({
    args: [...argv],
    options: { 'process-model': { type: 'string' } },
    strict: false,
    allowPositionals: true,
  });
  return values['process-model'] === 'single' || (platform !== 'linux' && platform !== 'darwin');
}

/**
 * 編 cargo workspace，把 {@link NATIVE_BINARIES} 放進 `harness/native/`。
 *
 * @throws 沒有 `cargo`，或編譯失敗；訊息帶安裝方法。編譯器自己的錯印在終端機上。
 */
export function buildNative(options: BuildNativeOptions = {}): void {
  const root = options.root ?? ROOT;
  const env = options.env ?? process.env;
  const crate = join(root, 'harness/native/sandbox-spawner');
  // 執行檔的位置照 cargo 自己回報的：`CARGO_TARGET_DIR`、`CARGO_BUILD_TARGET` 與設定檔的 `build.target` 都會換目錄，
  // 猜路徑會拿到上一次留下的舊檔。
  const built = spawnSync(
    'cargo',
    ['build', '--locked', '--workspace', '--message-format=json-render-diagnostics'],
    { cwd: crate, env, stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 256 * 1024 * 1024 },
  );
  if (built.error !== undefined) {
    throw new Error(
      `起不了 serve：cargo 跑不起來（找不到 cargo？${built.error.message}）。${INSTALL_HINT}`,
    );
  }
  if (built.status !== 0) {
    throw new Error(
      `起不了 serve：原生執行檔編不起來（cargo build 結束碼 ${String(built.status)}，原因在上面）。${INSTALL_HINT}`,
    );
  }
  const executables = builtExecutables(built.stdout.toString('utf8'));
  const native = join(root, 'harness/native');
  mkdirSync(native, { recursive: true });
  for (const { path } of NATIVE_BINARIES) {
    const name = path.slice('native/'.length);
    const from = executables.get(name);
    if (from === undefined) {
      throw new Error(`起不了 serve：cargo build 成功了，但沒回報 ${name} 這支執行檔`);
    }
    // 先寫旁邊再改名：上一台 serve 還在跑同一支時，直接覆寫會 ETXTBSY。
    const next = join(native, `${name}.new`);
    copyFileSync(from, next);
    renameSync(next, join(native, name));
  }
}

/** `--message-format=json` 的輸出裡，每支執行檔名對到它的路徑。 */
function builtExecutables(output: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    const message = JSON.parse(line) as { reason?: string; executable?: string | null };
    if (message.reason === 'compiler-artifact' && typeof message.executable === 'string') {
      found.set(basename(message.executable), message.executable);
    }
  }
  return found;
}

/** 編好（只印東西的旗標除外）再交給 `start`。 */
export async function serveFromSource(
  argv: readonly string[],
  start: () => Promise<void>,
  options: BuildNativeOptions = {},
): Promise<void> {
  if (!isPrintOnly(argv) && !refusedAnyway(argv, options.platform ?? process.platform)) {
    buildNative(options);
  }
  await start();
}

if (import.meta.main) {
  try {
    await serveFromSource(process.argv.slice(2), async () => {
      const { serveMain } = await import('../apps/harness/src/serve-run.js');
      await serveMain();
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
