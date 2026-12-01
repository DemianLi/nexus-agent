import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ScriptedChatModel } from '../../scripted-model.js';
import type { ScriptedTurn } from '../../scripted-model.js';
import { L1_CASES } from './cases.js';
import { measureShippedComposition } from './composition.js';
import {
  formatBaseline,
  formatPaired,
  maxRequests,
  summarizeResult,
  trialsByCase,
} from './report.js';
import { l1DatasetVersion, parseL1ResultFile, runL1Trial, startL1ResultFile } from './run.js';
import type { L1Trial } from './run.js';
import type { L1Case } from './types.js';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const byId = (id: string): L1Case => L1_CASES.find((entry) => entry.id === id)!;
const model = (turns: readonly ScriptedTurn[]) => () => new ScriptedChatModel({ turns });

describe('runL1Trial（假模型跑出貨組裝）', () => {
  it('種檔、叫工具、讀終態、判過；記下常駐量與用量', async () => {
    const trial = await runL1Trial(byId('cap-edit-exact'), {
      createModel: model([
        {
          content: '先讀。',
          toolCalls: [{ name: 'read_file', args: { file_path: '/notes.md' } }],
          usage: { inputTokens: 100, outputTokens: 10 },
        },
        {
          content: '再改。',
          toolCalls: [
            {
              name: 'edit_file',
              args: { file_path: '/notes.md', old_string: '第一版', new_string: '第二版' },
            },
          ],
          usage: { inputTokens: 120, outputTokens: 12 },
        },
        { content: '改好了。', usage: { inputTokens: 140, outputTokens: 5 } },
      ]),
    });
    expect(trial.status).toBe('graded');
    expect(trial.pass).toBe(true);
    expect(trial.rounds).toBe(3);
    expect(trial.toolCalls).toBe(2);
    expect(trial.usage?.totalTokens).toBe(387);
    expect(trial.composition?.problems).toEqual([]);
    expect(trial.observation?.toolCalls.map((call) => call.name)).toEqual([
      'read_file',
      'edit_file',
    ]);
    expect(trial.observation?.toolCalls[1]?.args).toEqual({
      file_path: '/notes.md',
      old_string: '第一版',
      new_string: '第二版',
    });
    expect(trial.observation?.finalText).toBe('改好了。');
    const expected = await measureShippedComposition();
    expect(trial.composition?.toolBytes).toBe(expected.toolBytes);
  });

  it('沒做事：判沒過（終態沒改），不是資料損失', async () => {
    const trial = await runL1Trial(byId('cap-edit-exact'), {
      createModel: model([{ content: '好的。' }]),
    });
    expect(trial.status).toBe('graded');
    expect(trial.pass).toBe(false);
    expect(trial.checks?.some((check) => !check.pass && check.kind === 'calls')).toBe(true);
  });

  it('被迴圈上限切掉的 trial 也記下已叫的工具', async () => {
    const turn: ScriptedTurn = {
      content: '',
      toolCalls: [{ name: 'read_file', args: { file_path: '/notes.md' } }],
    };
    const trial = await runL1Trial(byId('cap-edit-exact'), {
      createModel: model([turn, turn, turn, turn, turn, turn]),
      recursionLimit: 14,
    });
    expect(trial.status).toBe('budget');
    expect(trial.observation?.toolCalls.length).toBeGreaterThan(0);
    expect(trial.observation?.toolCalls[0]).toEqual({
      name: 'read_file',
      args: { file_path: '/notes.md' },
    });
    expect(trial.toolCalls).toBe(trial.observation?.toolCalls.length);
  });

  it('模型端丟錯：資料損失（pass 是 null），不是沒完成', async () => {
    const trial = await runL1Trial(byId('cap-no-tool'), {
      createModel: model([{ content: '', error: 'upstream overloaded' }]),
    });
    expect(trial.status).toBe('excluded');
    expect(trial.pass).toBeNull();
    expect(trial.failure?.message).toContain('upstream overloaded');
  });
});

function recorded(
  caseId: string,
  sample: number,
  pass: boolean | null,
  tokens = 1000,
): L1Trial & { sample: number } {
  return {
    caseId,
    sample,
    status: pass === null ? 'excluded' : 'graded',
    pass,
    seconds: 10 + sample,
    rounds: 3,
    toolCalls: 2,
    usage: { inputTokens: tokens - 100, outputTokens: 100, totalTokens: tokens },
    composition: { systemBytes: 1861, toolBytes: 24035, problems: [] },
  };
}

function resultOf(rates: Record<string, boolean[]>, tokens = 1000) {
  const dir = mkdtempSync(join(tmpdir(), 'l1-result-'));
  temporary.push(dir);
  const ids = Object.keys(rates);
  const writer = startL1ResultFile(dir, {
    argv: ['--run'],
    dataset: { version: l1DatasetVersion(L1_CASES), caseIds: ids },
    settings: {
      modelId: 'test/model',
      samples: 4,
      recursionLimit: 40,
      deadlineMs: 300000,
      systemPromptVersion: 'abc',
    },
    composition: { systemBytes: 1861, toolBytes: 24035 },
  });
  for (const [caseId, list] of Object.entries(rates)) {
    list.forEach((pass, sample) => {
      const { sample: _s, ...trial } = recorded(caseId, sample, pass, tokens);
      writer.append(sample, trial);
    });
  }
  writer.finish();
  return parseL1ResultFile(readFileSync(writer.path, 'utf8'));
}

describe('結果檔記觀察', () => {
  it('trial 的工具呼叫、參數與最後回覆寫進檔、讀得回來', () => {
    const dir = mkdtempSync(join(tmpdir(), 'l1-result-'));
    temporary.push(dir);
    const writer = startL1ResultFile(dir, {
      argv: [],
      dataset: { version: 'v', caseIds: ['cap-todo'] },
      settings: {
        modelId: 'm',
        samples: 1,
        recursionLimit: 40,
        deadlineMs: 1,
        systemPromptVersion: 'x',
      },
      composition: { systemBytes: 1, toolBytes: 2 },
    });
    const { sample: _s, ...trial } = recorded('cap-todo', 0, true);
    writer.append(0, {
      ...trial,
      observation: {
        toolCalls: [{ name: 'write_todos', args: { todos: [] } }],
        finalText: '完成',
      },
    });
    writer.finish();
    const parsed = parseL1ResultFile(readFileSync(writer.path, 'utf8'));
    expect(parsed.trials[0]?.observation).toEqual({
      toolCalls: [{ name: 'write_todos', args: { todos: [] } }],
      finalText: '完成',
    });
  });
});

describe('結果檔與報表', () => {
  const base = resultOf({
    'cap-write-read': [true, true, true, true],
    'cap-edit-exact': [true, false, true, false],
    'reg-read-only': [false, false, false, false],
    'lang-short-chat': [true, true, false, true],
  });

  it('寫了再讀回來一致、有 footer', () => {
    expect(base.complete).toBe(true);
    expect(base.trials).toHaveLength(16);
    expect(base.header.composition).toEqual({ systemBytes: 1861, toolBytes: 24035 });
  });

  it('沒有 footer 的檔是沒跑完的', () => {
    const dir = mkdtempSync(join(tmpdir(), 'l1-result-'));
    temporary.push(dir);
    const writer = startL1ResultFile(dir, {
      argv: [],
      dataset: { version: 'v', caseIds: [] },
      settings: {
        modelId: 'm',
        samples: 1,
        recursionLimit: 40,
        deadlineMs: 1,
        systemPromptVersion: 'x',
      },
      composition: { systemBytes: 1, toolBytes: 2 },
    });
    expect(parseL1ResultFile(readFileSync(writer.path, 'utf8')).complete).toBe(false);
  });

  it('認不得的格式版號當場拋', () => {
    const text = '{"type":"header","tool":"eval:l1","formatVersion":99}';
    expect(() => parseL1ResultFile(text)).toThrow('格式版號');
  });

  it('彙總：完成率、資料損失不進分母、被切掉算沒完成', () => {
    const lossy = resultOf({ 'cap-write-read': [true, true] });
    const withLoss = {
      ...lossy,
      trials: [
        ...lossy.trials,
        recorded('cap-write-read', 2, null),
        { ...recorded('cap-write-read', 3, false), status: 'budget' as const },
      ],
    };
    const summary = summarizeResult(withLoss);
    expect(summary.excluded).toBe(1);
    expect(summary.budgetCut).toBe(1);
    expect(summary.completion).toBeCloseTo(2 / 3);
    expect(trialsByCase(withLoss).get('cap-write-read')).toEqual([true, true, false]);
  });

  it('基準線量表含完成率、pass^k、token、常駐量；Δ 寫出來源', () => {
    const text = formatBaseline(base);
    expect(text).toContain('完成率');
    expect(text).toContain('pass^k');
    expect(text).toContain('k=4');
    expect(text).toContain('24035 B');
    expect(summarizeResult(base).completion).toBeCloseTo((1 + 0.5 + 0 + 0.75) / 4);
  });

  it('成對比較：同一顆模型兩版，變差的題被點名；token 變少、過門檻才給綜合分', () => {
    const calm = {
      'cap-write-read': [true, true, true, true],
      'cap-edit-exact': [true, true, true, true],
      'reg-read-only': [false, false, false, false],
      'lang-short-chat': [true, true, true, false],
    };
    const calmBase = resultOf(calm);
    const worse = resultOf({ ...calm, 'cap-write-read': [false, false, false, false] });
    const bad = formatPaired(calmBase, worse);
    expect(bad).toContain('不過門檻');
    expect(bad).toContain('變差 cap-write-read');
    const leaner = resultOf(calm, 500);
    const good = formatPaired(calmBase, leaner);
    expect(good).toContain('過門檻');
    expect(good).not.toContain('不過門檻');
    expect(good).toContain('綜合分 1.400');
  });
});

describe('請求數', () => {
  it('題數 × K × 每題輪數上限（40 個 super-step ≈ 8 輪）', () => {
    expect(maxRequests(24, 1)).toBe(24 * 8);
    expect(maxRequests(24, 5)).toBe(24 * 5 * 8);
  });
});
