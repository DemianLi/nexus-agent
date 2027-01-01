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
const fakeBuild = `/bin/mkdir -p target/debug; for name in ${names.join(' ')}; do echo built > target/debug/$name; done`;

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
      expect(readFileSync(join(root, 'harness/native', name), 'utf8')).toBe('built\n');
    }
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
