/**
 * 測試用的拿鎖：系統的 `perl` 繼承 fd 之後呼叫 `flock(2)`，是真的 kernel 鎖，結束碼同 spawner 的 `--flock` 與 `--funlock`。
 * 一般測試不編 Rust，Mac 上也沒有 spawner。真的 spawner 在 `kernel-file-lock.integration.test.ts`。
 *
 * @module
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

import type { spawnerFlock, TryLock } from './kernel-file-lock.js';

const PERL = 'perl';

const SCRIPT = `
use Fcntl qw(:flock);
my %operation = ('--flock' => LOCK_EX | LOCK_NB, '--funlock' => LOCK_UN);
my $operation = $operation{$ARGV[0]} // die "不認得的模式：$ARGV[0]";
open(my $f, '+<&=', 3) or do { print 0 + $!; exit 11 };
exit 0 if flock($f, $operation);
exit 10 if $!{EWOULDBLOCK};
print 0 + $!; exit 11;
`;

/**
 * 建一支測試用的 {@link TryLock}。`perl` 不在就拋：退到不鎖的話，測鎖的測試會在錯的地方紅。
 *
 * @param flock - 真的 `spawnerFlock`。由呼叫端傳：setup 在 `kernel-file-lock.js` 的 mock 裡呼叫這裡，這裡再 import 它會等到自己。
 */
export function perlFlock(flock: typeof spawnerFlock): TryLock {
  const probe = spawnSync(PERL, ['-e', 'exit 0']);
  if (probe.status !== 0) {
    throw new Error(`測試的鎖要系統的 perl：${probe.error?.message ?? String(probe.status)}`);
  }
  return flock(PERL, (binary, args, options) =>
    spawn(binary, ['-e', SCRIPT, '--', ...args], options),
  );
}

/**
 * 拿鎖的同時把鎖的 fd 交給一個活著的子行程（fork 之後、exec 之前的那段空窗的替身）。
 */
export function lockWithFdCopy(lock: TryLock): {
  readonly lock: TryLock;
  readonly children: readonly ReturnType<typeof spawn>[];
  readonly stop: () => Promise<void>;
} {
  const copies: ReturnType<typeof spawn>[] = [];
  return {
    lock: async (fd) => {
      const taken = await lock(fd);
      copies.push(spawn('cat', [], { stdio: ['pipe', 'ignore', 'ignore', fd] }));
      return taken;
    },
    children: copies,
    stop: async () => {
      for (const child of copies) {
        const exited = once(child, 'exit');
        child.stdin?.end();
        await exited;
      }
    },
  };
}

/** 第一次放鎖失敗（不送 `LOCK_UN`，關 fd 才放），之後照 `lock` 原本的做。 */
export function failFirstUnlock(lock: TryLock): TryLock {
  let failed = false;
  return async (fd) => {
    const unlock = await lock(fd);
    return async (held) => {
      if (failed) return unlock(held);
      failed = true;
      throw Object.assign(new Error('unlock boom'), { code: 'EIO' });
    };
  };
}
