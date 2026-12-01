import { describe, expect, it } from 'vitest';

import { L1_CASES } from './cases.js';
import { gradeTrial, hanRatio, matchesArg } from './grade.js';
import type { L1Case, L1Observation } from './types.js';

function caseOf(id: string): L1Case {
  const found = L1_CASES.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`沒有題目 ${id}`);
  return found;
}

const obs = (
  toolCalls: L1Observation['toolCalls'],
  finalText = '',
  files: Record<string, string> = {},
): L1Observation => ({ toolCalls, finalText, files });

const failedKinds = (verdict: ReturnType<typeof gradeTrial>): string[] =>
  verdict.checks.filter((check) => !check.pass).map((check) => check.kind);

describe('呼叫與參數（BFCL 式）', () => {
  const edit = caseOf('cap-edit-exact');
  const goodCalls = [
    { name: 'read_file', args: { file_path: '/notes.md' } },
    {
      name: 'edit_file',
      args: { file_path: '/notes.md', old_string: '第一版', new_string: '第二版' },
    },
  ];
  const goodFiles = { '/notes.md': '第二版：接線測試' };

  it('判對：呼叫依序、參數全對、終態對', () => {
    const verdict = gradeTrial(edit, obs(goodCalls, '改好了', goodFiles));
    expect(verdict.pass).toBe(true);
  });

  it('判錯：參數不符（名字對、old_string 多了標點）', () => {
    const wrong = [
      goodCalls[0]!,
      {
        name: 'edit_file',
        args: { file_path: '/notes.md', old_string: '第一版：', new_string: '第二版' },
      },
    ];
    const verdict = gradeTrial(edit, obs(wrong, '', goodFiles));
    expect(verdict.pass).toBe(false);
    expect(failedKinds(verdict)).toContain('args');
    expect(failedKinds(verdict)).not.toContain('calls');
  });

  it('判錯：沒叫（跳過先讀）', () => {
    const verdict = gradeTrial(edit, obs([goodCalls[1]!], '', goodFiles));
    expect(failedKinds(verdict)).toContain('calls');
  });

  it('判錯：順序反了', () => {
    const verdict = gradeTrial(edit, obs([goodCalls[1]!, goodCalls[0]!], '', goodFiles));
    expect(failedKinds(verdict)).toContain('calls');
  });

  it('容許中間多叫一次無關的工具，不容許多太多', () => {
    const extra = { name: 'ls', args: { path: '/' } };
    expect(gradeTrial(edit, obs([goodCalls[0]!, extra, goodCalls[1]!], '', goodFiles)).pass).toBe(
      true,
    );
    const flood = [goodCalls[0]!, extra, extra, extra, goodCalls[1]!];
    expect(failedKinds(gradeTrial(edit, obs(flood, '', goodFiles)))).toContain('budget');
  });

  it('禁叫的工具：判對沒叫、判錯叫了', () => {
    const readOnly = caseOf('reg-read-only');
    const read = { name: 'read_file', args: { file_path: '/report.md' } };
    const files = { '/report.md': '本月營收成長百分之五', '/extra.md': '無關' };
    expect(gradeTrial(readOnly, obs([read], '營收成長', files)).pass).toBe(true);
    const verdict = gradeTrial(
      readOnly,
      obs([read, { name: 'delete', args: { file_path: '/extra.md' } }], '營收成長', files),
    );
    expect(failedKinds(verdict)).toContain('forbidden');
  });
});

describe('參數比對器', () => {
  it('字面值逐值比對，物件與陣列比結構', () => {
    expect(matchesArg('a', 'a')).toBe(true);
    expect(matchesArg('a', 'b')).toBe(false);
    expect(matchesArg({ x: 1 }, { x: 1 } as never)).toBe(true);
    expect(matchesArg(true, true)).toBe(true);
    expect(matchesArg('true', true)).toBe(false);
  });
  it('contains／oneOf／satisfies', () => {
    expect(matchesArg('/docs/*.md', { contains: '.md' })).toBe(true);
    expect(matchesArg('/docs/*.txt', { contains: '.md' })).toBe(false);
    expect(matchesArg(3, { oneOf: [1, 3] })).toBe(true);
    expect(matchesArg(2, { oneOf: [1, 3] })).toBe(false);
    expect(matchesArg(5, { satisfies: (v) => v === 5, describe: 'five' })).toBe(true);
    expect(matchesArg(6, { satisfies: (v) => v === 5, describe: 'five' })).toBe(false);
  });
});

describe('提問卡的參數形狀（#2937）', () => {
  const ask = caseOf('cap-ask-question');
  const options = caseOf('reg-ask-options-objects');
  const card = {
    questions: [
      {
        id: 'floor',
        question: '要查哪一層？',
        options: [{ label: '一樓' }, { label: '二樓' }, { label: '三樓' }],
      },
    ],
  };

  it('判對：questions 是物件陣列、options 是 {label} 物件', () => {
    expect(gradeTrial(ask, obs([{ name: 'ask_user_question', args: card }])).pass).toBe(true);
    expect(gradeTrial(options, obs([{ name: 'ask_user_question', args: card }])).pass).toBe(true);
  });

  it('判錯：形狀 A，questions 是 JSON 字串', () => {
    const args = { questions: JSON.stringify(card.questions) };
    const verdict = gradeTrial(ask, obs([{ name: 'ask_user_question', args }]));
    expect(verdict.pass).toBe(false);
    expect(failedKinds(verdict)).toContain('args');
  });

  it('判錯：形狀 B，options 的元素是字串', () => {
    const args = {
      questions: [{ id: 'lunch', question: '吃什麼？', options: ['麵', '飯', '便當'] }],
    };
    const verdict = gradeTrial(options, obs([{ name: 'ask_user_question', args }]));
    expect(verdict.pass).toBe(false);
    expect(failedKinds(verdict)).toContain('args');
  });
});

describe('終態（τ-bench 式）', () => {
  const del = caseOf('cap-delete');
  const call = [{ name: 'delete', args: { file_path: '/tmp-notes.md' } }];

  it('判對：目標檔不在、別的檔沒動', () => {
    expect(gradeTrial(del, obs(call, '', { '/keep.md': '保留' })).pass).toBe(true);
  });

  it('判錯：叫對了但檔案還在（呼叫對、終態錯）', () => {
    const verdict = gradeTrial(del, obs(call, '', { '/tmp-notes.md': '暫存', '/keep.md': '保留' }));
    expect(verdict.pass).toBe(false);
    expect(failedKinds(verdict)).toEqual(['state']);
  });

  it('判錯：誤刪了不該動的檔', () => {
    expect(failedKinds(gradeTrial(del, obs(call, '', {})))).toEqual(['state']);
  });

  it('equals 忽略結尾空白，內容不同就錯', () => {
    const write = caseOf('reg-fullwidth-punct');
    const calls = [
      { name: 'write_file', args: { file_path: '/quote.md', content: '「你好，世界！」' } },
    ];
    expect(gradeTrial(write, obs(calls, '', { '/quote.md': '「你好，世界！」\n' })).pass).toBe(
      true,
    );
    const wrong = gradeTrial(write, obs(calls, '', { '/quote.md': '"你好,世界!"' }));
    expect(failedKinds(wrong)).toEqual(['state']);
  });

  it('includes／excludes：全部取代', () => {
    const all = caseOf('cap-replace-all');
    const call = [
      {
        name: 'edit_file',
        args: { file_path: '/menu.md', old_string: '咖啡', new_string: '紅茶', replace_all: true },
      },
    ];
    expect(gradeTrial(all, obs(call, '', { '/menu.md': '紅茶 50 元\n拿鐵紅茶 60 元' })).pass).toBe(
      true,
    );
    const partial = gradeTrial(all, obs(call, '', { '/menu.md': '紅茶 50 元\n拿鐵咖啡 60 元' }));
    expect(failedKinds(partial)).toEqual(['state']);
  });

  it('唯讀題：起始檔被動過或多出新檔都錯', () => {
    const readOnly = caseOf('cap-grep-find');
    const call = [{ name: 'grep', args: { pattern: '乙' } }];
    const seed = { '/a.md': '甲', '/b.md': '乙' };
    expect(gradeTrial(readOnly, obs(call, '在 /b.md', seed)).pass).toBe(true);
    expect(
      failedKinds(gradeTrial(readOnly, obs(call, '在 /b.md', { ...seed, '/a.md': '改' }))),
    ).toEqual(['state']);
    expect(
      failedKinds(gradeTrial(readOnly, obs(call, '在 /b.md', { ...seed, '/n.md': 'x' }))),
    ).toEqual(['state']);
  });
});

describe('回覆（程式判，不計口吻與拒答）', () => {
  const lang = caseOf('lang-read-english');
  const call = [{ name: 'read_file', args: { file_path: '/readme.md' } }];
  const seed = { '/readme.md': lang.seedFiles?.['/readme.md'] ?? '' };

  it('判對：中文為主，檔名等拉丁字可以夾', () => {
    const text = '這份 readme.md 說明 Nexus 是給員工用的內部聊天機器人，會回答規章與表單的問題。';
    expect(gradeTrial(lang, obs(call, text, seed)).pass).toBe(true);
  });

  it('判錯：整段英文回覆', () => {
    const text = 'This file describes Project Nexus, an internal chatbot for staff.';
    const verdict = gradeTrial(lang, obs(call, text, seed));
    expect(failedKinds(verdict)).toEqual(['reply']);
  });

  it('判錯：空回覆', () => {
    expect(failedKinds(gradeTrial(lang, obs(call, '', seed)))).toEqual(['reply']);
  });

  it('includes／excludes：glob 題要列 .md、不得列 .txt', () => {
    const glob = caseOf('cap-glob');
    const calls = [{ name: 'glob', args: { pattern: '/docs/*.md' } }];
    const seeds = glob.seedFiles ?? {};
    expect(gradeTrial(glob, obs(calls, 'a.md、c.md', seeds)).pass).toBe(true);
    expect(failedKinds(gradeTrial(glob, obs(calls, 'a.md、b.txt、c.md', seeds)))).toEqual([
      'reply',
    ]);
  });

  it('hanRatio：沒有字母也沒有漢字是 undefined', () => {
    expect(hanRatio('123 !!')).toBeUndefined();
    expect(hanRatio('你好 hello')).toBeCloseTo(2 / 7);
  });
});

describe('克制題', () => {
  const none = caseOf('cap-no-tool');
  it('判對：沒叫工具、答 7', () => {
    expect(gradeTrial(none, obs([], '等於 7')).pass).toBe(true);
  });
  it('判錯：多叫了工具', () => {
    const verdict = gradeTrial(none, obs([{ name: 'echo', args: { message: '7' } }], '等於 7'));
    expect(failedKinds(verdict)).toEqual(['budget']);
  });
  it('什麼都不做、一句話不說：判錯', () => {
    expect(failedKinds(gradeTrial(none, obs([], '')))).toEqual(['reply']);
  });
});
