/**
 * 取不到沙箱模式時一律拒絕（#3538）：`sandboxMode` 服務沒有這條 thread 時，fence 讀的來源、授權帳本與兩條委派入口都拋，
 * 背景委派被拒、不派出子代理；有圍堵而那一列沒提供服務時，組裝當場拒絕。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SANDBOX_MODE_SERVICE } from '@nexus/fs';
import type { SandboxModeHandle } from '@nexus/fs';
import { SandboxModeController } from '@nexus/plugin-sandbox-policy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { shippedPlugins } from './fixtures.js';
import { createSandboxModeAccess, SandboxModeUnavailableError } from './sandbox-mode-access.js';
import type { SandboxModeLookup } from './sandbox-mode-access.js';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 服務在，但答的是 `handle`。 */
const serving = (handle: SandboxModeHandle | undefined): SandboxModeLookup => ({
  get: () => ({ forThread: () => handle }),
});

describe.each([
  ['還沒接上服務查詢', undefined],
  ['服務不在（那一列沒起來）', { get: () => undefined }],
  ['服務沒有這條 thread', serving(undefined)],
] as const)('%s', (_label, lookup) => {
  it('來源、帳本與兩條委派入口都拋，被包住的本體一次都沒跑', () => {
    const access = createSandboxModeAccess();
    if (lookup !== undefined) access.bind(lookup);
    const run = vi.fn();
    expect(access.find()).toBeUndefined();
    expect(() => access.source()).toThrow(SandboxModeUnavailableError);
    expect(() => access.grants.peekGrant()).toThrow(SandboxModeUnavailableError);
    expect(() => access.grants.escalationHint).toThrow(SandboxModeUnavailableError);
    expect(() => access.delegation.delegate(run)).toThrow(SandboxModeUnavailableError);
    expect(() => access.delegation.delegateFromLog({ events: [], sessionId: 'x' }, run)).toThrow(
      SandboxModeUnavailableError,
    );
    expect(run).not.toHaveBeenCalled();
  });
});

it('每次都重新取：服務換了一份，下一次呼叫讀到新的', () => {
  const access = createSandboxModeAccess();
  access.bind(serving(new SandboxModeController('read-only')));
  expect(access.source()).toBe('read-only');
  access.bind(serving(new SandboxModeController('workspace-write')));
  expect(access.source()).toBe('workspace-write');
  access.bind(serving(undefined));
  expect(() => access.source()).toThrow(SandboxModeUnavailableError);
});

it('有 --workspace 而 sandbox-policy 那一列沒提供服務：組裝拒絕，啟動試組放行', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'nexus-mode-missing-'));
  temporary.push(workspace);
  const plugins = (await shippedPlugins()).map((entry) =>
    entry.id === 'sandbox-policy'
      ? { id: entry.id, plugin: { name: 'sandbox-policy', apply: () => {} } }
      : entry,
  );
  await expect(createCliAgent({ live: false, workspace }, plugins, workspace)).rejects.toThrow(
    `${SANDBOX_MODE_SERVICE} 服務沒有這條 thread`,
  );
  // 啟動試組（`kernelRowsPending`）時內核的列還沒起來：同一份清單照樣組得起來。
  const trial = await createCliAgent({ live: false, workspace }, plugins, workspace, {
    kernelRowsPending: true,
  });
  await trial.dispose();
});
