import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { shippedServePlugins } from '../../fixtures.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import {
  AIRLINE_DOMAIN_PACK,
  loadTau2Plugins,
  POLICY_SKILL_PATH,
  tau2Patch,
} from './composition.js';
import { FIXTURE_DOMAIN, fixtureDriver } from './driver.fixture.js';
import { driverEnvironment } from './driver-process.js';
import { compositionBytes, composeTau2, measureTokens } from './measure.js';
import { formatReport, parseResultFile, startResultFile, summarize } from './report.js';
import type { Tau2TrialLine } from './report.js';
import { assertSplitsMatch, HOLDOUT_TASKS, selectTasks, TUNE_TASKS } from './splits.js';
import { runTau2Suite } from './suite.js';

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

describe('切分', () => {
  it('調整集與保留集不重疊，合起來是 50 題', () => {
    expect(new Set([...TUNE_TASKS, ...HOLDOUT_TASKS]).size).toBe(50);
    expect([TUNE_TASKS.length, HOLDOUT_TASKS.length]).toEqual([30, 20]);
    expect(selectTasks('holdout')).toBe(HOLDOUT_TASKS);
    expect(selectTasks('2, 6')).toEqual(['2', '6']);
    expect(() => selectTasks('50')).toThrow('50');
  });

  it('τ² 的切分不同就停', () => {
    expect(() =>
      assertSplitsMatch({ train: [...TUNE_TASKS], test: [...HOLDOUT_TASKS] }),
    ).not.toThrow();
    expect(() => assertSplitsMatch(FIXTURE_DOMAIN.splits)).toThrow('splits.ts');
  });
});

describe('組裝與量測', () => {
  it('出貨清單少了要改的列就停', async () => {
    const shipped = await shippedServePlugins();
    expect(() =>
      tau2Patch(
        shipped.filter((entry) => entry.id !== 'time-context'),
        'http://127.0.0.1:1/mcp',
      ),
    ).toThrow('time-context');
  });

  it('拿掉的兩列標成停用，領域 MCP 那一列在', async () => {
    const plugins = await loadTau2Plugins('http://127.0.0.1:1/mcp');
    const disabled = plugins.filter((entry) => entry.disabled === true).map((entry) => entry.id);
    expect(disabled).toEqual(expect.arrayContaining(['time-context', 'ask-user']));
    expect(disabled).not.toContain('tau2-airline-mcp');
    expect(plugins.map((entry) => entry.id)).toContain('tau2-airline-mcp');
  });

  it('領域包走 system-prompt 的 domainPack，出貨的核心照開', async () => {
    const plugins = await loadTau2Plugins('http://127.0.0.1:1/mcp');
    expect(plugins.find((entry) => entry.id === 'system-prompt')?.config).toMatchObject({
      core: true,
      domainPack: AIRLINE_DOMAIN_PACK,
    });
    const { systemText } = await composeTau2(FIXTURE_DOMAIN);
    expect(systemText).toContain('<role>');
    expect(systemText).toContain(`<domain_pack>\n${AIRLINE_DOMAIN_PACK}\n</domain_pack>`);
  });

  it('不放政策 skill 時，量到的組成也沒有它', async () => {
    expect((await composeTau2(FIXTURE_DOMAIN)).systemText).toContain(POLICY_SKILL_PATH);
    expect((await composeTau2(FIXTURE_DOMAIN, undefined, true)).systemText).not.toContain(
      POLICY_SKILL_PATH,
    );
  });

  it('內建工具與 MCP 工具分開量', async () => {
    const composition = await composeTau2(FIXTURE_DOMAIN);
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
