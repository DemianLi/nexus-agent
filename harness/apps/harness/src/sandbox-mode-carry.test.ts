/**
 * 沙箱模式的三件事在 CLI 與 serve 兩個入口的樣子（#3538）：`--sandbox` 的起始值、對話中 `/permission` 切換、續接回來的值。
 * 斷言的是日誌上的 `sandbox/mode` 序列與 `/permission` 報的那一格。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import type { SessionEvent } from '@nexus/core';
import { PERMISSION_COMMAND_NAME } from '@nexus/permission-presets';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from './cli.js';
import { serveClient } from './fixtures.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { sessionEventsOf, sessionsUnder } from './session-files.fixture.js';

let workspace: string;
let home: string;
let running: RunningServe | undefined;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'nexus-mode-ws-'));
  home = mkdtempSync(join(tmpdir(), 'nexus-mode-home-'));
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  rmSync(workspace, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const modes = (events: readonly SessionEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'sandbox/mode' ? [event.data.mode] : []));

async function cli(argv: readonly string[], lines: string): Promise<string> {
  const out: string[] = [];
  const input = new PassThrough();
  input.end(lines);
  await runCli({
    argv,
    input,
    output: new PassThrough(),
    printer: { log: (line) => void out.push(line), error: (line) => void out.push(line) },
  });
  return out.join('\n');
}

describe('CLI', () => {
  it('--sandbox 起始、/permission 切換、--resume 續接：日誌上的序列與 /permission 報的值', async () => {
    const started = await cli(
      ['--workspace', workspace, '--session-log', home, '--sandbox', 'read-only'],
      `/${PERMISSION_COMMAND_NAME}\n/${PERMISSION_COMMAND_NAME} workspace-write\n` +
        `/${PERMISSION_COMMAND_NAME} read-only\n/exit\n`,
    );
    expect(started).toContain('目前的權限組合：read-only');
    const runs = await readdir(home);
    expect(runs).toHaveLength(1);
    const runDir = join(home, runs[0]!);
    expect(modes(await sessionEventsOf(runDir, 'cli'))).toEqual([
      'read-only',
      'workspace-write',
      'read-only',
    ]);

    const resumed = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/exit\n`,
    );
    expect(resumed).toContain('目前的權限組合：read-only');
    expect(modes(await sessionEventsOf(runDir, 'cli'))).toEqual([
      'read-only',
      'workspace-write',
      'read-only',
      'read-only',
    ]);
  }, 60_000);
});

describe('serve', () => {
  async function serve(): Promise<RunningServe> {
    const server = (await runServe({
      argv: [
        '--port',
        '0',
        '--session-log',
        home,
        '--workspace',
        workspace,
        '--sandbox',
        'read-only',
      ],
      log: () => undefined,
      env: {},
      workspaceRootOf: () => workspace,
    })) as RunningServe;
    running = server;
    return server;
  }

  async function logged(): Promise<string[]> {
    const sessions = await sessionsUnder(home);
    const thread = sessions.filter((session) => session.id === 't');
    expect(thread).toHaveLength(1);
    return modes(await sessionEventsOf(thread[0]!.directory, 't'));
  }

  const current = (mode: string) => ({
    kind: 'success',
    text: expect.stringContaining(`目前的權限組合：${mode}`),
  });

  it('--sandbox 起始、/permission 切換、重啟續接蓋過 --sandbox', async () => {
    const first = await serveClient(await serve());
    expect(await first.slashRun('t', `/${PERMISSION_COMMAND_NAME}`)).toMatchObject(
      current('read-only'),
    );
    await first.slashRun('t', `/${PERMISSION_COMMAND_NAME} workspace-write`);
    await running!.close();
    expect(await logged()).toEqual(['read-only', 'workspace-write']);

    const second = await serveClient(await serve());
    expect(await second.slashRun('t', `/${PERMISSION_COMMAND_NAME}`)).toMatchObject(
      current('workspace-write'),
    );
    await running!.close();
    running = undefined;
    expect(await logged()).toEqual(['read-only', 'workspace-write', 'workspace-write']);
  }, 60_000);
});
