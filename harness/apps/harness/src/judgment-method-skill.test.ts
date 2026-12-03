import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { scriptedPatchText } from './scripted-serve.js';
import { closedSessionEvents, sessionsUnder } from './session-files.fixture.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';

const SHIPPED = fileURLToPath(
  new URL('../../../packages/nexus-plugin-system-prompt/skills/judgment-method', import.meta.url),
);
const PATH = '/shared/skills/judgment-method/SKILL.md';
const BODY_LINE = 'Inversion: what would make the outcome worst?';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  return dir;
}

async function turn(deploy: boolean): Promise<{ system: string; read: string }> {
  const workspace = scratch('nexus-judgment-ws-');
  if (deploy) {
    mkdirSync(join(workspace, 'skills'));
    cpSync(SHIPPED, join(workspace, 'skills', 'judgment-method'), { recursive: true });
  }
  const home = scratch('nexus-judgment-home-');
  const patch = join(home, 'scripted.patch.yml');
  writeFileSync(
    patch,
    scriptedPatchText([
      { content: '', toolCalls: [{ name: 'read_file', args: { file_path: PATH } }] },
      { content: '好。' },
    ]),
    { mode: 0o600 },
  );
  const running = (await runServe({
    argv: ['--port', '0', '--workspace', workspace, '--patch', patch],
    log: () => {},
    env: { [HARNESS_HOME_ENV]: home },
  })) as RunningServe;
  try {
    const client = await serveClient(running);
    const down = await client.openEvents('t');
    await client.runStart('t', '診斷一下。');
    await foldTurn(down);
    await down.return?.(undefined);
  } finally {
    await running.close();
  }
  const events: { type: string; data: unknown }[] = [];
  for (const session of await sessionsUnder(join(home, 'sessions'))) {
    for (const event of await closedSessionEvents(session)) {
      events.push({ type: event.type, data: event.data });
    }
  }
  const of = (type: string): string =>
    JSON.stringify(events.filter((event) => event.type === type).map((event) => event.data));
  return { system: of('request/system'), read: of('tool/result') };
}

describe('judgment-method skill', () => {
  it('清單只列名稱、說明與路徑；正文要讀了才進對話', async () => {
    const { system, read } = await turn(true);
    expect(system).toContain('**judgment-method**: Four-phase method');
    expect(system).toContain(PATH);
    expect(system).not.toContain(BODY_LINE);
    expect(read).toContain(BODY_LINE);
  }, 90000);

  it('工作區沒放：清單上沒有它，也讀不到', async () => {
    const { system, read } = await turn(false);
    expect(system).not.toContain('judgment-method');
    expect(read).not.toContain(BODY_LINE);
  }, 90000);
});
