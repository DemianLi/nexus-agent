/**
 * 原始碼目錄的啟動指令（`pnpm --filter @nexus/harness run serve`）：先編原生執行檔，編不起來或沒有 Rust 就停下。
 * `cargo` 換成 `PATH` 上的一支腳本，不真的編。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { serveFromSource } from '../../../scripts/serve-from-source.js';
import { NATIVE_BINARIES } from '../../../scripts/release/spawner.js';
import { ROOT } from '../../../scripts/workspace-packages.js';
import { findSupervisorBinary } from './process-launcher.js';
import { spawnServe, stopServe } from './spawn-serve.js';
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

  it('cargo 在 crate 目錄帶 --locked --workspace 跑；夾雜的非 JSON 行略過', async () => {
    const { root, env } = tree(
      ['echo "$PWD $*" > args.txt', 'echo "   Compiling noise"', fakeBuild].join('\n'),
    );
    await serveFromSource([], async () => {}, { root, env });
    const crate = join(root, 'harness/native/sandbox-spawner');
    const recorded = readFileSync(join(crate, 'args.txt'), 'utf8');
    expect(recorded).toContain(`${realpathSync(crate)} build --locked --workspace `);
  });

  it('換掉執行檔是另寫一份再改名：跑著的那一支不被覆寫（ETXTBSY）', async () => {
    const { root, env } = tree(fakeBuild);
    const running = join(root, 'harness/native', names[0]!);
    writeFileSync(running, 'old');
    const before = statSync(running).ino;
    await serveFromSource([], async () => {}, { root, env });
    expect(statSync(running).ino).not.toBe(before);
  });

  it('cargo 沒回報某一支：停下、指名它', async () => {
    const { root, env } = tree(fakeCargo('target/debug', names.slice(1)));
    const start = vi.fn(async () => {});
    await expect(serveFromSource([], start, { root, env })).rejects.toThrow(names[0]);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ['旗標 single', ['--process-model', 'single'], 'linux'],
    ['不支援的平台', [], 'win32'],
  ] as const)('%s：不先編，交給啟動器拒絕', async (_name, argv, platform) => {
    const { root, env } = tree(undefined);
    const start = vi.fn(async () => {});
    await serveFromSource(argv, start, { root, env, platform });
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([
    ['macOS', [], 'darwin'],
    ['旗標 per-thread', ['--process-model', 'per-thread'], 'linux'],
  ] as const)('%s：要先編', async (_name, argv, platform) => {
    const { root, env } = tree(fakeBuild);
    await serveFromSource(argv, async () => {}, { root, env, platform });
    expect(existsSync(join(root, 'harness/native', names[0]!))).toBe(true);
  });

  it('--process-model=single（等號寫法）：不先編', async () => {
    const { root, env } = tree(undefined);
    const start = vi.fn(async () => {});
    await serveFromSource(['--process-model=single'], start, { root, env, platform: 'linux' });
    expect(start).toHaveBeenCalledOnce();
  });

  it('其他平台（freebsd）也不先編', async () => {
    const { root, env } = tree(undefined);
    await expect(
      serveFromSource([], async () => {}, { root, env, platform: 'freebsd' }),
    ).resolves.toBeUndefined();
  });

  it('cargo 被訊號殺掉：當失敗', async () => {
    const { root, env } = tree(`${fakeBuild}\nkill -9 $$`);
    const start = vi.fn(async () => {});
    await expect(serveFromSource([], start, { root, env })).rejects.toThrow('編不起來');
    expect(start).not.toHaveBeenCalled();
  });

  it('cargo 的輸出超過 1 MiB 也收得完', async () => {
    const { root, env } = tree(
      [
        "/bin/dd if=/dev/zero bs=1048576 count=2 2>/dev/null | /usr/bin/tr '\\0' x",
        'echo',
        fakeBuild,
      ].join('\n'),
    );
    await serveFromSource([], async () => {}, { root, env });
    expect(existsSync(join(root, 'harness/native', names[0]!))).toBe(true);
  });

  it('lib 的訊息帶 executable: null：略過', async () => {
    const { root, env } = tree(
      [`echo '{"reason":"compiler-artifact","executable":null}'`, fakeBuild].join('\n'),
    );
    await serveFromSource([], async () => {}, { root, env });
    expect(existsSync(join(root, 'harness/native', names[0]!))).toBe(true);
  });

  /** 經看守程式跑真的啟動腳本，`PATH` 上只有假 cargo（或什麼都沒有）。 */
  async function runScript(cargo: string | undefined, argv: readonly string[]) {
    const { root } = tree(cargo);
    const child = spawnServe(
      ['--import', 'tsx', join(ROOT, 'harness/scripts/serve-from-source.ts'), ...argv],
      {
        cwd: join(ROOT, 'harness/apps/harness'),
        env: {
          ...process.env,
          PATH: join(root, 'bin'),
          TSX_TSCONFIG_PATH: join(ROOT, 'tsconfig.runtime.json'),
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const timer = setTimeout(() => void stopServe(child), 30_000);
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    return { code, stdout, stderr };
  }

  it('啟動指令帶 --help：參數傳得到，不編就印用法', async () => {
    const run = await runScript(undefined, ['--help']);
    expect(run.stdout + run.stderr).toContain('用法：');
    expect(run.code).toBe(0);
  }, 45_000);

  it('編譯器自己的錯印在終端機上', async () => {
    const run = await runScript('echo "error[E0000]: 假的編譯錯" >&2; exit 101', ['--port', '0']);
    expect(run.stderr).toContain('error[E0000]: 假的編譯錯');
  }, 45_000);

  it('啟動指令本身先編：編不起來就以 1 結束，不起 serve', async () => {
    // 假 cargo 一定失敗，所以不會寫進真的原始碼樹。
    const { root } = tree('exit 101');
    const child = spawnServe(
      ['--import', 'tsx', join(ROOT, 'harness/scripts/serve-from-source.ts'), '--port', '0'],
      {
        cwd: join(ROOT, 'harness/apps/harness'),
        env: {
          ...process.env,
          PATH: join(root, 'bin'),
          TSX_TSCONFIG_PATH: join(ROOT, 'tsconfig.runtime.json'),
        },
      },
    );
    let output = '';
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    const timer = setTimeout(() => void stopServe(child), 30_000);
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    expect(output).toContain('原生執行檔編不起來');
    expect(code).toBe(1);
  }, 45_000);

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
