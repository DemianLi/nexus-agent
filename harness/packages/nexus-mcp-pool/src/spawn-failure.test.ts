import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

const FIXTURE = fileURLToPath(new URL('./spawn-failure.fixture.ts', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-spawn-'));
const noExec = join(dir, 'no-exec');
writeFileSync(noExec, '#!/bin/sh\n', { mode: 0o600 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('stdio 的 command 起不來', () => {
  it.each([
    ['command 不存在', [join(dir, 'not-there')]],
    ['command 沒有執行權限', [noExec]],
    ['cwd 不存在', ['/bin/sh', join(dir, 'no-such-cwd')]],
  ])('%s：呼叫端收得到錯誤，行程不提早結束', async (_name, args) => {
    // 行程在等待中被事件迴圈丟下時結束碼非 0，`execFile` 會拒絕。
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', FIXTURE, ...args],
      { cwd: PACKAGE_DIR, timeout: 25_000 },
    );
    expect(stdout).toContain('Failed to connect to stdio server "crm"');
  });
});
