/**
 * 原始碼目錄的啟動指令（`pnpm --filter @nexus/harness run serve`）：先編原生執行檔，編不起來或沒有 Rust 就停下。
 * `cargo` 換成 `PATH` 上的一支腳本，不真的編。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { serveFromSource } from '../../../scripts/serve-from-source.js';
import { NATIVE_BINARIES } from '../../../scripts/release/spawner.js';
import { ROOT } from '../../../scripts/workspace-packages.js';
import { findSupervisorBinary } from './process-launcher.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

/** 一棵假的原始碼樹（沒有原生執行檔），加一支放在 `PATH` 上的假 `cargo`。 */
function tree(cargo: string | undefined): { root: string; env: NodeJS.ProcessEnv } {
  const root = temps.tempDir('serve-from-source-');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), '');
  mkdirSync(join(root, 'harness/native/sandbox-spawner'), { recursive: true });
  mkdirSync(join(root, 'harness/apps/harness/src'), { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (cargo !== undefined) {
    writeFileSync(join(bin, 'cargo'), `#!/bin/sh\n${cargo}\n`);
    chmodSync(join(bin, 'cargo'), 0o755);
  }
  return { root, env: { PATH: bin } };
}

const names = NATIVE_BINARIES.map(({ path }) => path.slice('native/'.length));
/** 假的 `cargo build`：把執行檔寫進 `dir`、照 `--message-format=json` 回報。只認 `build`。 */
const fakeCargo = (dir: string, built = names): string =>
  [
    '[ "$1" = build ] || exit 0',
    `/bin/mkdir -p ${dir}`,
    ...built.map(
      (name) =>
        `echo "${name}-in-${dir}" > "${dir}/${name}"; echo "{\\"reason\\":\\"compiler-artifact\\",\\"executable\\":\\"$PWD/${dir}/${name}\\"}"`,
    ),
  ].join('\n');
const fakeBuild = fakeCargo('target/debug');

describe('原始碼目錄的 serve', () => {
  it('原始碼樹沒有原生執行檔時，啟動指令先編譯，不退回 single', async () => {
    const { root, env } = tree(fakeBuild);
    const from = join(root, 'harness/apps/harness/src/process-launcher.ts');
    const start = vi.fn(async () => {
      // 起 serve 的那一刻，啟動器找得到監督行程。
      expect(findSupervisorBinary(from)).toBe(join(root, 'harness/native/nexus-supervisor'));
    });
    expect(findSupervisorBinary(from)).toBeUndefined();

    await serveFromSource([], start, { root, env });

    expect(start).toHaveBeenCalledOnce();
    for (const name of names) {
      expect(readFileSync(join(root, 'harness/native', name), 'utf8')).toBe(
        `${name}-in-target/debug\n`,
      );
    }
  });

  it('執行檔的位置照 cargo 回報的，不拿 target/debug 裡的舊檔', async () => {
    const { root, env } = tree(fakeCargo('target/some-triple/debug'));
    const stale = join(root, 'harness/native/sandbox-spawner/target/debug');
    mkdirSync(stale, { recursive: true });
    for (const name of names) writeFileSync(join(stale, name), 'stale');

    await serveFromSource([], async () => {}, { root, env });

    for (const name of names) {
      expect(readFileSync(join(root, 'harness/native', name), 'utf8')).toBe(
        `${name}-in-target/some-triple/debug\n`,
      );
    }
  });

  // 兩種換目錄的寫法，假 cargo 各照它的來源決定放哪。
  it.each([
    [
      'CARGO_BUILD_TARGET',
      'dir=target/$CARGO_BUILD_TARGET/debug',
      { CARGO_BUILD_TARGET: 'by-env' },
    ],
    [
      'cargo 設定檔的 build.target',
      'dir=target/$(/bin/sed -n \'s/^target = "\\(.*\\)"/\\1/p\' .cargo/config.toml)/debug',
      {},
    ],
  ])('%s 換了目錄也拿新編的那一份', async (how, where, extra) => {
    const { root, env } = tree([where, fakeCargo('$dir')].join('\n'));
    const crate = join(root, 'harness/native/sandbox-spawner');
    mkdirSync(join(crate, '.cargo'));
    writeFileSync(join(crate, '.cargo/config.toml'), '[build]\ntarget = "by-config"\n');

    await serveFromSource([], async () => {}, { root, env: { ...env, ...extra } });

    const expected = how === 'CARGO_BUILD_TARGET' ? 'by-env' : 'by-config';
    for (const name of names) {
      expect(readFileSync(join(root, 'harness/native', name), 'utf8')).toBe(
        `${name}-in-target/${expected}/debug\n`,
      );
    }
  });

  it('cargo 沒回報某一支：停下、指名它', async () => {
    const { root, env } = tree(fakeCargo('target/debug', names.slice(1)));
    const start = vi.fn(async () => {});
    await expect(serveFromSource([], start, { root, env })).rejects.toThrow(names[0]);
    expect(start).not.toHaveBeenCalled();
  });

  it('編完起的是出貨的 serveMain，不是行程內的入口', () => {
    const source = readFileSync(join(ROOT, 'harness/scripts/serve-from-source.ts'), 'utf8');
    expect(source).toContain('await serveMain();');
    expect(source).not.toContain('serve-in-process');
    expect(source).not.toContain('serveInProcessMain');
  });

  it('編譯失敗：停下、講原因與安裝方法，不起 serve', async () => {
    const { root, env } = tree('exit 101');
    const start = vi.fn(async () => {});
    await expect(serveFromSource([], start, { root, env })).rejects.toThrow(
      /原生執行檔編不起來（cargo build 結束碼 101.*rustup\.rs/u,
    );
    expect(start).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'harness/native/nexus-supervisor'))).toBe(false);
  });

  it('沒有 Rust：停下、講安裝方法，不起 serve', async () => {
    const { root, env } = tree(undefined);
    const start = vi.fn(async () => {});
    await expect(serveFromSource([], start, { root, env })).rejects.toThrow(
      /找不到 cargo.*rustup\.rs/u,
    );
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['--help', '--version'])('%s 不用編', async (flag) => {
    const { root, env } = tree(undefined);
    const start = vi.fn(async () => {});
    await serveFromSource([flag], start, { root, env });
    expect(start).toHaveBeenCalledOnce();
  });

  it('serve 與 serve:live 都走這支', () => {
    const { scripts } = JSON.parse(
      readFileSync(join(ROOT, 'harness/apps/harness/package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    for (const name of ['serve', 'serve:live']) {
      expect(scripts[name]).toContain('../../scripts/serve-from-source.ts');
    }
  });
});
