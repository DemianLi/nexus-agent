import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { shippedServePlugins } from '../../fixtures.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import { checkDomain, countLine, domainOf } from './cli-domain.js';
import { loadTau2Plugins, tau2Patch } from './composition.js';
import {
  AIRLINE,
  assertSplitsMatch,
  BANKING_KNOWLEDGE,
  domainByName,
  policySkillPath,
  selectTasks,
} from './domains.js';
import { FIXTURE_DOMAIN, fixtureDriver } from './driver.fixture.js';
import { driverEnvironment } from './driver-process.js';
import { liveHeader } from './live.js';
import type { Tau2LiveOptions } from './live.js';
import { compositionBytes, composeTau2, measureTokens } from './measure.js';
import { formatReport, parseResultFile, startResultFile, summarize } from './report.js';
import type { Tau2TrialLine } from './report.js';
import { BANKING_HOLDOUT_TASKS, BANKING_TUNE_TASKS, HOLDOUT_TASKS, TUNE_TASKS } from './splits.js';
import { runTau2Suite } from './suite.js';
import { hasViolation } from './trial.js';

const SIZES = { system: 1, builtinTools: 2, mcpTools: 3 };
const USER = { model: 'unused', apiBase: 'http://127.0.0.1:1' };

const line = (sample: number, over: Partial<Tau2TrialLine>): Tau2TrialLine => ({
  type: 'trial',
  sample,
  taskId: '2',
  status: 'graded',
  pass: true,
  violations: { unconfirmedWrites: 0, textWithToolCall: 0, parallelToolCalls: 0 },
  replies: { total: 2, nonZhTw: 0, empty: 0 },
  readPolicy: true,
  modelCalls: 3,
  seconds: 1,
  ...over,
});

describe('報告', () => {
  it('pass^1 逐次算；通過但違規與非繁中都有分子分母；資料損失不進分母', () => {
    const summary = summarize([
      line(1, {}),
      line(1, {
        violations: { unconfirmedWrites: 1, textWithToolCall: 0, parallelToolCalls: 0 },
      }),
      line(2, { pass: false, replies: { total: 2, nonZhTw: 1, empty: 0 } }),
      line(2, {}),
      line(2, { status: 'excluded', pass: null }),
    ]);

    expect(summary.passPerSample).toEqual([1, 0.5]);
    expect(summary.passMean).toBe(0.75);
    expect(summary.passStdDev).toBeCloseTo(0.3536, 3);
    expect(summary).toMatchObject({
      judged: 4,
      passed: 3,
      excluded: 1,
      passedWithViolation: 1,
      replies: 8,
      nonZhTwReplies: 1,
    });
  });

  it('跑一輪：寫結果檔、讀回來出得了報告', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nexus-tau2-test-'));
    try {
      const writer = startResultFile(dir, {
        argv: [],
        agentModel: 'a',
        userModel: 'u',
        taskSet: '2',
        taskIds: ['2'],
        samples: 2,
        seed: 300,
        withoutPolicySkill: false,
        systemPromptVersion: 'x',
        bytes: SIZES,
        tokens: SIZES,
      });
      const { stoppedByCap } = await runTau2Suite({
        taskIds: ['2'],
        samples: 2,
        spec: AIRLINE,
        domain: FIXTURE_DOMAIN,
        seed: 300,
        user: USER,
        createModel: () => new ScriptedChatModel({ turns: [{ content: '您好。' }] }),
        startDriver: () => fixtureDriver(['你好']),
        overflowed: () => false,
        onTrial: (sample, trial) => writer.append(sample, trial),
      });
      writer.finish({ approvedRequests: 10, sentRequests: 2, stoppedByCap });

      const result = parseResultFile(await readFile(writer.path, 'utf8'));
      expect(result.trials.map((trial) => [trial.sample, trial.status])).toEqual([
        [1, 'graded'],
        [2, 'graded'],
      ]);
      expect(formatReport(result)).toContain('請求 2／核可 10');
      expect(formatReport(result)).toContain('系統提示詞 1、內建工具 2、MCP 工具 3');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('請求上限用完：那一題記資料損失，後面不跑', async () => {
    const seen: unknown[] = [];
    const { stoppedByCap } = await runTau2Suite({
      taskIds: ['2', '6'],
      samples: 3,
      spec: AIRLINE,
      domain: FIXTURE_DOMAIN,
      seed: 300,
      user: USER,
      createModel: () => new ScriptedChatModel({ turns: [{ content: '您好。' }] }),
      startDriver: () => fixtureDriver(['你好']),
      overflowed: () => true,
      onTrial: (_sample, trial) => seen.push([trial.taskId, trial.status, trial.pass]),
    });

    expect(stoppedByCap).toBe(true);
    expect(seen).toEqual([['2', 'excluded', null]]);
  });
});

describe('報告的領域', () => {
  const header = {
    type: 'header',
    formatVersion: 1,
    tool: 'eval:tau2',
    startedAt: 'x',
    provenance: {},
    argv: [],
    agentModel: 'a',
    userModel: 'u',
    taskSet: 'holdout',
    taskIds: ['2'],
    samples: 1,
    seed: 300,
    withoutPolicySkill: false,
    systemPromptVersion: 'x',
    bytes: SIZES,
  };
  const report = (extra: object, ...trials: Tau2TrialLine[]): string =>
    formatReport(
      parseResultFile(
        [{ ...header, ...extra }, ...trials].map((row) => JSON.stringify(row)).join('\n'),
      ),
    );

  it('沒有領域欄的舊檔當成 airline', () => {
    const text = report(
      {},
      line(1, {
        violations: { unconfirmedWrites: 1, textWithToolCall: 0, parallelToolCalls: 0 },
      }),
    );
    expect(text).toContain('τ² airline：');
    expect(text).toContain('佔通過的 100.0%（1/1）');
    expect(text).toContain('沒先取得同意就寫入 1');
    expect(text).not.toContain('查文件');
  });

  it('banking 的三種過程違規是不適用，不是 0', () => {
    const text = report(
      { domain: 'banking_knowledge', retrieval: 'bm25' },
      line(1, { violations: null }),
    );
    expect(text).toContain('τ² banking_knowledge：');
    expect(text).toContain('查文件：bm25');
    expect(text).toContain('終態通過、但過程違規：不適用');
    expect(text).toContain('沒先取得同意就寫入、邊說話邊呼叫、一次多支呼叫：不適用');
    expect(text).not.toContain('沒先取得同意就寫入 0');
  });

  it('banking 一題都沒跑完，也是不適用', () => {
    expect(report({ domain: 'banking_knowledge' })).toContain('終態通過、但過程違規：不適用');
  });
});

describe('選領域', () => {
  it('沒給 --domain 是 airline，給了就用給的', () => {
    expect(domainOf([])).toBe(AIRLINE);
    expect(domainOf(['--domain', 'banking_knowledge'])).toBe(BANKING_KNOWLEDGE);
    expect(countLine([])).toContain('564 = 20 題');
    expect(countLine(['--domain', 'banking_knowledge'])).toContain('1348 = 32 題');
  });

  it('要量過程違規的領域沒有 write 工具就停，不量的照過', () => {
    const readOnly = FIXTURE_DOMAIN.tools.filter((tool) => tool.type !== 'write');
    const described = (splits: Readonly<Record<string, readonly string[]>>) => ({
      ...FIXTURE_DOMAIN,
      tools: readOnly,
      splits: Object.fromEntries(Object.entries(splits).map(([key, ids]) => [key, [...ids]])),
    });
    expect(() => checkDomain(AIRLINE, described(AIRLINE.expectedSplits))).toThrow('write');
    expect(() =>
      checkDomain(BANKING_KNOWLEDGE, described(BANKING_KNOWLEDGE.expectedSplits)),
    ).not.toThrow();
  });

  it.each([
    [AIRLINE, undefined],
    [BANKING_KNOWLEDGE, 'bm25'],
  ])('結果檔檔頭記領域與查文件的方式：$name', (spec, retrieval) => {
    const options = {
      spec,
      argv: [],
      agentModel: 'a',
      userModel: 'u',
      taskSet: 'holdout',
      taskIds: ['2'],
      samples: 1,
      seed: 300,
      withoutPolicySkill: false,
    } as unknown as Tau2LiveOptions;
    const header = liveHeader(options, { systemText: 's', builtinTools: [], mcpTools: [] }, SIZES);
    expect(header.domain).toBe(spec === AIRLINE ? 'airline' : 'banking_knowledge');
    expect(header.retrieval).toBe(retrieval);
    expect('retrieval' in header).toBe(retrieval !== undefined);
  });

  it('兩個領域的 tune、holdout、題號清單', () => {
    expect(selectTasks(AIRLINE, 'tune')).toBe(TUNE_TASKS);
    expect(selectTasks(BANKING_KNOWLEDGE, 'tune')).toBe(BANKING_TUNE_TASKS);
    expect(selectTasks(BANKING_KNOWLEDGE, 'holdout')).toBe(BANKING_HOLDOUT_TASKS);
    expect(selectTasks(BANKING_KNOWLEDGE, 'task_001, task_002')).toEqual(['task_001', 'task_002']);
    expect(() => selectTasks(BANKING_KNOWLEDGE, '2')).toThrow('2');
  });

  it('不適用的違規不算違規', () => {
    expect(hasViolation(null)).toBe(false);
    expect(hasViolation({ unconfirmedWrites: 1, textWithToolCall: 0, parallelToolCalls: 0 })).toBe(
      true,
    );
  });
});

describe('切分', () => {
  it('調整集與保留集不重疊，合起來是 50 題', () => {
    expect(new Set([...TUNE_TASKS, ...HOLDOUT_TASKS]).size).toBe(50);
    expect([TUNE_TASKS.length, HOLDOUT_TASKS.length]).toEqual([30, 20]);
    expect(selectTasks(AIRLINE, 'holdout')).toBe(HOLDOUT_TASKS);
    expect(selectTasks(AIRLINE, '2, 6')).toEqual(['2', '6']);
    expect(() => selectTasks(AIRLINE, '50')).toThrow('50');
  });

  it('τ² 的切分不同就停', () => {
    expect(() =>
      assertSplitsMatch(AIRLINE, { train: [...TUNE_TASKS], test: [...HOLDOUT_TASKS] }),
    ).not.toThrow();
    expect(() => assertSplitsMatch(AIRLINE, FIXTURE_DOMAIN.splits)).toThrow('splits.ts');
  });

  it('banking 的兩組照雜湊排序切，task_102 不收', () => {
    // 題號清單另外寫一次：τ² v2.0.0 的 97 題是 1 到 102 扣掉這五個號碼。
    const gaps = new Set([9, 11, 13, 30, 42]);
    const all = Array.from({ length: 102 }, (_, index) => index + 1)
      .filter((number) => !gaps.has(number))
      .map((number) => `task_${String(number).padStart(3, '0')}`);
    const digest = (id: string): string =>
      createHash('sha256').update(`nexus-banking-v1:${id}`).digest('hex');
    const ordered = all
      .filter((id) => id !== 'task_102')
      .sort((a, b) => digest(a).localeCompare(digest(b)));

    expect([...BANKING_TUNE_TASKS].sort()).toEqual(ordered.slice(0, 64).sort());
    expect([...BANKING_HOLDOUT_TASKS].sort()).toEqual(ordered.slice(64).sort());
    expect([...(BANKING_KNOWLEDGE.expectedSplits['all'] ?? [])].sort()).toEqual(all);
    expect(() => selectTasks(BANKING_KNOWLEDGE, 'task_102')).toThrow('task_102');
  });

  it('τ² 少給一題或多給一題就停', () => {
    const all = BANKING_KNOWLEDGE.expectedSplits['all'] ?? [];
    expect(() => assertSplitsMatch(BANKING_KNOWLEDGE, { all: [...all] })).not.toThrow();
    expect(() => assertSplitsMatch(BANKING_KNOWLEDGE, { all: all.slice(1) })).toThrow('splits.ts');
    expect(() => assertSplitsMatch(BANKING_KNOWLEDGE, { all: [...all, 'task_103'] })).toThrow(
      'splits.ts',
    );
  });

  it('認不得的領域就停', () => {
    expect(domainByName('airline')).toBe(AIRLINE);
    expect(domainByName('banking_knowledge')).toBe(BANKING_KNOWLEDGE);
    expect(() => domainByName('retail')).toThrow('retail');
  });
});

describe('組裝與量測', () => {
  it('出貨清單少了要改的列就停', async () => {
    const shipped = await shippedServePlugins();
    expect(() =>
      tau2Patch(
        AIRLINE,
        shipped.filter((entry) => entry.id !== 'time-context'),
        'http://127.0.0.1:1/mcp',
      ),
    ).toThrow('time-context');
  });

  it('拿掉的兩列標成停用，領域 MCP 那一列在', async () => {
    const plugins = await loadTau2Plugins(AIRLINE, 'http://127.0.0.1:1/mcp');
    const disabled = plugins.filter((entry) => entry.disabled === true).map((entry) => entry.id);
    expect(disabled).toEqual(expect.arrayContaining(['time-context', 'ask-user']));
    expect(disabled).not.toContain('tau2-airline-mcp');
    expect(plugins.map((entry) => entry.id)).toContain('tau2-airline-mcp');
  });

  it('領域包走 system-prompt 的 domainPack，出貨的核心照開', async () => {
    const plugins = await loadTau2Plugins(AIRLINE, 'http://127.0.0.1:1/mcp');
    expect(plugins.find((entry) => entry.id === 'system-prompt')?.config).toMatchObject({
      core: true,
      domainPack: AIRLINE.domainPack,
    });
    const { systemText } = await composeTau2(AIRLINE, FIXTURE_DOMAIN);
    expect(systemText).toContain('<role>');
    expect(systemText).toContain(`<domain_pack>\n${AIRLINE.domainPack}\n</domain_pack>`);
  });

  it('不放政策 skill 時，量到的組成也沒有它', async () => {
    expect((await composeTau2(AIRLINE, FIXTURE_DOMAIN)).systemText).toContain(
      policySkillPath(AIRLINE),
    );
    expect((await composeTau2(AIRLINE, FIXTURE_DOMAIN, undefined, true)).systemText).not.toContain(
      policySkillPath(AIRLINE),
    );
  });

  it('banking 用自己的 MCP 名稱、政策 skill 與領域包', async () => {
    const composition = await composeTau2(BANKING_KNOWLEDGE, FIXTURE_DOMAIN);
    expect(composition.systemText).toContain('/shared/skills/bank-policy/SKILL.md');
    expect(composition.systemText).toContain(BANKING_KNOWLEDGE.domainPack);
    expect(composition.systemText).not.toContain('airline');
    expect(JSON.stringify(composition.mcpTools)).toContain('mcp__bank__cancel_reservation');
    expect(composition.mcpTools).toHaveLength(2);
  });

  it('內建工具與 MCP 工具分開量', async () => {
    const composition = await composeTau2(AIRLINE, FIXTURE_DOMAIN);
    expect(composition.mcpTools).toHaveLength(2);
    expect(composition.builtinTools.length).toBeGreaterThan(0);
    expect(compositionBytes(composition).system).toBeGreaterThan(0);
  });

  it('token 由逐段累加的 prompt_tokens 相減', async () => {
    const answers = [10, 110, 310, 360];
    const sizes = await measureTokens(
      { systemText: 's', builtinTools: [{}], mcpTools: [{}] },
      { baseUrl: 'http://127.0.0.1:1', apiKey: 'test', model: 'm' },
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ usage: { prompt_tokens: answers.shift() } })),
        ),
    );
    expect(sizes).toEqual({ system: 100, builtinTools: 200, mcpTools: 50 });
  });
});

describe('τ² 子行程的環境', () => {
  it('只帶要用的幾項；別的憑證不跟進去，下載開關關著', () => {
    const env = driverEnvironment(
      { PATH: '/bin', NVIDIA_API_KEY: 'a', LANGSMITH_API_KEY: 'b', HTTPS_PROXY: 'c' },
      undefined,
    );
    expect(Object.keys(env).sort()).toEqual([
      'HF_HUB_OFFLINE',
      'LITELLM_LOCAL_MODEL_COST_MAP',
      'NO_PROXY',
      'PATH',
      'PYTHONDONTWRITEBYTECODE',
    ]);
    expect(env).toMatchObject({
      HF_HUB_OFFLINE: '1',
      LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      PYTHONDONTWRITEBYTECODE: '1',
    });
  });
});
