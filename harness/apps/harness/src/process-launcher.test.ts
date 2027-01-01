import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_PERSISTENCE_WINDOW_MS } from '@nexus/core';

import {
  conversationWriteRoots,
  sharedWriteRoot,
  RECORD_APPROVALS_ARG,
  takeFrontArgv,
  childExecArgv,
  findSupervisorBinary,
  HOST_PLUGINS_FILE,
  isPrintOnly,
  launchProcessModel,
  rowProblem,
  modelRequestLimit,
  pdeathsigHazards,
  processModelSetting,
  SERVE_FLAG_TAKES_VALUE,
  resolveProcessModel,
  splitServeArgv,
  supervisorLaunch,
  supervisorThreadCapacity,
  type PdeathsigProbe,
  DEV_ONLY_NOTICE,
} from './process-launcher.js';
import { parseServeArgs } from './serve-run.js';
import { writeMcpApprovalFile } from './host-mcp-servers.js';
import { KERNEL_TREE_FILE, kernelTreeDocument } from './kernel-tree.js';
import { composeDefaultEntries } from './plugin-config.js';
import { spawnServe, stopServe } from './spawn-serve.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { PROCESS_MODEL_ENTRY_NAME } from './settings/process-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

async function patchFile(content: string): Promise<string> {
  const dir = temps.tempDir('process-launcher-');
  const path = join(dir, 'patch.yml');
  await writeFile(path, content);
  return path;
}

const LAUNCH_INPUT = {
  supervisor: '/opt/nexus/native/nexus-supervisor',
  home: '/h',
  execPath: '/usr/bin/node',
  execArgv: [],
  frontEntry: '/front.js',
  conversationEntry: '/conversation.js',
  serveArgv: [],
} as const;
const HOST_BINARY = '/opt/nexus/native/nexus-host';

// 整檔攔下 `execve`：判斷被拿掉時要紅在斷言，不能把測試行程換成監督行程（自己要看 argv 的測試會再蓋一層）。
const realExecve = (process as { execve?: unknown }).execve;
beforeEach(() => {
  (process as { execve?: unknown }).execve = () => {
    throw new Error('測試裡不該起監督行程');
  };
});
afterEach(() => {
  (process as { execve?: unknown }).execve = realExecve;
});

describe('splitServeArgv', () => {
  it('前台拿 --process-model 以外的全部，對話行程只拿組裝要的', () => {
    const argv = [
      '--port',
      '0',
      '--process-model',
      'per-thread',
      '--agent-loop',
      'langgraph',
      '--live',
      '--patch=/a.yml',
      '--patch',
      '/b.yml',
      '--workspace',
      '/w',
      '--trusted-host',
      'nexus.example',
    ];
    expect(splitServeArgv(argv)).toEqual({
      front: [
        '--port',
        '0',
        '--agent-loop',
        'langgraph',
        '--live',
        '--patch=/a.yml',
        '--patch',
        '/b.yml',
        '--workspace',
        '/w',
        '--trusted-host',
        'nexus.example',
      ],
      conversation: [
        '--agent-loop',
        'langgraph',
        '--live',
        '--patch=/a.yml',
        '--patch',
        '/b.yml',
        '--workspace',
        '/w',
      ],
    });
  });
});

describe('SERVE_FLAG_TAKES_VALUE', () => {
  it('跟 serve-run.ts 的 parseServeArgs 同一張表：旗標一樣多、收不收值一樣', () => {
    const source = readFileSync(join(import.meta.dirname, 'serve-run.ts'), 'utf8');
    const block = /export function parseServeArgs[\s\S]*?options: \{([\s\S]*?)\n {6}\},/u.exec(
      source,
    )?.[1];
    expect(block).toBeDefined();
    const table: Record<string, boolean> = {};
    for (const match of block!.matchAll(/^\s+'?([\w-]+)'?: \{ type: '(string|boolean)'/gmu)) {
      table[match[1]!] = match[2] === 'string';
    }
    expect(table).toEqual(SERVE_FLAG_TAKES_VALUE);
  });
});

describe('isPrintOnly', () => {
  it('用法、版本、印設定都是只印東西', () => {
    expect(isPrintOnly(['--help'])).toBe(true);
    expect(isPrintOnly(['--version'])).toBe(true);
    expect(isPrintOnly(['--dump-default-config'])).toBe(true);
    expect(isPrintOnly(['--port', '0'])).toBe(false);
  });
});

describe('supervisorLaunch', () => {
  it('前台與對話行程都是 node 帶著 execArgv 起入口，旗標各分各的', () => {
    const launch = supervisorLaunch({
      supervisor: '/opt/nexus/native/nexus-supervisor',
      home: '/home/u/.nexus',
      execPath: '/usr/bin/node',
      execArgv: ['--import', 'tsx'],
      frontEntry: '/opt/nexus/front-process.js',
      conversationEntry: '/opt/nexus/conversation-process.js',
      serveArgv: ['--port', '8080', '--live', '--process-model', 'per-thread'],
      idleMs: 60_000,
    });
    expect(launch).toEqual({
      file: '/opt/nexus/native/nexus-supervisor',
      args: [
        '--run-dir',
        '/home/u/.nexus/run',
        '--audit',
        '/home/u/.nexus/supervisor-audit.jsonl',
        '--idle-ms',
        '60000',
        '--front',
        '/usr/bin/node',
        '--front-arg',
        '--import',
        '--front-arg',
        'tsx',
        '--front-arg',
        '/opt/nexus/front-process.js',
        '--front-arg',
        '--port',
        '--front-arg',
        '8080',
        '--front-arg',
        '--live',
        '--conversation',
        '/usr/bin/node',
        '--conversation-arg',
        '--import',
        '--conversation-arg',
        'tsx',
        '--conversation-arg',
        '/opt/nexus/conversation-process.js',
        '--conversation-arg',
        '--live',
      ],
    });
  });
});

describe('supervisorLaunch 的 startTimeoutMs', () => {
  const input = LAUNCH_INPUT;

  it('沒給就不傳旗標，給了（含 0）原樣傳', () => {
    expect(supervisorLaunch(input).args).not.toContain('--start-timeout-ms');
    expect(supervisorLaunch({ ...input, startTimeoutMs: 45_000 }).args).toEqual(
      expect.arrayContaining(['--start-timeout-ms', '45000']),
    );
    const args = supervisorLaunch({ ...input, startTimeoutMs: 0 }).args;
    expect(
      args.slice(args.indexOf('--start-timeout-ms'), args.indexOf('--start-timeout-ms') + 2),
    ).toEqual(['--start-timeout-ms', '0']);
  });
});

describe('supervisorLaunch 的容量、預熱池與只讀閒置時間（#4286）', () => {
  it('supervisorThreadCapacity：清單沒有落盤那一列不拋、不照時間收；那一列沒寫 config 照出廠值落盤、照時間收', () => {
    expect(supervisorThreadCapacity([])).toEqual({ idleMs: 0 });
    expect(
      supervisorThreadCapacity([
        { name: '#settings/thread-capacity', config: { maxProcesses: 3 } },
      ]),
    ).toEqual({ idleMs: 0, capacity: 3 });
    expect(
      supervisorThreadCapacity([
        { name: '@nexus/core/session-persistence' },
        { name: '#settings/thread-capacity', config: { idleEvictAfterMs: 60_000 } },
      ]),
    ).toEqual({ idleMs: 60_000 });
  });

  it('沒給就不傳旗標，給了（含 0）原樣傳', () => {
    const plain = supervisorLaunch(LAUNCH_INPUT).args;
    for (const flag of ['--capacity', '--warm', '--read-only-idle-ms']) {
      expect(plain).not.toContain(flag);
    }
    const args = supervisorLaunch({
      ...LAUNCH_INPUT,
      capacity: 2,
      warm: 0,
      readOnlyIdleMs: 0,
    }).args;
    const pair = (flag: string) => args.slice(args.indexOf(flag), args.indexOf(flag) + 2);
    expect(pair('--capacity')).toEqual(['--capacity', '2']);
    expect(pair('--warm')).toEqual(['--warm', '0']);
    expect(pair('--read-only-idle-ms')).toEqual(['--read-only-idle-ms', '0']);
    expect(args.indexOf('--read-only-idle-ms')).toBeLessThan(args.indexOf('--front'));
  });
});

describe('childExecArgv', () => {
  it('supervisorLaunch：前台照原樣帶 inspector 旗標，對話行程不帶', () => {
    const { args } = supervisorLaunch({
      ...LAUNCH_INPUT,
      execArgv: ['--inspect=9229', '--import', 'tsx'],
    });
    const values = (flag: string) => args.filter((_, index) => args[index - 1] === flag);
    expect(values('--front-arg')).toEqual(['--inspect=9229', '--import', 'tsx', '/front.js']);
    expect(values('--conversation-arg')).toEqual(['--import', 'tsx', '/conversation.js']);
  });

  it('拿掉 inspector 的旗標（連分開寫的值），其餘照原樣', () => {
    expect(
      childExecArgv([
        '--import',
        'tsx',
        '--inspect',
        '--inspect-brk=0.0.0.0:9230',
        '--inspect-wait',
        '--inspect-port',
        '9231',
        '--debug-port=9232',
        '--inspect-publish-uid=http',
        '--max-old-space-size=4096',
      ]),
    ).toEqual(['--import', 'tsx', '--max-old-space-size=4096']);
  });
});

describe('pdeathsigHazards', () => {
  const probe = (overrides: Partial<PdeathsigProbe>): PdeathsigProbe => ({
    modeOf: () => 0o100755,
    selfStatus: () => 'CapPrm:\t0000000000000000\n',
    uid: 1000,
    ...overrides,
  });

  it('一般的執行檔、沒有 capability：沒有', () => {
    expect(pdeathsigHazards([{ label: 'node', path: '/usr/bin/node' }], probe({}))).toEqual([]);
  });

  it('setuid、setgid 都報', () => {
    const hazards = pdeathsigHazards(
      [
        { label: 'node', path: '/usr/bin/node' },
        { label: '監督行程', path: '/opt/s' },
      ],
      probe({ modeOf: (path) => (path === '/opt/s' ? 0o106755 : 0o100755) }),
    );
    expect(hazards).toEqual(['監督行程 /opt/s 帶 setuid 位元', '監督行程 /opt/s 帶 setgid 位元']);
  });

  it('非 root 帶著 permitted capability 要報；root 不報', () => {
    const status = () => 'CapPrm:\t0000000000000400\n';
    expect(pdeathsigHazards([], probe({ selfStatus: status }))).toHaveLength(1);
    expect(pdeathsigHazards([], probe({ selfStatus: status, uid: 0 }))).toEqual([]);
  });

  it('讀不到 /proc/self/status 不報', () => {
    expect(pdeathsigHazards([], probe({ selfStatus: () => undefined }))).toEqual([]);
  });
});

describe('processModelSetting', () => {
  it('沒有那一列或關掉了，回 schema 的預設', () => {
    expect(processModelSetting([])).toEqual({ mode: 'per-thread', composition: false });
    expect(
      processModelSetting([
        { name: PROCESS_MODEL_ENTRY_NAME, disabled: true, config: { mode: 'per-thread' } },
      ] as never),
    ).toEqual({ mode: 'per-thread', composition: false });
  });

  it('寫壞了就拋', () => {
    expect(() =>
      processModelSetting([
        { name: PROCESS_MODEL_ENTRY_NAME, config: { mode: 'forked' } },
      ] as never),
    ).toThrow(PROCESS_MODEL_ENTRY_NAME);
  });
});

describe('modelRequestLimit', () => {
  it('出貨清單上 live-model 那一列寫了上限：讀得到（照那一列的模組名找，模組名改了這裡會紅）', () => {
    const entries = composeDefaultEntries().map((entry) =>
      entry.id === 'live-model'
        ? { ...entry, config: { ...entry.config, maxConcurrentRequests: 3, maxWaitMs: 1500 } }
        : entry,
    );
    expect(modelRequestLimit(entries)).toEqual({ limit: 3, waitMs: 1500 });
  });

  it('沒寫上限是 undefined', () => {
    expect(modelRequestLimit(composeDefaultEntries())).toBeUndefined();
  });
});

describe('supervisorLaunch 的 modelRequests', () => {
  it('沒給就不傳旗標（出廠不限），給了傳上限與排隊上限', () => {
    const plain = supervisorLaunch(LAUNCH_INPUT).args;
    expect(plain).not.toContain('--model-requests');
    expect(plain).not.toContain('--model-request-wait-ms');
    const args = supervisorLaunch({
      ...LAUNCH_INPUT,
      modelRequests: { limit: 8, waitMs: 60_000 },
    }).args;
    const at = args.indexOf('--model-requests');
    expect(args.slice(at, at + 4)).toEqual([
      '--model-requests',
      '8',
      '--model-request-wait-ms',
      '60000',
    ]);
    expect(at).toBeLessThan(args.indexOf('--front'));
  });
});

describe('resolveProcessModel', () => {
  const base = { env: { NEXUS_AGENT_HOME: '/nonexistent-home' }, platform: 'linux' as const };

  it('出貨清單在 Linux 是 per-thread 加組合模式', () => {
    expect(resolveProcessModel({ ...base, argv: [], flag: undefined })).toMatchObject({
      mode: 'per-thread',
      composition: true,
    });
  });

  it('macOS 沒給旗標、出貨列：走單一組合行程加宿主，講一行開發用、不能部署、指向 Docker 映像', () => {
    const lines: string[] = [];
    expect(
      resolveProcessModel({
        ...base,
        platform: 'darwin',
        argv: [],
        flag: undefined,
        warn: (line) => void lines.push(line),
      }),
    ).toStrictEqual({ mode: 'composition' });
    expect(lines).toEqual([DEV_ONLY_NOTICE]);
    for (const word of [
      '開發',
      '不能拿來部署',
      'Docker',
      '不經 Cordis',
      '沒有每條對話的行程隔離',
    ]) {
      expect(lines[0]).toContain(word);
    }
  });

  it('macOS：設定列寫的 supervisorBinary 帶過去，組合行程照它旁邊找', async () => {
    const patch = await patchFile(
      '- id: process-model\n  config:\n    mode: per-thread\n    composition: true\n    supervisorBinary: /opt/x/nexus-supervisor\n',
    );
    expect(
      resolveProcessModel({
        ...base,
        platform: 'darwin',
        argv: ['--patch', patch],
        flag: undefined,
      }),
    ).toEqual({ mode: 'composition', supervisorBinary: '/opt/x/nexus-supervisor' });
    expect(
      launchProcessModel({
        ...base,
        platform: 'darwin',
        argv: ['--patch', patch],
        flag: undefined,
      }),
    ).toStrictEqual({ mode: 'composition', supervisorBinary: '/opt/x/nexus-supervisor' });
  });

  it('macOS 沒給旗標：per-thread 而 composition 關著、或 process-model 那一列寫壞了，都拋', async () => {
    const plain = await patchFile('- id: process-model\n  config:\n    mode: per-thread\n');
    expect(() =>
      resolveProcessModel({
        ...base,
        platform: 'darwin',
        argv: ['--patch', plain],
        flag: undefined,
      }),
    ).toThrow('composition 關著');
    const broken = await patchFile('- id: process-model\n  config:\n    mode: bogus\n');
    expect(() =>
      resolveProcessModel({
        ...base,
        platform: 'darwin',
        argv: ['--patch', broken],
        flag: undefined,
      }),
    ).toThrow(PROCESS_MODEL_ENTRY_NAME);
    expect(() =>
      resolveProcessModel({
        ...base,
        platform: 'darwin',
        argv: ['--patch', broken],
        flag: 'single',
      }),
    ).toThrow('已經沒有 single');
  });

  it.each(['win32', 'freebsd'] as const)(
    '%s 沒給旗標就拋，點名平台、原因與 Docker 映像；設定列寫 single 或寫壞了也拋',
    async (platform) => {
      const single = await patchFile('- id: process-model\n  config:\n    mode: single\n');
      const broken = await patchFile('- id: process-model\n  config:\n    mode: bogus\n');
      for (const argv of [[], ['--patch', single], ['--patch', broken]]) {
        let thrown: unknown;
        try {
          resolveProcessModel({ ...base, platform, argv, flag: undefined });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        for (const word of [platform, '只在 Linux', 'Docker 映像', 'docs/operations/docker.md']) {
          expect(message).toContain(word);
        }
      }
      expect(() => resolveProcessModel({ ...base, platform, argv: [], flag: 'single' })).toThrow(
        '已經沒有 single',
      );
    },
  );

  it('launchProcessModel：macOS 出貨列回組合路徑的描述，不換成監督行程', () => {
    expect(
      launchProcessModel({ ...base, platform: 'darwin', argv: [], flag: undefined }),
    ).toStrictEqual({ mode: 'composition' });
  });

  it('旗標 per-thread 照走；旗標 single 一律拒', async () => {
    const patch = await patchFile('- id: process-model\n  config:\n    mode: per-thread\n');
    const argv = ['--patch', patch];
    expect(resolveProcessModel({ ...base, argv, flag: undefined }).mode).toBe('per-thread');
    expect(() => resolveProcessModel({ ...base, argv, flag: 'single' })).toThrow('已經沒有 single');
  });

  it('per-thread 把 thread-capacity 的閒置逐出時間交給監督行程', async () => {
    const patch = await patchFile(
      '- id: thread-capacity\n  config:\n    maxThreads: 3\n    idleEvictAfterMs: 60000\n',
    );
    const argv = ['--patch', patch];
    expect(resolveProcessModel({ ...base, argv, flag: 'per-thread' })).toEqual({
      mode: 'per-thread',
      idleMs: 60_000,
      composition: true,
    });
    expect(() => resolveProcessModel({ ...base, argv, flag: 'single' })).toThrow('已經沒有 single');
  });

  it('per-thread 把 live-model 的模型請求並行上限交給監督行程；沒設、寫壞了都沒有', async () => {
    const patch = await patchFile(
      '- id: live-model\n  config:\n    maxConcurrentRequests: 4\n    maxWaitMs: 1500\n',
    );
    const argv = ['--patch', patch];
    expect(resolveProcessModel({ ...base, argv, flag: 'per-thread' }).modelRequests).toEqual({
      limit: 4,
      waitMs: 1500,
    });
    expect(() => resolveProcessModel({ ...base, argv, flag: 'single' })).toThrow('已經沒有 single');
    const waitDefault = await patchFile(
      '- id: live-model\n  config:\n    maxConcurrentRequests: 2\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', waitDefault], flag: 'per-thread' })
        .modelRequests,
    ).toEqual({ limit: 2, waitMs: 60_000 });
    expect(resolveProcessModel({ ...base, argv: [], flag: 'per-thread' })).not.toHaveProperty(
      'modelRequests',
    );
    const broken = await patchFile('- id: live-model\n  config:\n    maxConcurrentRequests: 0\n');
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', broken], flag: 'per-thread' }),
    ).not.toHaveProperty('modelRequests');
  });

  it('process-model 的 startTimeoutMs 只在 per-thread 交給監督行程，沒設就沒有', async () => {
    const set = await patchFile(
      '- id: process-model\n  config:\n    mode: per-thread\n    startTimeoutMs: 45000\n',
    );
    const argv = ['--patch', set];
    expect(resolveProcessModel({ ...base, argv, flag: undefined }).startTimeoutMs).toBe(45_000);
    expect(() => resolveProcessModel({ ...base, argv, flag: 'single' })).toThrow('已經沒有 single');
    const off = await patchFile(
      '- id: process-model\n  config:\n    mode: per-thread\n    startTimeoutMs: 0\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', off], flag: undefined }).startTimeoutMs,
    ).toBe(0);
    const unset = await patchFile('- id: process-model\n  config:\n    mode: per-thread\n');
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', unset], flag: undefined }),
    ).not.toHaveProperty('startTimeoutMs');
  });

  it('startTimeoutMs 要是非負整數', async () => {
    for (const bad of ['-1', '1.5', "'30000'"]) {
      const patch = await patchFile(
        `- id: process-model\n  config:\n    mode: per-thread\n    startTimeoutMs: ${bad}\n`,
      );
      expect(() =>
        resolveProcessModel({ ...base, argv: ['--patch', patch], flag: 'per-thread' }),
      ).toThrow(PROCESS_MODEL_ENTRY_NAME);
    }
  });

  it('沒落盤時不照時間收（收掉的行程不留日誌）', async () => {
    const patch = await patchFile(
      '- id: thread-capacity\n  config:\n    idleEvictAfterMs: 60000\n- id: session-persistence\n  disabled: true\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', patch], flag: 'per-thread' }).idleMs,
    ).toBe(0);
  });

  it('落盤那一列寫壞了（對話行程把它停用、只在記憶體裡）：同 disabled 不照時間收，沒給旗標的 Linux 也一樣（#4161）', async () => {
    const patch = await patchFile(
      `- id: thread-capacity\n  config:\n    idleEvictAfterMs: 60000\n- id: session-persistence\n  config:\n    windowMs: ${String(MAX_PERSISTENCE_WINDOW_MS + 1)}\n`,
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', patch], flag: 'per-thread' }).idleMs,
    ).toBe(0);
    expect(resolveProcessModel({ ...base, argv: ['--patch', patch], flag: undefined }).idleMs).toBe(
      0,
    );
    const intact = await patchFile(
      '- id: thread-capacity\n  config:\n    idleEvictAfterMs: 60000\n- id: session-persistence\n  config:\n    windowMs: 50\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', intact], flag: 'per-thread' }).idleMs,
    ).toBe(60000);
  });

  it('旗標明講 per-thread 時，設定寫壞了在啟動器就拋，不換成監督行程', async () => {
    const broken = await patchFile('- id: thread-capacity\n  config:\n    idleEvictAfterMs: -1\n');
    expect(() =>
      resolveProcessModel({ ...base, argv: ['--patch', broken], flag: 'per-thread' }),
    ).toThrow('#settings/thread-capacity');
    expect(() =>
      resolveProcessModel({ ...base, argv: ['--patch', broken], flag: 'single' }),
    ).toThrow('已經沒有 single');
  });

  it('Linux 沒給旗標（出貨走 per-thread）、落盤開著、thread-capacity 寫壞了：在啟動器就拋、指名那一列，不退回 single（#4151）', async () => {
    const broken = await patchFile('- id: thread-capacity\n  config:\n    idleEvictAfterMs: -1\n');
    expect(() =>
      resolveProcessModel({ ...base, argv: ['--patch', broken], flag: undefined }),
    ).toThrow('#settings/thread-capacity 的設定不合');
  });

  it('per-thread 把 thread-capacity 的 maxProcesses、warmProcesses、readOnlyIdleEvictAfterMs 交給監督行程；沒寫不交，single 拒絕（#4286）', async () => {
    const set = await patchFile(
      '- id: thread-capacity\n  config:\n    maxProcesses: 2\n    warmProcesses: 0\n    readOnlyIdleEvictAfterMs: 0\n',
    );
    for (const flag of ['per-thread', undefined] as const) {
      expect(resolveProcessModel({ ...base, argv: ['--patch', set], flag })).toMatchObject({
        mode: 'per-thread',
        capacity: 2,
        warm: 0,
        readOnlyIdleMs: 0,
      });
    }
    expect(() => resolveProcessModel({ ...base, argv: ['--patch', set], flag: 'single' })).toThrow(
      '已經沒有 single',
    );
    const unset = resolveProcessModel({ ...base, argv: [], flag: 'per-thread' });
    for (const key of ['capacity', 'warm', 'readOnlyIdleMs']) expect(unset).not.toHaveProperty(key);
    const top = await patchFile(
      '- id: thread-capacity\n  config:\n    maxProcesses: 4294967295\n    warmProcesses: 4294967295\n    readOnlyIdleEvictAfterMs: 9007199254740991\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', top], flag: 'per-thread' }),
    ).toMatchObject({
      capacity: 4_294_967_295,
      warm: 4_294_967_295,
      readOnlyIdleMs: Number.MAX_SAFE_INTEGER,
    });
  });

  it('maxProcesses 不沿用 maxThreads：只寫 maxThreads 時不交 --capacity（#4286）', async () => {
    const patch = await patchFile('- id: thread-capacity\n  config:\n    maxThreads: 500\n');
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', patch], flag: 'per-thread' }),
    ).not.toHaveProperty('capacity');
  });

  it('三格寫壞了：per-thread 不論落盤開關都在啟動器拋、指名那一列（#4286）', async () => {
    const persistenceOff = '- id: session-persistence\n  disabled: true\n';
    for (const bad of [
      'maxProcesses: 0',
      'maxProcesses: 1.5',
      'maxProcesses: 4294967296',
      'warmProcesses: -1',
      'warmProcesses: 4294967296',
      'readOnlyIdleEvictAfterMs: -1',
      "readOnlyIdleEvictAfterMs: '300000'",
    ]) {
      for (const extra of ['', persistenceOff]) {
        const broken = await patchFile(`- id: thread-capacity\n  config:\n    ${bad}\n${extra}`);
        for (const flag of ['per-thread', undefined] as const) {
          expect(() => resolveProcessModel({ ...base, argv: ['--patch', broken], flag })).toThrow(
            '#settings/thread-capacity 的設定不合',
          );
        }
        expect(() =>
          resolveProcessModel({ ...base, argv: ['--patch', broken], flag: 'single' }),
        ).toThrow('已經沒有 single');
      }
    }
  });

  /** 旗標（沒給、`single`、`per-thread`）× 設定列（出貨值、`single`、停用、寫壞）× 平台（Linux、macOS、其他）。沒有一格起出單一 server。 */
  const ROWS = {
    出貨值: '[]',
    single: '- id: process-model\n  config:\n    mode: single\n',
    停用: '- id: process-model\n  disabled: true\n',
    寫壞: '- id: process-model\n  config:\n    mode: forked\n',
  } as const;
  const FLAG_SINGLE = '命令列的 --process-model single';
  const ONLY_LINUX = '--process-model per-thread 只在 Linux';
  const UNSUPPORTED = 'serve 不支援在 win32 原生跑';
  const ROW_SINGLE = '那一列寫著 mode: single';
  const ROW_OFF = '那一列被停用';
  const ROW_BAD = '的設定不合';
  type Cell = 'per-thread' | 'composition' | { readonly error: string };
  const no = (error: string): Cell => ({ error });
  const TABLE: readonly (readonly [
    flag: 'single' | 'per-thread' | undefined,
    row: keyof typeof ROWS,
    linux: Cell,
    darwin: Cell,
    win32: Cell,
  ])[] = [
    [undefined, '出貨值', 'per-thread', 'composition', no(UNSUPPORTED)],
    [undefined, 'single', no(ROW_SINGLE), no(ROW_SINGLE), no(UNSUPPORTED)],
    [undefined, '停用', no(ROW_OFF), no(ROW_OFF), no(UNSUPPORTED)],
    [undefined, '寫壞', no(ROW_BAD), no(ROW_BAD), no(UNSUPPORTED)],
    ['single', '出貨值', no(FLAG_SINGLE), no(FLAG_SINGLE), no(FLAG_SINGLE)],
    ['single', 'single', no(FLAG_SINGLE), no(FLAG_SINGLE), no(FLAG_SINGLE)],
    ['single', '停用', no(FLAG_SINGLE), no(FLAG_SINGLE), no(FLAG_SINGLE)],
    ['single', '寫壞', no(FLAG_SINGLE), no(FLAG_SINGLE), no(FLAG_SINGLE)],
    ['per-thread', '出貨值', 'per-thread', no(ONLY_LINUX), no(ONLY_LINUX)],
    ['per-thread', 'single', no(ROW_SINGLE), no(ONLY_LINUX), no(ONLY_LINUX)],
    ['per-thread', '停用', no(ROW_OFF), no(ONLY_LINUX), no(ONLY_LINUX)],
    ['per-thread', '寫壞', no(ROW_BAD), no(ONLY_LINUX), no(ONLY_LINUX)],
  ];

  it.each(TABLE)('判斷表：旗標 %s、設定列 %s', async (flag, row, ...cells) => {
    const argv = ['--patch', await patchFile(ROWS[row])];
    for (const [index, platform] of (['linux', 'darwin', 'win32'] as const).entries()) {
      const cell = cells[index]!;
      const resolve = () => resolveProcessModel({ ...base, platform, argv, flag });
      if (typeof cell === 'string') expect(resolve().mode, platform).toBe(cell);
      else expect(resolve, platform).toThrow(cell.error);
    }
  });

  it('紀錄與 --patch 同時寫壞：指到真正寫壞的那一層', async () => {
    const dir = temps.tempDir('process-launcher-journal-', { mode: 0o700 });
    seedHomePatch(dir, ROWS.single);
    const env = { NEXUS_AGENT_HOME: dir };
    const off = await patchFile(ROWS.停用);
    expect(() =>
      resolveProcessModel({ ...base, env, argv: ['--patch', off], flag: undefined }),
    ).toThrow(`--patch 給的檔（${off}）`);
    const other = await patchFile('- id: echo\n  disabled: true\n');
    expect(() =>
      resolveProcessModel({ ...base, env, argv: ['--patch', other], flag: undefined }),
    ).toThrow('plugin-journal.jsonl');
  });

  it('寫壞的那一列：講是哪一層，不列出可填 single', async () => {
    const patch = await patchFile(ROWS.寫壞);
    let message = '';
    try {
      resolveProcessModel({ ...base, argv: ['--patch', patch], flag: undefined });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`--patch 給的檔（${patch}）`);
    expect(message).toContain('mode 只收 per-thread');
    expect(message).not.toContain('"single"');
  });

  it('只印東西的旗標：不解行程模型、不找監督行程', () => {
    // `execve` 攔下：早退拿掉時要紅在這裡，不能把測試行程換掉。
    const real = (process as { execve?: unknown }).execve;
    (process as { execve?: unknown }).execve = () => {
      throw new Error('不該起監督行程');
    };
    try {
      expect(launchProcessModel({ ...base, argv: ['--help'], flag: undefined })).toBe(false);
    } finally {
      (process as { execve?: unknown }).execve = real;
    }
  });

  it('--process-model 打錯值：只列 per-thread', () => {
    expect(() => parseServeArgs(['--process-model', 'forked'])).toThrow(
      '--process-model 只收 per-thread，收到 "forked"',
    );
  });

  it('停用的那一列不算數：回 schema 的預設，不吃它寫的值', () => {
    expect(
      processModelSetting([
        {
          id: 'process-model',
          name: PROCESS_MODEL_ENTRY_NAME,
          disabled: true,
          config: { mode: 'per-thread', composition: true },
        },
      ]),
    ).toEqual({ mode: 'per-thread', composition: false });
  });

  it('指層時再疊一次清單不重印警告', async () => {
    // 指層那一次不帶 `--patch`，會警告的只剩變更紀錄那一層：紀錄裡放一列不存在的目標。
    const dir = temps.tempDir('process-launcher-warn-', { mode: 0o700 });
    seedHomePatch(dir, '- id: no-such-row\n  disabled: true\n');
    const patch = await patchFile(ROWS.single);
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(() =>
        resolveProcessModel({
          ...base,
          env: { NEXUS_AGENT_HOME: dir },
          argv: ['--patch', patch],
          flag: undefined,
        }),
      ).toThrow('--patch 給的檔');
    } finally {
      spy.mockRestore();
    }
    expect(written.join('')).not.toContain('no-such-row');
  });

  it('清單上沒有那一列：不放行', () => {
    expect(rowProblem([])).toContain('清單上沒有');
  });

  it('別的欄位寫錯：訊息指名那一欄', async () => {
    const argv = [
      '--patch',
      await patchFile('- id: process-model\n  config:\n    startTimeoutMs: -3\n'),
    ];
    expect(() => resolveProcessModel({ ...base, argv, flag: undefined })).toThrow('startTimeoutMs');
    expect(() => resolveProcessModel({ ...base, argv, flag: undefined })).not.toThrow(
      'startTimeoutMs 只收',
    );
  });

  it('出貨的 serve 拒絕之後不起任何 server', async () => {
    const dir = temps.tempDir('process-launcher-refuse-');
    const child = spawnServe(
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./serve.ts', import.meta.url)),
        '--port',
        '0',
        '--process-model',
        'single',
      ],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, NEXUS_AGENT_HOME: dir },
      },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    const timer = setTimeout(() => void stopServe(child), 30_000);
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    expect(output).not.toContain('nexus-agent 在');
    expect(output).toContain('已經沒有 single');
    expect(code).toBe(1);
  }, 45_000);

  it('疊層失敗：不論旗標有沒有給都拋', async () => {
    const argv = ['--patch', await patchFile('- id: [\n')];
    for (const flag of ['per-thread', undefined] as const) {
      expect(() => resolveProcessModel({ ...base, argv, flag })).toThrow();
    }
  });

  it('錯誤訊息寫出是哪一層寫的：--patch 給的檔，或插件變更紀錄', async () => {
    const patch = await patchFile(ROWS.single);
    expect(() =>
      resolveProcessModel({ ...base, argv: ['--patch', patch], flag: undefined }),
    ).toThrow(`--patch 給的檔（${patch}）`);
    const dir = temps.tempDir('process-launcher-journal-', { mode: 0o700 });
    seedHomePatch(dir, ROWS.停用);
    expect(() =>
      resolveProcessModel({
        ...base,
        env: { NEXUS_AGENT_HOME: dir },
        argv: [],
        flag: undefined,
      }),
    ).toThrow('plugin-journal.jsonl');
  });

  it('per-thread 不在 Linux 就拋', () => {
    expect(() =>
      resolveProcessModel({ ...base, platform: 'darwin', argv: [], flag: 'per-thread' }),
    ).toThrow('只在 Linux');
  });

  it('只印東西的旗標不解行程模型', () => {
    expect(
      resolveProcessModel({ ...base, platform: 'darwin', argv: ['--help'], flag: 'per-thread' }),
    ).toEqual({ mode: 'print' });
  });
});

describe('宿主', () => {
  it('supervisorLaunch：給了 host 就帶 --host，放在 --front 之前', () => {
    const { args } = supervisorLaunch({ ...LAUNCH_INPUT, host: HOST_BINARY });
    const at = args.indexOf('--host');
    expect(args.slice(at, at + 6)).toEqual([
      '--host',
      '/opt/nexus/native/nexus-host',
      '--host-arg',
      '--plugins',
      '--host-arg',
      `/h/${HOST_PLUGINS_FILE}`,
    ]);
    expect(at).toBeLessThan(args.indexOf('--front'));
  });

  it('supervisorLaunch：不帶 --eof-grace-ms（拆除梯度用監督行程自己的預設，宿主等橋的 5.5 秒排在它裡面）', () => {
    const { args } = supervisorLaunch({ ...LAUNCH_INPUT, host: HOST_BINARY });
    expect(args).not.toContain('--eof-grace-ms');
    expect(args.join(' ')).not.toContain('eof-grace');
  });

  it('supervisorLaunch：沒給 host 就不帶 --host，也不帶任何 --host-arg', () => {
    const { args } = supervisorLaunch(LAUNCH_INPUT);
    expect(args).not.toContain('--host');
    expect(args).not.toContain('--host-arg');
    expect(args.join(' ')).not.toContain(HOST_PLUGINS_FILE);
  });

  it('launchProcessModel：監督行程旁邊沒有 nexus-host 就拒起，不換成監督行程', async () => {
    const dir = temps.tempDir('process-launcher-host-');
    const supervisor = join(dir, 'nexus-supervisor');
    await writeFile(supervisor, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const patch = await patchFile(
      `- id: process-model\n  config:\n    mode: per-thread\n    supervisorBinary: ${supervisor}\n`,
    );
    expect(() =>
      launchProcessModel({
        argv: ['--patch', patch],
        flag: undefined,
        env: { NEXUS_AGENT_HOME: join(dir, 'home') },
        platform: 'linux',
      }),
    ).toThrow(`找不到宿主（監督行程旁邊的 nexus-host，${join(dir, 'nexus-host')}）`);
  });

  /** 照 per-thread 啟動一次（`execve` 被攔下）：回 home 與傳進去的環境物件，檔在 `<home>/host-plugins.json`。 */
  async function launchOnce(options: {
    readonly argv?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly homeFiles?: Readonly<Record<string, string>>;
    /** 目前資料夾（專案那層）底下的檔。 */
    readonly projectFiles?: Readonly<Record<string, string>>;
    /** home 底下要建成目錄的名字。 */
    readonly homeDirs?: readonly string[];
    readonly patch?: string;
    readonly projectDirs?: readonly string[];
  }): Promise<{
    home: string;
    env: NodeJS.ProcessEnv;
    thrown: unknown;
    args: readonly string[];
  }> {
    const dir = temps.tempDir('process-launcher-plugins-');
    // 專案那層 .env 所在的目錄：指到臨時目錄，不吃跑測試的資料夾，免得本機有 .env 莫名紅。
    const cwd = join(dir, 'project');
    await mkdir(cwd);
    for (const [name, content] of Object.entries(options.projectFiles ?? {})) {
      await writeFile(join(cwd, name), content);
    }
    for (const name of options.projectDirs ?? []) await mkdir(join(cwd, name));
    const supervisor = join(dir, 'nexus-supervisor');
    await writeFile(supervisor, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'nexus-host'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'nexus-composition'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const patch = await patchFile(
      `- id: process-model\n  config:\n    mode: per-thread\n    supervisorBinary: ${supervisor}\n${options.patch ?? ''}`,
    );
    const home = join(dir, 'home');
    await mkdir(home);
    for (const name of options.homeDirs ?? []) await mkdir(join(home, name));
    for (const [name, content] of Object.entries(options.homeFiles ?? {})) {
      await writeFile(join(home, name), content);
    }
    const env: NodeJS.ProcessEnv = { NEXUS_AGENT_HOME: home, ...options.env };
    const stop = new Error('execve 被攔下');
    const real = (process as { execve?: unknown }).execve;
    let args: readonly string[] = [];
    (process as { execve?: unknown }).execve = (_file: string, argv: readonly string[]) => {
      args = argv;
      throw stop;
    };
    let thrown: unknown;
    try {
      launchProcessModel({
        argv: ['--patch', patch, ...(options.argv ?? [])],
        flag: undefined,
        env,
        platform: 'linux',
        cwd,
      });
    } catch (error) {
      thrown = error;
      if (error !== stop) return { home, env, thrown, args };
    } finally {
      (process as { execve?: unknown }).execve = real;
    }
    return { home, env, thrown: undefined, args };
  }

  const writeRootsOf = (args: readonly string[]): string[] =>
    args.flatMap((arg, index) => (arg === '--conversation-write' ? [args[index + 1]!] : []));

  it('launchProcessModel：對話行程的寫根照順序各帶一個 --conversation-write，建好、0700，不含 home 本身', async () => {
    const workspaceDir = temps.tempDir('process-launcher-ws-');
    const stash = join(temps.tempDir('process-launcher-stash-'), 'stash');
    const { home, thrown, args } = await launchOnce({
      argv: ['--workspace', workspaceDir],
      patch: `- id: tool-result-stash\n  config:\n    root: ${stash}\n`,
    });
    expect(thrown).toBeUndefined();
    const roots = writeRootsOf(args);
    expect(roots).toEqual([
      join(home, 'thread-roots'),
      stash,
      join(home, 'attachments'),
      join(home, 'cache'),
    ]);
    expect(roots).not.toContain(home);
    expect(roots).not.toContain(workspaceDir);
    expect(args[args.indexOf('--shared-write') + 1]).toBe(workspaceDir);
    for (const root of roots) {
      expect(statSync(root).mode & 0o777).toBe(0o700);
    }
  });

  it('launchProcessModel：thread-capacity 的三格照原樣帶給監督行程，沒寫就不帶（#4286）', async () => {
    const flagOf = (args: readonly string[], flag: string): string | undefined =>
      args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    const set = await launchOnce({
      patch:
        '- id: thread-capacity\n  config:\n    maxProcesses: 2\n    warmProcesses: 0\n    readOnlyIdleEvictAfterMs: 0\n',
    });
    expect(set.thrown).toBeUndefined();
    expect(flagOf(set.args, '--capacity')).toBe('2');
    expect(flagOf(set.args, '--warm')).toBe('0');
    expect(flagOf(set.args, '--read-only-idle-ms')).toBe('0');
    const unset = await launchOnce({});
    expect(unset.thrown).toBeUndefined();
    expect(unset.args).not.toContain('--capacity');
    expect(unset.args).not.toContain('--warm');
    expect(unset.args).not.toContain('--read-only-idle-ms');
  });

  it('launchProcessModel：--workspace 指到不存在的目錄就不列也不建；沒給 --workspace 也不列', async () => {
    const missing = join(temps.tempDir('process-launcher-ws-'), 'missing');
    const withMissing = await launchOnce({ argv: ['--workspace', missing] });
    expect(withMissing.thrown).toBeUndefined();
    expect(withMissing.args).not.toContain('--shared-write');
    expect(writeRootsOf(withMissing.args)).not.toContain(missing);
    expect(existsSync(missing)).toBe(false);
    const without = await launchOnce({});
    expect(without.args).not.toContain('--shared-write');
    expect(writeRootsOf(without.args)).toHaveLength(4);
  });

  it('launchProcessModel：相對的 --workspace 照 context.cwd 解', async () => {
    const { thrown, args } = await launchOnce({
      argv: ['--workspace', 'ws'],
      projectDirs: ['ws'],
    });
    expect(thrown).toBeUndefined();
    const given = args[args.indexOf('--shared-write') + 1]!;
    expect(given.endsWith(join('project', 'ws'))).toBe(true);
  });

  const pluginsOf = (home: string): unknown =>
    JSON.parse(readFileSync(join(home, HOST_PLUGINS_FILE), 'utf8'));

  it('launchProcessModel：live-model 設了上限，換成的監督行程帶 --model-requests 與排隊上限；沒設就不帶', async () => {
    const limited = await launchOnce({
      patch: '- id: live-model\n  config:\n    maxConcurrentRequests: 3\n    maxWaitMs: 2500\n',
    });
    expect(limited.thrown).toBeUndefined();
    const at = limited.args.indexOf('--model-requests');
    expect(limited.args.slice(at, at + 4)).toEqual([
      '--model-requests',
      '3',
      '--model-request-wait-ms',
      '2500',
    ]);
    const unlimited = await launchOnce({});
    expect(unlimited.thrown).toBeUndefined();
    expect(unlimited.args).not.toContain('--model-requests');
  });

  it('launchProcessModel：換成監督行程之前，照啟動環境重寫 host-plugins.json（舊內容不留）', async () => {
    const { home, thrown } = await launchOnce({
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
      homeFiles: { [HOST_PLUGINS_FILE]: '[{"name":"mcp","config":{"roots":"/old.pem"}}]' },
    });
    expect(thrown).toBeUndefined();
    expect(pluginsOf(home)).toEqual([{ name: 'mcp', config: { roots: '/etc/ca.pem' } }]);
  });

  it('launchProcessModel：帶 --live 時宿主代理也看 home 的 .env（D364），行程環境不被 .env 污染', async () => {
    const { home, env } = await launchOnce({
      argv: ['--live'],
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
      homeFiles: {
        '.env': 'HTTPS_PROXY=http://envfile.corp.test:3128\nOTHER_VALUE=from-env-file\n',
      },
    });
    expect(pluginsOf(home)).toEqual([
      {
        name: 'mcp',
        config: {
          roots: '/etc/ca.pem',
          proxy: {
            httpsProxy: 'http://envfile.corp.test:3128',
            noProxy: 'localhost,127.0.0.1,::1,[::1]',
          },
        },
      },
    ]);
    // 傳給 `execve` 的環境不能多出 `.env` 的任何值，不然監督行程與每個子行程都會繼承。
    expect(env).not.toHaveProperty('HTTPS_PROXY');
    expect(env).not.toHaveProperty('OTHER_VALUE');
  });

  it('launchProcessModel：組合模式帶 --live，stdio server 的父環境含 .env 的值與子行程代理旗標', async () => {
    const { home, thrown } = await launchOnce({
      argv: ['--live'],
      patch: '    composition: true\n',
      homeFiles: {
        '.env':
          'HTTPS_PROXY=http://envfile.corp.test:3128\nOTHER_VALUE=from-env-file\nTMPDIR=/from-env-file\n',
      },
    });
    expect(thrown).toBeUndefined();
    expect(pluginsOf(home)).not.toHaveProperty('0.config.stdioHost.parentEnv.TMPDIR');
    expect(pluginsOf(home)).toMatchObject([
      {
        config: {
          stdioHost: {
            parentEnv: {
              OTHER_VALUE: 'from-env-file',
              HTTPS_PROXY: 'http://envfile.corp.test:3128',
              NODE_USE_ENV_PROXY: '1',
            },
          },
        },
      },
    ]);
  });

  it('launchProcessModel：行程環境的代理勝過 home 的 .env', async () => {
    const { home } = await launchOnce({
      argv: ['--live'],
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem', HTTPS_PROXY: 'http://real.corp.test:3128' },
      homeFiles: { '.env': 'HTTPS_PROXY=http://envfile.corp.test:3128\n' },
    });
    expect(pluginsOf(home)).toMatchObject([
      { config: { proxy: { httpsProxy: 'http://real.corp.test:3128' } } },
    ]);
  });

  it('launchProcessModel：沒帶 --live 不讀 .env（跟 serve 為模型請求裝代理一致）', async () => {
    const { home } = await launchOnce({
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
      homeFiles: { '.env': 'HTTPS_PROXY=http://envfile.corp.test:3128\n' },
    });
    expect(pluginsOf(home)).toEqual([{ name: 'mcp', config: { roots: '/etc/ca.pem' } }]);
  });

  it('launchProcessModel：帶 --live 且 home 的 .env 設了只有啟動環境能設的名字：啟動器就丟，清單不動', async () => {
    const old = '[{"name":"mcp","config":{"roots":"/old.pem"}}]';
    const { home, thrown } = await launchOnce({
      argv: ['--live'],
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
      homeFiles: { '.env': 'NODE_OPTIONS=--inspect\n', [HOST_PLUGINS_FILE]: old },
    });
    expect(String(thrown)).toContain('NODE_OPTIONS');
    expect(readFileSync(join(home, HOST_PLUGINS_FILE), 'utf8')).toBe(old);
  });

  it('launchProcessModel：帶 --live 且目前資料夾的 .env 設了代理（專案那層不准設）：啟動器就丟，跟前台同一句', async () => {
    const { thrown } = await launchOnce({
      argv: ['--live'],
      env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
      projectFiles: { '.env': 'HTTPS_PROXY=http://project.corp.test:3128\n' },
    });
    expect(String(thrown)).toContain('HTTPS_PROXY');
  });

  it('launchProcessModel：.env 讀不了的警告啟動器不印（前台載同一份時印一次）', async () => {
    const written: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let thrown: unknown;
    try {
      // home 的 .env 是個目錄：`readFileSync` 以 EISDIR 失敗，走 launch-env 的「讀不了」警告。
      ({ thrown } = await launchOnce({
        argv: ['--live'],
        env: { NODE_EXTRA_CA_CERTS: '/etc/ca.pem' },
        homeDirs: ['.env'],
      }));
    } finally {
      process.stderr.write = realWrite;
    }
    expect(thrown).toBeUndefined();
    expect(written.join('')).not.toContain('launch-env:');
  });
});

describe('findSupervisorBinary', () => {
  const BIN = 'native/nexus-supervisor';
  const from = (root: string): string => join(root, 'harness/apps/harness/src/a.js');
  const place = (root: string, ...segments: string[]): void => {
    const file = join(root, ...segments);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  };
  const inTmp = (body: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'nexus-find-supervisor-'));
    try {
      body(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const inRepo = (body: (root: string) => void): void =>
    inTmp((root) => {
      place(root, 'pnpm-workspace.yaml');
      body(root);
    });

  it('發版包：往上找到 native/，沒有就找不到', () => {
    inTmp((root) => {
      expect(findSupervisorBinary(join(root, 'harness/apps/harness/dist/a.js'))).toBeUndefined();
      place(root, BIN);
      expect(findSupervisorBinary(join(root, 'harness/apps/harness/dist/a.js'))).toBe(
        join(root, BIN),
      );
    });
  });

  it('原始碼樹只在舊位置放一支：拋錯，指名舊路徑與新位置，不回傳它', () => {
    inRepo((root) => {
      place(root, BIN);
      expect(() => findSupervisorBinary(from(root))).toThrow(join(root, BIN));
      expect(() => findSupervisorBinary(from(root))).toThrow(join(root, 'harness', BIN));
    });
  });

  it('新位置有就用新位置，舊位置還在也不報錯', () => {
    inRepo((root) => {
      place(root, BIN);
      place(root, 'harness', BIN);
      expect(findSupervisorBinary(from(root))).toBe(join(root, 'harness', BIN));
    });
  });

  it('舊檔在 repo 根之上（本地 git 在外層）：拋錯，指名舊路徑與 repo 根底下的新位置', () => {
    inTmp((outer) => {
      const root = join(outer, 'nexus');
      place(root, 'pnpm-workspace.yaml');
      place(outer, BIN);
      expect(() => findSupervisorBinary(from(root))).toThrow(join(outer, BIN));
      expect(() => findSupervisorBinary(from(root))).toThrow(join(root, 'harness', BIN));
    });
  });

  it('新位置有就用新位置，repo 根之上的舊檔也不報錯', () => {
    inTmp((outer) => {
      const root = join(outer, 'nexus');
      place(root, 'pnpm-workspace.yaml');
      place(root, 'harness', BIN);
      place(outer, BIN);
      expect(findSupervisorBinary(from(root))).toBe(join(root, 'harness', BIN));
    });
  });

  it('舊檔在 repo 根的上兩層以上：超出找的範圍，找不到也不報錯', () => {
    inTmp((top) => {
      const root = join(top, 'a', 'nexus');
      place(root, 'pnpm-workspace.yaml');
      place(top, BIN);
      expect(findSupervisorBinary(from(root))).toBeUndefined();
    });
  });

  it('兩處都沒有：找不到', () => {
    inRepo((root) => {
      expect(findSupervisorBinary(from(root))).toBeUndefined();
    });
  });
});

describe('組合行程開關（#3419）', () => {
  const input = { ...LAUNCH_INPUT, host: HOST_BINARY, idleMs: 60_000 } as const;

  it('supervisorLaunch：沒給 composition，命令列與沒有這個欄位時逐字相同，不帶 --composition', () => {
    const { args } = supervisorLaunch(input);
    expect(args).not.toContain('--composition');
    expect(args).toEqual([
      '--run-dir',
      '/h/run',
      '--audit',
      '/h/supervisor-audit.jsonl',
      '--idle-ms',
      '60000',
      '--host',
      '/opt/nexus/native/nexus-host',
      '--host-arg',
      '--plugins',
      '--host-arg',
      `/h/${HOST_PLUGINS_FILE}`,
      '--front',
      '/usr/bin/node',
      '--front-arg',
      '/front.js',
      '--conversation',
      '/usr/bin/node',
      '--conversation-arg',
      '/conversation.js',
    ]);
  });

  it('supervisorLaunch：給了 composition 就帶 --composition <路徑>，其餘不變', () => {
    const { args } = supervisorLaunch({
      ...input,
      composition: '/opt/nexus/native/nexus-composition',
    });
    expect(args).toEqual([
      '--run-dir',
      '/h/run',
      '--audit',
      '/h/supervisor-audit.jsonl',
      '--idle-ms',
      '60000',
      '--host',
      '/opt/nexus/native/nexus-host',
      '--host-arg',
      '--plugins',
      '--host-arg',
      `/h/${HOST_PLUGINS_FILE}`,
      '--composition',
      '/opt/nexus/native/nexus-composition',
      '--front',
      '/usr/bin/node',
      '--front-arg',
      '/front.js',
      '--conversation',
      '/usr/bin/node',
      '--conversation-arg',
      '/conversation.js',
    ]);
  });

  const base = { env: {}, platform: 'linux' } as const;

  it('resolveProcessModel：composition 預設關；開了只在 per-thread 下有作用', async () => {
    const off = await patchFile('- id: process-model\n  config:\n    mode: per-thread\n');
    const on = await patchFile(
      '- id: process-model\n  config:\n    mode: per-thread\n    composition: true\n',
    );
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', off], flag: undefined }),
    ).not.toHaveProperty('composition');
    expect(
      resolveProcessModel({ ...base, argv: ['--patch', on], flag: undefined }).composition,
    ).toBe(true);
    expect(() => resolveProcessModel({ ...base, argv: ['--patch', on], flag: 'single' })).toThrow(
      '已經沒有 single',
    );
  });

  let launchDir = '';

  async function launchWith(
    config: string,
    withBinary: boolean,
    sessionLogRoot?: () => string | undefined,
    agentLoop?: 'native' | 'langgraph',
  ): Promise<string[] | Error> {
    const dir = temps.tempDir('process-launcher-composition-');
    launchDir = dir;
    const supervisor = join(dir, 'nexus-supervisor');
    await writeFile(supervisor, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'nexus-host'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    if (withBinary)
      await writeFile(join(dir, 'nexus-composition'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const patch = await patchFile(
      `- id: process-model\n  config:\n    mode: per-thread\n    supervisorBinary: ${supervisor}\n${config}`,
    );
    const home = join(dir, 'home');
    await mkdir(home);
    let captured: string[] | undefined;
    const real = (process as { execve?: unknown }).execve;
    (process as { execve?: unknown }).execve = (_file: string, argv: string[]) => {
      captured = argv;
      throw new Error('execve 被攔下');
    };
    try {
      launchProcessModel({
        argv: ['--patch', patch],
        flag: undefined,
        env: { NEXUS_AGENT_HOME: home },
        platform: 'linux',
        cwd: dir,
        ...(sessionLogRoot !== undefined && { sessionLogRoot }),
        ...(agentLoop !== undefined && { agentLoop }),
      });
    } catch (error) {
      if (captured === undefined) return error as Error;
    } finally {
      (process as { execve?: unknown }).execve = real;
    }
    return captured!;
  }

  it('launchProcessModel：開關關著，傳給 execve 的命令列沒有 --composition', async () => {
    const argv = await launchWith('', true);
    expect(argv).toBeInstanceOf(Array);
    expect(argv).not.toContain('--composition');
  });

  const PERSISTENCE_ROW = '- id: session-persistence\n';
  it.each([
    ['掛著（出廠）', '', true],
    ['停用', `${PERSISTENCE_ROW}  disabled: true\n`, false],
    ['設定不合', `${PERSISTENCE_ROW}  config:\n    windowMs: 2147483648\n`, false],
    [
      '出貨那列停用、另一列同名的啟用著',
      `${PERSISTENCE_ROW}  disabled: true\n- insert:\n    - id: session-persistence-2\n      name: '@nexus/core/session-persistence'\n`,
      true,
    ],
    [
      '出貨那列設定不合、另一列同名的啟用著',
      `${PERSISTENCE_ROW}  config:\n    windowMs: 2147483648\n- insert:\n    - id: session-persistence-2\n      name: '@nexus/core/session-persistence'\n`,
      true,
    ],
    [
      '出貨那列啟用著、另一列同名的停用',
      `- insert:\n    - id: session-persistence-2\n      name: '@nexus/core/session-persistence'\n      disabled: true\n`,
      true,
    ],
    [
      '停用、插入一列別的模組',
      `${PERSISTENCE_ROW}  disabled: true\n- insert:\n    - id: mine\n      name: './my-persistence.mjs'\n`,
      false,
    ],
  ])(
    'launchProcessModel：會話日誌那一列 %s 時，核准檢查帶不帶、照不照時間收都看它掛不掛著，日誌根照帶（#4261、#4415）',
    async (_, rows, checked) => {
      const logs = join(temps.tempDir('process-launcher-logs-'), 'logs');
      const argv = (await launchWith(
        `    composition: true\n${rows}`,
        true,
        () => logs,
      )) as string[];
      expect(argv).toContain('--session-log-root');
      expect(argv.includes('--mcp-approval')).toBe(checked);
      expect(argv[argv.indexOf('--idle-ms') + 1]).toBe(checked ? '7200000' : '0');
    },
  );

  it('launchProcessModel：會話日誌根只在起組合行程時交給組合行程，解不出來就不帶（#2571）；不論開關都是對話行程的寫根（#2698）', async () => {
    const logs = join(temps.tempDir('process-launcher-logs-'), 'logs');
    const root = () => logs;
    const off = (await launchWith('', true, root)) as string[];
    expect(off).not.toContain('--session-log-root');
    expect(off[off.indexOf(logs) - 1]).toBe('--conversation-write');
    const on = await launchWith('    composition: true\n', true, root);
    expect(on).toContain('--session-log-root');
    expect(on).toContain(logs);
    expect(on).toContain('--composition-session-log');
    const none = (await launchWith('    composition: true\n', true, () => undefined)) as string[];
    expect(none).toContain('--kernel');
    expect(none).not.toContain('--session-log-root');
    expect(none).not.toContain('--composition-session-log');
  });

  it('launchProcessModel：開關開著，宿主清單的 mcp 列多寫 servers 表與受管憑證檔；關著不寫（#2699）', async () => {
    const mcp = (id: string, config: object, disabled = false): string =>
      `- id: ${id}\n  name: '@nexus/plugin-mcp'\n${disabled ? '  disabled: true\n' : ''}  config: ${JSON.stringify(config)}\n`;
    const rows = [
      mcp('mcp-web', {
        serverName: 'web',
        connection: {
          transport: 'http',
          url: 'https://mcp.example.test/mcp',
          headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' } },
        },
      }),
      mcp(
        'mcp-off',
        { serverName: 'off', connection: { transport: 'http', url: 'https://x.test' } },
        true,
      ),
    ].join('');
    const insert = `- insert:\n${rows.replace(/^/gmu, '    ').replace(/^ {4}- id/gmu, '    - id')}`;
    await launchWith(`    composition: true\n${insert}`, true);
    const home = join(launchDir, 'home');
    const [row] = JSON.parse(readFileSync(join(home, HOST_PLUGINS_FILE), 'utf8')) as {
      config: {
        servers?: Record<string, { server: { connection: unknown } }>;
        credentials?: string;
      };
    }[];
    expect(Object.keys(row!.config.servers!)).toEqual(['web']);
    expect(row!.config.servers!['web']!.server.connection).toEqual({
      transport: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: { credential: 'WEB_TOKEN', prefix: 'Bearer ' } },
    });
    expect(row!.config.credentials).toBe(join(home, '.credentials.yaml'));

    await launchWith(insert, true);
    const [plain] = JSON.parse(
      readFileSync(join(launchDir, 'home', HOST_PLUGINS_FILE), 'utf8'),
    ) as { config: object }[];
    expect(plain!.config).not.toHaveProperty('servers');
    expect(plain!.config).not.toHaveProperty('credentials');
  });

  it('launchProcessModel：開關開著，帶監督行程旁邊的 nexus-composition', async () => {
    const argv = await launchWith('    composition: true\n', true);
    expect(argv).toBeInstanceOf(Array);
    const list = argv as string[];
    const value = list[list.indexOf('--composition') + 1]!;
    expect(value).toBe(join(launchDir, 'nexus-composition'));
    // 解不出會話日誌根，MCP 核准設定檔就不寫。
    expect(
      readdirSync(join(launchDir, 'home')).filter((name) => name.startsWith('mcp-approval-')),
    ).toEqual([]);
  });

  it('supervisorLaunch：MCP 的核准設定檔只給組合行程，沒有會話日誌根就不帶（#4261）', () => {
    const composition = '/opt/nexus/native/nexus-composition';
    const mcpApprovalFile = '/h/mcp-approval-0.json';
    const full = { ...input, composition, sessionLogRoot: '/logs', mcpApprovalFile };
    const on = supervisorLaunch(full).args;
    const at = on.indexOf('--mcp-approval');
    expect(on.slice(at - 1, at + 3)).toEqual([
      '--composition-arg',
      '--mcp-approval',
      '--composition-arg',
      mcpApprovalFile,
    ]);
    expect(supervisorLaunch({ ...input, composition, mcpApprovalFile }).args).not.toContain(
      '--mcp-approval',
    );
    expect(supervisorLaunch({ ...input, composition, sessionLogRoot: '/logs' }).args).not.toContain(
      '--mcp-approval',
    );
    expect(
      supervisorLaunch({ ...input, sessionLogRoot: '/logs', mcpApprovalFile }).args,
    ).not.toContain('--mcp-approval');
  });

  it('launchProcessModel：預設（langgraph）把清單上的 MCP 核准設定寫成檔交給組合行程，前台也記核准（#4261）', async () => {
    const insert = `- insert:
    - id: mcp-web
      name: '@nexus/plugin-mcp'
      config: { serverName: web, connection: { transport: http, url: 'https://x.test/mcp' }, approval: { exempt: [get] } }
`;
    const root = () => join(temps.tempDir('process-launcher-logs-'), 'logs');
    const argv = (await launchWith(`    composition: true\n${insert}`, true, root)) as string[];
    const file = argv[argv.indexOf('--mcp-approval') + 2]!;
    expect(dirname(file)).toBe(join(launchDir, 'home'));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      web: { default: 'ask', exempt: ['get'] },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(argv).toContain(RECORD_APPROVALS_ARG);
    expect(argv).not.toContain('--approval-ledger');
  });

  it('writeMcpApprovalFile：設定不同就是另一個檔，先寫的那份不被換掉（#4261）', () => {
    const home = temps.tempDir('mcp-approval-file-');
    const asks = { web: { default: 'ask' as const, exempt: [] } };
    const first = writeMcpApprovalFile(home, asks);
    const second = writeMcpApprovalFile(home, { web: { default: 'allow', exempt: [] } });
    expect(second).not.toBe(first);
    // 組合行程拿檔名核內容；這個值跟 `composition/mod.rs` 的測試同一份。
    expect(basename(writeMcpApprovalFile(home, { a: { default: 'allow', exempt: [] } }))).toBe(
      'mcp-approval-b1fd2633512ffa37b9046fb2a9b82b07308b5dd5335038315f21d1f6cda2c25b.json',
    );
    expect(JSON.parse(readFileSync(first, 'utf8'))).toEqual(asks);
    expect(writeMcpApprovalFile(home, asks)).toBe(first);
    expect(readdirSync(home).sort()).toContain(basename(first));
    expect(readdirSync(home).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('launchProcessModel：只有 native 讓組合行程對核准紀錄（#2572）', async () => {
    const on = '    composition: true\n';
    const logs = join(temps.tempDir('process-launcher-logs-'), 'logs');
    const root = () => logs;
    expect(await launchWith(on, true, root, 'native')).toContain('--approval-ledger');
    expect(await launchWith(on, true, root, 'langgraph')).not.toContain('--approval-ledger');
    expect(await launchWith(on, true, root)).not.toContain('--approval-ledger');
  });

  it('supervisorLaunch：對帳旗標只給組合行程，沒有會話日誌根就不帶（#2572）', () => {
    const composition = '/opt/nexus/native/nexus-composition';
    const full = { ...input, composition, sessionLogRoot: '/logs', approvalLedger: true };
    const on = supervisorLaunch(full).args;
    const at = on.indexOf('--approval-ledger');
    expect(on.slice(at - 1, at + 1)).toEqual(['--composition-arg', '--approval-ledger']);
    expect(supervisorLaunch({ ...input, composition, approvalLedger: true }).args).not.toContain(
      '--approval-ledger',
    );
    expect(
      supervisorLaunch({ ...input, sessionLogRoot: '/logs', approvalLedger: true }).args,
    ).not.toContain('--approval-ledger');
  });

  it('supervisorLaunch：有組合行程的會話日誌根，前台就記核准，不看對帳旗標（#4261）', () => {
    const composition = '/opt/nexus/native/nexus-composition';
    const full = { ...input, composition, sessionLogRoot: '/logs' };
    const front = (args: readonly string[]) =>
      args.flatMap((value, at) => (args[at - 1] === '--front-arg' ? [value] : []));
    const on = front(supervisorLaunch(full).args);
    expect(on[on.indexOf(input.frontEntry) + 1]).toBe(RECORD_APPROVALS_ARG);
    for (const off of [
      { ...input, composition, approvalLedger: true },
      { ...input, sessionLogRoot: '/logs', approvalLedger: true },
    ]) {
      expect(front(supervisorLaunch(off).args)).not.toContain(RECORD_APPROVALS_ARG);
    }
    expect(takeFrontArgv([RECORD_APPROVALS_ARG, '--live'])).toEqual({
      argv: ['--live'],
      recordApprovals: true,
    });
    expect(takeFrontArgv(['--live'])).toEqual({ argv: ['--live'], recordApprovals: false });
    expect(takeFrontArgv(['--live', RECORD_APPROVALS_ARG])).toEqual({
      argv: ['--live', RECORD_APPROVALS_ARG],
      recordApprovals: false,
    });
  });

  it('supervisorLaunch：會話日誌根只給組合行程，葉子的旗標跟著它（#2571）', () => {
    const composition = '/opt/nexus/native/nexus-composition';
    const on = supervisorLaunch({ ...input, composition, sessionLogRoot: '/logs' }).args;
    const at = on.indexOf('--session-log-root');
    expect(on.slice(at - 1, at + 3)).toEqual([
      '--composition-arg',
      '--session-log-root',
      '--composition-arg',
      '/logs',
    ]);
    const flag = on.indexOf('--composition-session-log');
    expect(on.slice(flag - 1, flag + 1)).toEqual([
      '--conversation-arg',
      '--composition-session-log',
    ]);
    const off = supervisorLaunch({ ...input, sessionLogRoot: '/logs' }).args;
    expect(off).not.toContain('--session-log-root');
    expect(off).not.toContain('--composition-session-log');
    expect(supervisorLaunch({ ...input, composition }).args).not.toContain(
      '--composition-session-log',
    );
  });

  it('supervisorLaunch：給了期望樹就帶 --composition-arg --tree 與對話行程的 --kernel；沒給 composition 時不帶 --tree（#3444、#3027）', () => {
    const kernelTree = { file: '/h/composition-tree.json' };
    const on = supervisorLaunch({
      ...input,
      composition: '/opt/nexus/native/nexus-composition',
      kernelTree,
    }).args;
    const at = on.indexOf('--tree');
    expect(on.slice(at - 1, at + 3)).toEqual([
      '--composition-arg',
      '--tree',
      '--composition-arg',
      kernelTree.file,
    ]);
    const row = on.indexOf('--kernel');
    expect(on.slice(row - 1, row + 1)).toEqual(['--conversation-arg', '--kernel']);
    const off = supervisorLaunch({ ...input, kernelTree }).args;
    expect(off).not.toContain('--tree');
    expect(supervisorLaunch(input).args).not.toContain('--kernel');
  });

  it('launchProcessModel：開關開著寫出期望樹檔並帶 --tree 與 --kernel；關著兩者都沒有、也不寫檔（#3444、#3027）', async () => {
    const on = (await launchWith('    composition: true\n', true)) as string[];
    const tree = on[on.indexOf('--tree') + 2]!;
    expect(tree).toBe(join(launchDir, 'home', KERNEL_TREE_FILE));
    expect(JSON.parse(await readFile(tree, 'utf8'))).toEqual(kernelTreeDocument());
    const row = on.indexOf('--kernel');
    expect(on.slice(row - 1, row + 1)).toEqual(['--conversation-arg', '--kernel']);
    const off = (await launchWith('', true)) as string[];
    expect(off).not.toContain('--tree');
    expect(off).not.toContain('--kernel');
    await expect(readFile(join(launchDir, 'home', KERNEL_TREE_FILE), 'utf8')).rejects.toThrow();
  });

  it('launchProcessModel：開關開著而旁邊沒有 nexus-composition，拒起', async () => {
    const result = await launchWith('    composition: true\n', false);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('找不到組合行程');
  });
});

describe('conversationWriteRoots', () => {
  it('會話日誌的根有給就列在私有根之後、建好；同一個目錄只列一次', () => {
    const home = temps.tempDir('process-launcher-home-');
    const sessionLog = join(temps.tempDir('process-launcher-log-'), 'logs');
    const roots = conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [],
      sessionLog,
    });
    expect(roots).toEqual([
      join(home, 'thread-roots'),
      sessionLog,
      join(home, 'tool-results'),
      join(home, 'attachments'),
      join(home, 'cache'),
    ]);
    expect(existsSync(sessionLog)).toBe(true);
    const same = conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [],
      sessionLog: join(home, 'cache'),
    });
    expect(same.filter((root) => root === join(home, 'cache'))).toHaveLength(1);
  });

  it('tool-result-stash 的 root 不是絕對路徑就用預設的根（前台與對話行程起動時照樣報錯）', () => {
    const home = temps.tempDir('process-launcher-home-');
    const roots = conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [{ name: '#settings/tool-result-stash', config: { root: 'relative' } }],
      sessionLog: undefined,
    });
    expect(roots).toContain(join(home, 'tool-results'));
    expect(roots.some((root) => root.endsWith('relative'))).toBe(false);
  });

  it('tool-result-stash 那一列關掉時它的 root 不列，列預設的根', () => {
    const home = temps.tempDir('process-launcher-home-');
    const custom = join(temps.tempDir('process-launcher-stash-'), 'stash');
    const entry = { name: '#settings/tool-result-stash', config: { root: custom } };
    const rootsOf = (disabled: boolean): string[] =>
      conversationWriteRoots({
        home,
        env: { NEXUS_AGENT_HOME: home },
        entries: [{ ...entry, disabled }],
        sessionLog: undefined,
      });
    expect(rootsOf(false)).toContain(custom);
    const off = rootsOf(true);
    expect(off).not.toContain(custom);
    expect(off).toContain(join(home, 'tool-results'));
  });
});

describe('supervisorLaunch 的 sharedWrite', () => {
  it('--workspace 是現成目錄才給寫權：沒給、不存在、是檔案都不給', async () => {
    const dir = temps.tempDir('process-launcher-shared-');
    const file = join(dir, 'file');
    await writeFile(file, 'x', 'utf8');
    expect(sharedWriteRoot(dir)).toBe(dir);
    expect(sharedWriteRoot(undefined)).toBeUndefined();
    expect(sharedWriteRoot(join(dir, 'missing'))).toBeUndefined();
    expect(sharedWriteRoot(file)).toBeUndefined();
  });

  it('有給就帶 --shared-write；沒給就不帶', () => {
    expect(supervisorLaunch(LAUNCH_INPUT).args).not.toContain('--shared-write');
    const args = supervisorLaunch({ ...LAUNCH_INPUT, sharedWrite: '/ws' }).args;
    expect(args[args.indexOf('--shared-write') + 1]).toBe('/ws');
  });
});

describe('supervisorLaunch 的 conversationWrite', () => {
  it('每個寫根一個 --conversation-write；沒給就不帶', () => {
    expect(supervisorLaunch(LAUNCH_INPUT).args).not.toContain('--conversation-write');
    const args = supervisorLaunch({ ...LAUNCH_INPUT, conversationWrite: ['/a', '/b'] }).args;
    const at = args.indexOf('--conversation-write');
    expect(args.slice(at, at + 4)).toEqual([
      '--conversation-write',
      '/a',
      '--conversation-write',
      '/b',
    ]);
  });
});

describe('conversationWriteRoots 建不出來的目錄', () => {
  it('不列，其餘照列', () => {
    const home = temps.tempDir('process-launcher-home-');
    const blocker = join(home, 'file');
    writeFileSync(blocker, '');
    const roots = conversationWriteRoots({
      home,
      env: { NEXUS_AGENT_HOME: home },
      entries: [],
      sessionLog: join(blocker, 'logs'),
    });
    expect(roots).not.toContain(join(blocker, 'logs'));
    expect(roots).toContain(join(home, 'thread-roots'));
    expect(roots).toHaveLength(4);
  });
});
