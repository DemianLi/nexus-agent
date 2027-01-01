import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { exitWithParentArgv } from '../exit-with-parent.fixture.js';
import { resolveProcessModel } from '../process-launcher.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import {
  argvHas,
  assertCompositions,
  census,
  compositionMismatch,
  isRootDelta,
  kbField,
  leafRole,
  onUnexpectedExit,
  parseArms,
  parseNs,
  observeComposition,
  processModelArgv,
  serveEntryArgv,
  processModelPatch,
  quantiles,
  refusalOf,
  roleOf,
  rootEnd,
  stopChild,
  summarizeArm,
  summarizeLeaf,
  thrownCode,
  waitServeUrl,
  WARM_ROLE,
} from './switch-footprint-3980.js';
import type { Arm, ArmRound, RoleMem } from './switch-footprint-3980.js';
import {
  killOrphan,
  ORPHANING_SERVE_EXIT_CODE,
  rejectionSoonAfterExit,
  spawnOrphaningServe,
} from './serve-url.fixture.js';

const MEMINFO =
  'MemTotal:        8022000 kB\nMemFree:          100000 kB\nMemAvailable:    5120000 kB\n';

describe('kbField', () => {
  it('讀到 MemAvailable 與 VmRSS', () => {
    expect(kbField(MEMINFO, 'MemAvailable')).toBe(5_120_000);
    expect(kbField('Name:\tnode\nVmRSS:\t  40960 kB\n', 'VmRSS')).toBe(40_960);
  });
  it('找不到就拋，不當成 0', () => {
    expect(() => kbField(MEMINFO, 'VmRSS')).toThrow('找不到 VmRSS');
    expect(() => kbField('MemAvailableX: 1 kB\n', 'MemAvailable')).toThrow();
  });
});

describe('roleOf 與 leafRole', () => {
  it('照 cmdline 認角色', () => {
    expect(roleOf('/opt/run/harness/native/nexus-supervisor --run-dir x')).toBe('supervisor');
    expect(roleOf('/opt/run/harness/native/nexus-host --plugins p')).toBe('host');
    expect(roleOf('/x/nexus-sandbox-spawner')).toBe('spawner');
    expect(roleOf('/x/nexus-composition --tree t')).toBe('composition');
    expect(roleOf('node lib/front-process.js')).toBe('front');
    expect(roleOf('node lib/conversation-process.js --kernel')).toBe('conversation');
    expect(roleOf('node lib/serve.js --live')).toBe('serve');
    expect(roleOf('node lib/serve-in-process.js --live')).toBe('serve');
    expect(roleOf('node /opt/run/mcp-pool-stdio-server.js --tag single')).toBe('mcp-stdio');
    expect(roleOf('sh -c true')).toBe('other');
  });
  it('葉子角色：single 是 serve，per-thread 是對話行程', () => {
    expect(leafRole('single')).toBe('serve');
    expect(leafRole('per-thread')).toBe('conversation');
    expect(leafRole('per-thread-composition')).toBe('conversation');
  });
});

describe('census', () => {
  it('按角色加總，換成 MiB，附每個平均', () => {
    const roles = census([
      { pid: 1, cmd: 'node lib/serve.js', rssKiB: 102_400, pssKiB: 51_200 },
      { pid: 2, cmd: 'node lib/conversation-process.js', rssKiB: 204_800, pssKiB: 102_400 },
      { pid: 3, cmd: 'node lib/conversation-process.js', rssKiB: 102_400, pssKiB: 102_400 },
    ]);
    expect(roles.serve).toEqual({ count: 1, rssMiB: 100, pssMiB: 50, rssMiBEach: 100 });
    expect(roles.conversation).toEqual({ count: 2, rssMiB: 300, pssMiB: 200, rssMiBEach: 150 });
    expect(roles.supervisor).toBeUndefined();
  });

  it('預熱池裡還沒綁的對話行程照 pid 另列，不平均進綁了的', () => {
    const roles = census(
      [
        { pid: 2, cmd: 'node lib/conversation-process.js', rssKiB: 204_800, pssKiB: 102_400 },
        { pid: 3, cmd: 'node lib/conversation-process.js', rssKiB: 102_400, pssKiB: 51_200 },
      ],
      new Set([3]),
    );
    expect(roles.conversation).toEqual({ count: 1, rssMiB: 200, pssMiB: 100, rssMiBEach: 200 });
    expect(roles[WARM_ROLE]).toEqual({ count: 1, rssMiB: 100, pssMiB: 50, rssMiBEach: 100 });
  });
});

describe('quantiles', () => {
  it('空的回 null', () => {
    expect(quantiles([])).toBeNull();
  });
  it('最近秩法，不受輸入順序影響', () => {
    expect(quantiles([5, 1, 4, 2, 3])).toEqual({ n: 5, p50: 3, p90: 5, max: 5 });
    expect(quantiles([7])).toEqual({ n: 1, p50: 7, p90: 7, max: 7 });
    expect(quantiles(Array.from({ length: 10 }, (_, i) => 10 - i))).toEqual({
      n: 10,
      p50: 5,
      p90: 9,
      max: 10,
    });
  });
});

describe('事件判斷', () => {
  const frame = (method: string, namespace: unknown[], data: object | null): unknown => ({
    method,
    params: { namespace, data },
  });
  it('rootEnd 只認根圖的 completed／failed', () => {
    expect(rootEnd(frame('lifecycle', [], { event: 'completed', graph_name: 'root' }))).toBe(
      'completed',
    );
    expect(rootEnd(frame('lifecycle', [], { event: 'failed', graph_name: 'root' }))).toBe('failed');
    expect(rootEnd(frame('lifecycle', ['sub'], { event: 'completed', graph_name: 'root' }))).toBe(
      undefined,
    );
    expect(rootEnd(frame('lifecycle', [], { event: 'completed', graph_name: 'x' }))).toBe(
      undefined,
    );
    expect(rootEnd(frame('lifecycle', [], { event: 'started', graph_name: 'root' }))).toBe(
      undefined,
    );
    expect(rootEnd(frame('messages', [], { event: 'completed', graph_name: 'root' }))).toBe(
      undefined,
    );
    expect(rootEnd(frame('lifecycle', [], null))).toBe(undefined);
  });
  it('isRootDelta 只認 root 那一層（命名空間長度 ≤ 1）的文字片段', () => {
    const text = { event: 'content-block-delta', delta: { type: 'text-delta', text: '好' } };
    expect(isRootDelta(frame('messages', [], text))).toBe(true);
    expect(isRootDelta(frame('messages', ['agent:1'], text))).toBe(true);
    expect(isRootDelta(frame('messages', ['agent:1', 'tools:2'], text))).toBe(false);
    expect(isRootDelta({ method: 'messages', params: { data: text } })).toBe(false);
    expect(
      isRootDelta(
        frame('messages', [], { event: 'content-block-delta', delta: { type: 'reasoning-delta' } }),
      ),
    ).toBe(false);
    expect(isRootDelta(frame('messages', [], { event: 'message-start' }))).toBe(false);
    expect(isRootDelta(frame('custom', [], text))).toBe(false);
    expect(isRootDelta(frame('messages', [], null))).toBe(false);
  });
});

describe('被拒', () => {
  it('refusalOf：有錯誤碼回錯誤碼，受理回 undefined', () => {
    expect(refusalOf({ id: 1, error: { code: 'thread_at_capacity', message: '滿' } })).toBe(
      'thread_at_capacity',
    );
    expect(refusalOf({ id: 1, error: { message: '沒有碼' } })).toBe('{"message":"沒有碼"}');
    expect(refusalOf({ id: 1, result: { ok: true, value: { run_id: 'r' } } })).toBeUndefined();
    expect(refusalOf({ id: 1, error: null })).toBeUndefined();
    expect(refusalOf(null)).toBeUndefined();
  });
  it('thrownCode：訊息帶協定錯誤碼就只取碼，同一種拒絕歸成一個', () => {
    const at = (id: string): Error =>
      new Error(
        `下行被拒：{"type":"error","id":null,"error":"thread_at_capacity","message":"同時開著的 thread 已達上限（17／17），\\"${id}\\""}`,
      );
    expect(thrownCode(at('a'))).toBe('thrown:thread_at_capacity');
    expect(thrownCode(at('b'))).toBe(thrownCode(at('a')));
  });
  it('thrownCode：沒有錯誤碼就記訊息前段', () => {
    expect(thrownCode(new Error('503 Service Unavailable'))).toBe('thrown:503 Service Unavailable');
    expect(thrownCode('x'.repeat(200))).toBe(`thrown:${'x'.repeat(120)}`);
  });
});

describe('環境變數', () => {
  it('parseNs 收逗號分隔的正整數', () => {
    expect(parseNs('10,50,100')).toEqual([10, 50, 100]);
    expect(parseNs(' 3 ')).toEqual([3]);
    expect(() => parseNs('10,0')).toThrow('NS 只收');
    expect(() => parseNs('1.5')).toThrow();
    expect(() => parseNs('a')).toThrow();
  });
  it('parseArms 只收三臂', () => {
    expect(parseArms('single,per-thread')).toEqual(['single', 'per-thread']);
    expect(parseArms('per-thread-composition')).toEqual(['per-thread-composition']);
    expect(() => parseArms('single,composition')).toThrow('ARMS 只收');
  });
});

describe('每一臂的行程模型組態：對出貨的 cordis.serve.yml 疊 patch', () => {
  const temps = useTempDirs();
  const resolve = async (arm: Arm, patch = processModelPatch(arm)) => {
    const path = join(temps.tempDir('switch-footprint-'), 'patch.yml');
    await writeFile(path, patch === '' ? '[]' : patch);
    return resolveProcessModel({
      env: { NEXUS_AGENT_HOME: '/nonexistent-home' },
      platform: 'linux',
      argv: ['--patch', path],
      flag: 'per-thread',
    });
  };

  it('出貨開著組合模式：不寫這一列，per-thread 旗標會吃到它', async () => {
    expect(await resolve('per-thread', '')).toMatchObject({
      mode: 'per-thread',
      composition: true,
    });
  });
  it('per-thread 臂明寫關掉，per-thread-composition 臂開著，single 走測試入口', async () => {
    const perThread = await resolve('per-thread');
    expect(perThread.mode).toBe('per-thread');
    expect(perThread).not.toHaveProperty('composition');
    expect(await resolve('per-thread-composition')).toMatchObject({
      mode: 'per-thread',
      composition: true,
    });
    expect(processModelPatch('single')).toBe('');
    // single 臂不經啟動器：起行程內的測試入口。
    expect(serveEntryArgv('single')).toEqual(['lib/serve-in-process.js']);
    expect(processModelArgv('single')).toEqual([]);
    for (const arm of ['per-thread', 'per-thread-composition'] as const) {
      expect(serveEntryArgv(arm)).toEqual(['lib/serve.js']);
      expect(processModelArgv(arm)).toEqual(['--process-model', 'per-thread']);
    }
  });
});

describe('組合模式的觀測', () => {
  const SUP = '/opt/run/harness/native/nexus-supervisor --run-dir r --front f';
  const SUP_C = `${SUP} --composition /opt/run/harness/native/nexus-composition`;
  const COMP =
    '/opt/run/harness/native/nexus-composition --socket a --pair-socket b --leaf-socket c';
  const LEAF = 'node lib/conversation-process.js --socket s';
  const LEAF_P = 'node lib/conversation-process.js --socket c --pair-socket b';

  it('argvHas 看整個參數，per-thread 不會配到 per-thread-composition', () => {
    const cmd = 'node mcp-pool-stdio-server.ts --tag per-thread-composition';
    expect(argvHas(cmd, '--tag', 'per-thread')).toBe(false);
    expect(argvHas(cmd, '--tag', 'per-thread-composition')).toBe(true);
    expect(argvHas(SUP, '--composition')).toBe(false);
    expect(argvHas(SUP_C, '--composition')).toBe(true);
  });
  it('single 不記', () => {
    expect(observeComposition('single', [SUP_C, COMP, LEAF_P])).toBeUndefined();
  });
  it('要求跟觀測一致就放行', () => {
    const on = observeComposition('per-thread-composition', [SUP_C, COMP, LEAF_P, LEAF_P]);
    expect(on).toEqual({
      requested: true,
      supervisorFlag: true,
      compositionProcs: 1,
      leaves: 2,
      leavesWithPairSocket: 2,
    });
    expect(compositionMismatch(on ?? expect.fail())).toBeUndefined();
    const home =
      '/opt/run/harness/native/nexus-supervisor --run-dir /tmp/homes/per-thread-composition-3/run';
    expect(observeComposition('per-thread', [home, LEAF])?.supervisorFlag).toBe(false);
    const off = observeComposition('per-thread', [SUP, LEAF, LEAF]);
    expect(compositionMismatch(off ?? expect.fail())).toBeUndefined();
  });
  it('要求跟觀測對不上就回原因', () => {
    const cases: [Arm, string[]][] = [
      ['per-thread', [SUP_C, LEAF]],
      ['per-thread', [SUP, COMP, LEAF]],
      ['per-thread', [SUP, LEAF_P]],
      ['per-thread-composition', [SUP, COMP, LEAF_P]],
      ['per-thread-composition', [SUP_C, LEAF_P]],
      ['per-thread-composition', [SUP_C, COMP]],
      ['per-thread-composition', [SUP_C, COMP, LEAF_P, LEAF]],
    ];
    for (const [arm, cmds] of cases) {
      const o = observeComposition(arm, cmds) ?? expect.fail();
      expect(compositionMismatch(o), `${arm} ${cmds.join(' | ')}`).toContain('組合模式要求');
    }
  });
  it('assertCompositions：有一臂對不上就拋，訊息帶臂名；都對上或只有 single 不拋', () => {
    const ok = observeComposition('per-thread', [SUP, LEAF]);
    const bad = observeComposition('per-thread-composition', [SUP, LEAF]);
    expect(() =>
      assertCompositions({ single: undefined, 'per-thread': ok, 'per-thread-composition': bad }),
    ).toThrow(/^per-thread-composition：組合模式要求 true/);
    expect(() =>
      assertCompositions({
        single: undefined,
        'per-thread': ok,
        'per-thread-composition': observeComposition('per-thread-composition', [
          SUP_C,
          COMP,
          LEAF_P,
        ]),
      }),
    ).not.toThrow();
    expect(() => assertCompositions({ single: undefined })).not.toThrow();
  });
});

const role = (count: number, rssMiB: number, pssMiB: number): RoleMem => ({
  count,
  rssMiB,
  pssMiB,
  rssMiBEach: rssMiB / count,
});

function armRound(arm: Arm, over: Partial<ArmRound> = {}): ArmRound {
  const perThread = arm === 'per-thread';
  return {
    arm,
    readyMs: perThread ? [2500, 2600] : [1500, 1400],
    rolesAfterFirstTurn: perThread
      ? {
          serve: role(1, 60, 50),
          supervisor: role(1, 2, 1),
          front: role(1, 150, 120),
          conversation: role(1, 200, 150),
          [WARM_ROLE]: role(1, 120, 90),
        }
      : { serve: role(1, 380, 370) },
    opens: [
      { acceptMs: 40, firstTokenMs: 300, group: 'settled' },
      { acceptMs: 50, firstTokenMs: 310, group: 'settled' },
      { acceptMs: 45, firstTokenMs: 320, group: 'pairFirst', pair: 0 },
      { acceptMs: perThread ? 900 : 30, firstTokenMs: 400, group: 'pairSecond', pair: 0 },
      { acceptMs: 60, firstTokenMs: 330, group: 'pairFirst', pair: 1 },
      { acceptMs: perThread ? 1100 : 20, firstTokenMs: 500, group: 'pairSecond', pair: 1 },
    ],
    loads: [
      {
        n: 10,
        memAvailableNoServeKiB: 5_204_800,
        memAvailableBeforeKiB: 5_000_000,
        memAvailableAfterKiB: 4_897_600,
        memAvailableMinKiB: 4_795_200,
        threads: [
          { firstTokenMs: 250, outcome: 'completed' },
          { firstTokenMs: 350, outcome: 'completed' },
          { firstTokenMs: null, outcome: 'refused', refused: 'thread_at_capacity' },
          { firstTokenMs: null, outcome: 'refused', refused: 'thread_at_capacity' },
          { firstTokenMs: 900, outcome: 'failed' },
        ],
        roles: {},
      },
    ],
    ...over,
  };
}

describe('summarizeLeaf', () => {
  it('葉子單獨起每回合量一次，不分臂', () => {
    const run = { wallMs: 1200, loadMs: 130, rssMiB: 360, heapUsedMiB: 97, rows: 66 };
    expect(summarizeLeaf([run, { ...run, wallMs: 1000, rssMiB: 340 }])).toEqual({
      wallMs: { n: 2, p50: 1000, p90: 1200, max: 1200 },
      loadMs: { n: 2, p50: 130, p90: 130, max: 130 },
      rssMiB: { n: 2, p50: 340, p90: 360, max: 360 },
    });
  });
});

describe('summarizeArm：兩臂同一個形狀', () => {
  it('per-thread：監督行程有數字，開對話照條件分群，預熱行程另列，被拒的照碼數', () => {
    const s = summarizeArm('per-thread', [armRound('single'), armRound('per-thread')]);
    expect(s.rounds).toBe(1);
    expect(s.leaf).toEqual({
      role: 'conversation',
      inArmRssMiBEach: { n: 1, p50: 200, p90: 200, max: 200 },
      inArmPssMiBEach: { n: 1, p50: 150, p90: 150, max: 150 },
      warmRssMiBEach: { n: 1, p50: 120, p90: 120, max: 120 },
    });
    expect(s.supervisor).toEqual({
      rssMiB: { n: 1, p50: 2, p90: 2, max: 2 },
      pssMiB: { n: 1, p50: 1, p90: 1, max: 1 },
    });
    expect(s.serveReadyMs).toEqual({ n: 2, p50: 2500, p90: 2600, max: 2600 });
    expect(s.openAcceptMs).toEqual({
      settled: { n: 2, p50: 40, p90: 50, max: 50 },
      pairFirst: { n: 2, p50: 45, p90: 60, max: 60 },
      pairSecond: { n: 2, p50: 900, p90: 1100, max: 1100 },
    });
    expect([s.pairs, s.pairSecondSlower]).toEqual([2, 2]);
    expect(s.load).toEqual([
      {
        n: 10,
        memAvailableDropMiB: { n: 1, p50: 100, p90: 100, max: 100 },
        memAvailablePeakDropMiB: { n: 1, p50: 200, p90: 200, max: 200 },
        memAvailableDropFromNoServeMiB: { n: 1, p50: 300, p90: 300, max: 300 },
        firstTokenMs: { n: 3, p50: 350, p90: 900, max: 900 },
        admitted: [3],
        full: false,
        completed: 2,
        failed: 1,
        refused: 2,
        refusedCodes: ['thread_at_capacity'],
      },
    ]);
  });

  it('single：沒有監督行程與預熱行程填 null，成對的第二條不比第一條慢就照實數', () => {
    const s = summarizeArm('single', [
      armRound('single'),
      armRound('single'),
      armRound('per-thread'),
    ]);
    expect(s.rounds).toBe(2);
    expect(s.leaf.role).toBe('serve');
    expect(s.leaf.inArmRssMiBEach?.p50).toBe(380);
    expect(s.leaf.warmRssMiBEach).toBeNull();
    expect(s.supervisor).toBeNull();
    expect(s.openAcceptMs.pairSecond).toEqual({ n: 4, p50: 20, p90: 30, max: 30 });
    expect([s.pairs, s.pairSecondSlower]).toEqual([4, 0]);
    expect(Object.keys(s)).toEqual(
      Object.keys(summarizeArm('per-thread', [armRound('per-thread')])),
    );
  });

  it('缺一半的對不算進對數', () => {
    const s = summarizeArm('per-thread', [
      armRound('per-thread', {
        opens: [
          { acceptMs: 45, firstTokenMs: 320, group: 'pairFirst', pair: 0 },
          { acceptMs: 900, firstTokenMs: 400, group: 'pairSecond', pair: 0 },
          { acceptMs: 60, firstTokenMs: 330, group: 'pairFirst', pair: 1 },
        ],
      }),
    ]);
    expect([s.pairs, s.pairSecondSlower]).toEqual([1, 1]);
  });

  it('admitted 是每回合的條數，full 要每回合都 N 條全跑起來', () => {
    const load = (n: number, refused: number): ArmRound['loads'][number] => ({
      n,
      memAvailableNoServeKiB: 2048,
      memAvailableBeforeKiB: 1024,
      memAvailableAfterKiB: 0,
      memAvailableMinKiB: 0,
      threads: [
        ...Array.from({ length: n - refused }, () => ({
          firstTokenMs: 1,
          outcome: 'completed' as const,
        })),
        ...Array.from({ length: refused }, () => ({
          firstTokenMs: null,
          outcome: 'refused' as const,
          refused: 'thread_at_capacity',
        })),
      ],
      roles: {},
    });
    const s = summarizeArm('per-thread', [
      armRound('per-thread', { loads: [load(3, 0), load(5, 0)] }),
      armRound('per-thread', { loads: [load(3, 0), load(5, 2)] }),
    ]);
    expect(s.load.map((l) => [l.n, l.admitted, l.full])).toEqual([
      [3, [3, 3], true],
      [5, [5, 3], false],
    ]);
  });

  it('full：前一回合少一條、最後一回合全跑起來，也不算全跑起來', () => {
    const load = (n: number, refused: number): ArmRound['loads'][number] => ({
      n,
      memAvailableNoServeKiB: 2048,
      memAvailableBeforeKiB: 1024,
      memAvailableAfterKiB: 0,
      memAvailableMinKiB: 0,
      threads: Array.from({ length: n }, (_, i) =>
        i < n - refused
          ? { firstTokenMs: 1, outcome: 'completed' as const }
          : { firstTokenMs: null, outcome: 'refused' as const, refused: 'thread_at_capacity' },
      ),
      roles: {},
    });
    const s = summarizeArm('per-thread', [
      armRound('per-thread', { loads: [load(4, 1)] }),
      armRound('per-thread', { loads: [load(4, 0)] }),
    ]);
    expect(s.load.map((l) => [l.n, l.admitted, l.full])).toEqual([[4, [3, 4], false]]);
  });

  it('N 照數字排序，各 N 分開彙；葉子角色缺席時葉子普查是 null', () => {
    const load = (n: number): ArmRound['loads'][number] => ({
      n,
      memAvailableNoServeKiB: 2048,
      memAvailableBeforeKiB: 1024,
      memAvailableAfterKiB: 0,
      memAvailableMinKiB: 0,
      threads: [{ firstTokenMs: n, outcome: 'completed' }],
      roles: {},
    });
    const s = summarizeArm('per-thread', [
      armRound('per-thread', { loads: [load(100), load(10)], rolesAfterFirstTurn: {} }),
    ]);
    expect(s.load.map((l) => [l.n, l.firstTokenMs?.p50, l.memAvailableDropMiB?.p50])).toEqual([
      [10, 10, 1],
      [100, 100, 1],
    ]);
    expect(s.leaf.inArmRssMiBEach).toBeNull();
    expect(s.supervisor).toBeNull();
  });
});

/** 不自己結束的子行程的起法：vitest worker 不在時它自己結束。 */
const scriptArgv = (code: string): string[] => [...exitWithParentArgv(), '-e', code];

describe('stopChild', () => {
  const spawned: ChildProcess[] = [];
  afterEach(() => {
    for (const p of spawned.splice(0))
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  });
  const child = (code: string): ChildProcess => {
    const p = spawn(process.execPath, scriptArgv(code), { stdio: 'ignore' });
    spawned.push(p);
    return p;
  };
  const exited = (p: ChildProcess): Promise<unknown> =>
    new Promise((resolve) => p.once('exit', resolve));
  const within = (p: Promise<void>, ms: number): Promise<'stopped' | 'stuck'> =>
    Promise.race([
      p.then(() => 'stopped' as const),
      new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), ms)),
    ]);

  it('子行程自己先用 exit code 結束了，照樣返回', async () => {
    const p = child('process.exit(3)');
    await exited(p);
    expect(await within(stopChild(p, 15_000), 2000)).toBe('stopped');
  });

  it('子行程先被 signal 殺掉了（像 OOM），照樣返回', async () => {
    const p = child('setInterval(() => {}, 1000)');
    await new Promise((resolve) => p.once('spawn', resolve));
    const gone = exited(p);
    signalPid(p.pid ?? 0, 'SIGKILL');
    await gone;
    expect([p.exitCode, p.signalCode]).toEqual([null, 'SIGKILL']);
    expect(await within(stopChild(p, 15_000), 2000)).toBe('stopped');
  });

  it('還活著的子行程送 SIGTERM 收掉', async () => {
    const p = child('setInterval(() => {}, 1000)');
    await new Promise((resolve) => p.once('spawn', resolve));
    expect(await within(stopChild(p, 15_000), 5000)).toBe('stopped');
    expect(p.signalCode).toBe('SIGTERM');
  });

  it('不理 SIGTERM 的子行程，過了寬限改送 SIGKILL', async () => {
    const p = child("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await within(stopChild(p, 200), 5000)).toBe('stopped');
    expect(p.signalCode).toBe('SIGKILL');
  });
});

describe('onUnexpectedExit', () => {
  it('子行程已結束而孫行程還占著 stderr 時呼叫端才放進 stopping，仍記成非預期結束', async () => {
    const p = spawn(
      process.execPath,
      [
        '-e',
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 'ignore', 'inherit'] }).unref(); process.exit(0)",
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    p.stdout.resume();
    p.stderr.resume();
    const stopping = new Set<ChildProcess>();
    const recorded: unknown[] = [];
    onUnexpectedExit(p, stopping, (code, signal) => recorded.push({ code, signal }));
    let closed = false;
    const close = new Promise((resolve) => p.once('close', resolve)).then(() => {
      closed = true;
    });
    await new Promise((resolve) => p.once('exit', resolve));
    stopping.add(p);
    expect(closed).toBe(false);
    await close;
    expect(recorded).toEqual([{ code: 0, signal: null }]);
  });

  it('先放進 stopping 再結束的，不記', async () => {
    const p = spawn(process.execPath, scriptArgv('setInterval(() => {}, 1000)'), {
      stdio: 'ignore',
    });
    await new Promise((resolve) => p.once('spawn', resolve));
    const stopping = new Set<ChildProcess>([p]);
    const recorded: unknown[] = [];
    onUnexpectedExit(p, stopping, (code, signal) => recorded.push({ code, signal }));
    await stopChild(p, 15_000);
    expect(recorded).toEqual([]);
  });
});

describe('waitServeUrl', () => {
  const spawned: ChildProcess[] = [];
  afterEach(() => {
    for (const p of spawned.splice(0))
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  });
  const serve = (code: string) => {
    const p = spawn(process.execPath, scriptArgv(code), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawned.push(p);
    return p;
  };
  const ignore = (): void => {};

  it('switch-footprint 驅動：serve 沒印網址就結束而孫行程還占著 stdout 時，立刻帶結束碼與輸出報錯', async () => {
    let output = '';
    const p = spawnOrphaningServe(1);
    const url = waitServeUrl(p, 'per-thread', 5000, (chunk) => {
      output += chunk.toString();
    });
    try {
      const message = await rejectionSoonAfterExit(p, url);
      expect(message).toContain(
        `per-thread 結束 code=${String(ORPHANING_SERVE_EXIT_CODE)} signal=null`,
      );
      expect(message).toContain('orphan=');
    } finally {
      killOrphan(output);
    }
  });

  it('印出網址就回網址，原始輸出照樣交給呼叫端', async () => {
    let output = '';
    const p = serve(
      "process.stderr.write('nexus-agent 在 http://127.0.0.1:9003/\\n'); setInterval(() => {}, 1000)",
    );
    const url = await waitServeUrl(p, 'single', 5000, (chunk) => {
      output += chunk.toString();
    });
    expect(url).toBe('http://127.0.0.1:9003');
    expect(output).toBe('nexus-agent 在 http://127.0.0.1:9003/\n');
  });

  it('活著但一直沒印網址，到逾時才報錯', async () => {
    const p = serve('setInterval(() => {}, 1000)');
    await expect(waitServeUrl(p, 'single', 200, ignore)).rejects.toThrow(
      'single 0.2 秒內沒印出網址',
    );
  });

  it('spawn 失敗沒有 exit，靠 close 報錯', async () => {
    const p = spawn('/nonexistent/serve', [], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.once('error', ignore);
    await expect(waitServeUrl(p, 'single', 5000, ignore)).rejects.toThrow('single 結束 code=');
  });
});
