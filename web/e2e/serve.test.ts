// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { e2eServeInvocation, SHIPPED_ENTRY, startE2eServeFrom } from './serve';

/**
 * e2e 的 serve 怎麼起：不起真的 serve、不開瀏覽器，只看組出來的參數、patch、要不要先建 home，與子行程怎麼被起。
 * `e2eServeInvocation` 的環境明確傳進去，不讀 `process.env`，跑測試的環境設了 `NEXUS_E2E_PROCESS_MODEL` 也不影響這裡。
 */

const TURNS = [{ content: '你好。' }];
const PATCH_PATH = '/tmp/x/script.patch.yml';
const SCRIPT_ROWS = `- id: cli-script
  config: {"turns":[{"content":"你好。"}]}
- id: agent-default-model
  config:
    provider: cli-script
`;
const SUPERVISOR = '/opt/nexus/native/nexus-supervisor';

function invoke(env: Record<string, string | undefined>, prepareHome = false, extraRows = '') {
  return e2eServeInvocation({ turns: TURNS, extraRows, prepareHome, patchPath: PATCH_PATH, env });
}

describe('e2eServeInvocation：沒設 NEXUS_E2E_PROCESS_MODEL', () => {
  it.each([
    ['沒設', {}],
    ['空字串', { NEXUS_E2E_PROCESS_MODEL: '' }],
    ['只給了監督行程', { NEXUS_SUPERVISOR_BIN: SUPERVISOR }],
  ])(
    '%s：起行程內的測試入口、不帶 --process-model，patch 只有腳本列，沒有 prepareHome 就不先建 home',
    (_name, env) => {
      const invocation = invoke(env);
      expect(invocation.args[0]).toMatch(/[/\\]lib[/\\]serve-in-process\.js$/u);
      expect(invocation.args.slice(1)).toEqual(['--port', '0', '--patch', PATCH_PATH]);
      expect(invocation.patch).toBe(SCRIPT_ROWS);
      expect(invocation.createHome).toBe(false);
    },
  );

  it('有 prepareHome 才先建 home；extraRows 接在腳本前面', () => {
    const extra = '- id: host-tools\n  config: {}\n';
    const invocation = invoke({}, true, extra);
    expect(invocation.createHome).toBe(true);
    expect(invocation.patch).toBe(`${extra}${SCRIPT_ROWS}`);
  });
});

describe('e2eServeInvocation：NEXUS_E2E_PROCESS_MODEL=per-thread', () => {
  const env = { NEXUS_E2E_PROCESS_MODEL: 'per-thread', NEXUS_SUPERVISOR_BIN: SUPERVISOR };

  it('加 --process-model per-thread、process-model 那一列帶監督行程的路徑、先建 home', () => {
    const invocation = invoke(env);
    expect(invocation.args.slice(1)).toEqual([
      '--port',
      '0',
      '--patch',
      PATCH_PATH,
      '--process-model',
      'per-thread',
    ]);
    expect(invocation.patch).toBe(`- id: process-model
  config:
    mode: per-thread
    supervisorBinary: "${SUPERVISOR}"
${SCRIPT_ROWS}`);
    expect(invocation.createHome).toBe(true);
  });

  it('extraRows 照樣接上', () => {
    const extra = '- id: host-tools\n  config: {}\n';
    expect(invoke(env, false, extra).patch).toContain(`${extra}${SCRIPT_ROWS}`);
  });

  it('沒給 NEXUS_SUPERVISOR_BIN：拋錯，講要設這個變數', () => {
    expect(() => invoke({ NEXUS_E2E_PROCESS_MODEL: 'per-thread' })).toThrow(
      /NEXUS_SUPERVISOR_BIN/u,
    );
    expect(() =>
      invoke({ NEXUS_E2E_PROCESS_MODEL: 'per-thread', NEXUS_SUPERVISOR_BIN: '' }),
    ).toThrow(/NEXUS_SUPERVISOR_BIN/u);
  });
});

describe('e2eServeInvocation：liveBaseUrl', () => {
  const live = (liveBaseUrl: string) =>
    e2eServeInvocation({
      turns: TURNS,
      extraRows: '',
      prepareHome: false,
      patchPath: PATCH_PATH,
      env: {},
      liveBaseUrl,
    });

  it('本機的假端點：加 --live，patch 只有 live-model 那一列，沒有腳本', () => {
    const { args, patch } = live('http://127.0.0.1:1234/v1');
    expect(args).toContain('--live');
    expect(patch).toContain('baseUrl: "http://127.0.0.1:1234/v1"');
    expect(patch).not.toContain('cli-script');
    expect(invoke({}).args).not.toContain('--live');
  });

  it('不是本機的一律拋，不會打到真的模型', () => {
    expect(() => live('https://integrate.api.nvidia.com/v1')).toThrow('只准打本機');
  });
});

describe('e2eServeInvocation：NEXUS_E2E_COMPOSITION', () => {
  const perThread = { NEXUS_E2E_PROCESS_MODEL: 'per-thread', NEXUS_SUPERVISOR_BIN: SUPERVISOR };

  it('1：process-model 那一列多寫 composition: true，參數同 per-thread', () => {
    const invocation = invoke({ ...perThread, NEXUS_E2E_COMPOSITION: '1' });
    expect(invocation.args).toEqual(invoke(perThread).args);
    expect(invocation.patch).toBe(`- id: process-model
  config:
    mode: per-thread
    supervisorBinary: "${SUPERVISOR}"
    composition: true
${SCRIPT_ROWS}`);
    expect(invocation.createHome).toBe(true);
  });

  it('空字串：同沒設，不寫 composition', () => {
    expect(invoke({ ...perThread, NEXUS_E2E_COMPOSITION: '' })).toEqual(invoke(perThread));
    expect(invoke(perThread).patch).not.toContain('composition');
  });

  it.each(['true', '0', ' 1'])('%s：拋錯，不悄悄關掉組合模式', (value) => {
    expect(() => invoke({ ...perThread, NEXUS_E2E_COMPOSITION: value })).toThrow(
      /NEXUS_E2E_COMPOSITION/u,
    );
  });

  it('沒設 per-thread 卻設 1：拋錯，不悄悄跑 single', () => {
    expect(() => invoke({ NEXUS_E2E_COMPOSITION: '1' })).toThrow(/NEXUS_E2E_PROCESS_MODEL/u);
  });
});

describe('e2eServeInvocation：NEXUS_E2E_AGENT_LOOP', () => {
  it.each([
    ['沒設', {}],
    ['空字串', { NEXUS_E2E_AGENT_LOOP: '' }],
  ])('%s：不加 --agent-loop', (_name, env) => {
    expect(invoke(env).args).not.toContain('--agent-loop');
  });

  it.each(['native', 'langgraph'])('%s：加 --agent-loop <值>，patch 不變', (loop) => {
    const invocation = invoke({ NEXUS_E2E_AGENT_LOOP: loop });
    expect(invocation.args.slice(1)).toEqual([
      '--port',
      '0',
      '--patch',
      PATCH_PATH,
      '--agent-loop',
      loop,
    ]);
    expect(invocation.patch).toBe(SCRIPT_ROWS);
  });

  it('跟 per-thread 一起設：--agent-loop 接在 --process-model 前面', () => {
    const invocation = invoke({
      NEXUS_E2E_AGENT_LOOP: 'native',
      NEXUS_E2E_PROCESS_MODEL: 'per-thread',
      NEXUS_SUPERVISOR_BIN: SUPERVISOR,
    });
    expect(invocation.args.slice(5)).toEqual([
      '--agent-loop',
      'native',
      '--process-model',
      'per-thread',
    ]);
  });

  it.each(['Native', 'cordis', ' native'])('%s：拋錯，不悄悄跑預設', (value) => {
    expect(() => invoke({ NEXUS_E2E_AGENT_LOOP: value })).toThrow(/NEXUS_E2E_AGENT_LOOP/u);
  });
});

describe('e2eServeInvocation：NEXUS_E2E_PROCESS_MODEL 是別的值', () => {
  it.each(['single', 'per_thread', 'PER-THREAD'])('%s：拋錯，不悄悄跑 single', (value) => {
    expect(() =>
      invoke({ NEXUS_E2E_PROCESS_MODEL: value, NEXUS_SUPERVISOR_BIN: SUPERVISOR }),
    ).toThrow(/NEXUS_E2E_PROCESS_MODEL/u);
  });
});

describe('子行程怎麼起', () => {
  it('帳號 CLI 與 serve 都用純 node 起、不載入 tsx，不繼承呼叫端環境', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexus-fake-entry-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const record = (name: string): string =>
      `import { writeFileSync } from 'node:fs';
       writeFileSync(${JSON.stringify(join(dir, name))}, JSON.stringify({ execArgv: process.execArgv, env: process.env }));`;
    const accountCli = join(dir, 'account.mjs');
    const serve = join(dir, 'serve.mjs');
    writeFileSync(accountCli, `${record('account.json')} process.stdin.resume();`);
    writeFileSync(
      serve,
      `${record('serve.json')}
       setTimeout(() => process.exit(99), 40_000);
       console.log('模型：假模型（ScriptedChatModel）\\nnexus-agent 在 http://127.0.0.1:1/');`,
    );
    vi.stubEnv('NEXUS_E2E_CALLER_ONLY', '1');
    onTestFinished(() => void vi.unstubAllEnvs());

    const server = await startE2eServeFrom(
      { ...SHIPPED_ENTRY, accountCli, serve, serveInProcess: serve },
      TURNS,
    );
    await server.close();

    for (const name of ['account.json', 'serve.json']) {
      const child = JSON.parse(readFileSync(join(dir, name), 'utf8')) as {
        execArgv: string[];
        env: Record<string, string>;
      };
      expect(child.execArgv, name).toEqual([]);
      // `__CF_USER_TEXT_ENCODING` 是 macOS 自己加的。
      const keys = Object.keys(child.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING');
      expect(keys.sort(), name).toEqual(['HOME', 'NEXUS_AGENT_HOME', 'PATH']);
    }
  }, 30_000);
});

describe('startE2eServeFrom 真的起哪一支', () => {
  it('出貨的兩支入口：per-thread 起 serve.js，沒設行程模型起 serve-in-process.js', () => {
    expect(SHIPPED_ENTRY.serve).toMatch(/[/\\]lib[/\\]serve\.js$/u);
    expect(SHIPPED_ENTRY.serveInProcess).toMatch(/[/\\]lib[/\\]serve-in-process\.js$/u);
  });

  it.each([
    ['', 'in-process'],
    ['per-thread', 'shipped'],
  ])(
    'NEXUS_E2E_PROCESS_MODEL=%j 起的是 %s',
    async (model, expected) => {
      const dir = mkdtempSync(join(tmpdir(), 'nexus-fake-entry-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const fake = (name: string, body: string): string => {
        const path = join(dir, `${name}.mjs`);
        writeFileSync(path, body);
        return path;
      };
      const record = (name: string): string =>
        fake(
          name,
          `import { writeFileSync } from 'node:fs';
         writeFileSync(${JSON.stringify(join(dir, 'ran'))}, ${JSON.stringify(name)});
         setTimeout(() => process.exit(99), 40_000);
         console.log('模型：假模型（ScriptedChatModel）\\nnexus-agent 在 http://127.0.0.1:1/');`,
        );
      vi.stubEnv('NEXUS_E2E_PROCESS_MODEL', model);
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', SUPERVISOR);
      vi.stubEnv('NEXUS_E2E_COMPOSITION', '');
      onTestFinished(() => void vi.unstubAllEnvs());
      const server = await startE2eServeFrom(
        {
          ...SHIPPED_ENTRY,
          accountCli: fake('account', 'process.stdin.resume();'),
          serve: record('shipped'),
          serveInProcess: record('in-process'),
        },
        TURNS,
      );
      await server.close();
      expect(readFileSync(join(dir, 'ran'), 'utf8')).toBe(expected);
    },
    30_000,
  );
});

describe('startE2eServeFrom 建哪些帳號', () => {
  it.each([
    ['沒說要第二個', undefined, ['e2e-user']],
    ['說了要', { otherAccount: true }, ['e2e-user', 'e2e-other']],
  ])(
    '%s',
    async (_name, accounts, created) => {
      const dir = mkdtempSync(join(tmpdir(), 'nexus-fake-accounts-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const log = join(dir, 'ids');
      const accountCli = join(dir, 'account.mjs');
      const serve = join(dir, 'serve.mjs');
      writeFileSync(
        accountCli,
        `import { appendFileSync } from 'node:fs';
         appendFileSync(${JSON.stringify(log)}, process.argv[process.argv.indexOf('--id') + 1] + '\\n');
         process.stdin.resume();`,
      );
      writeFileSync(
        serve,
        `setTimeout(() => process.exit(99), 40_000);
         console.log('模型：假模型（ScriptedChatModel）\\nnexus-agent 在 http://127.0.0.1:1/');`,
      );
      const entry = { ...SHIPPED_ENTRY, accountCli, serve, serveInProcess: serve };
      const server = await startE2eServeFrom(entry, TURNS, '', undefined, accounts);
      await server.close();

      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(created);
    },
    30_000,
  );
});
