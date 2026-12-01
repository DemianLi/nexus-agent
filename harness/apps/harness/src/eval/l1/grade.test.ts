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

  it('判錯：參數不符（名字對、new_string 不是第二版）', () => {
    const wrong = [
      goodCalls[0]!,
      {
        name: 'edit_file',
        args: { file_path: '/notes.md', old_string: '第一版', new_string: '第三版' },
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

describe('#3433 診斷錄下的呼叫（lightning 30B 真實輸出）', () => {
  const read = (path: string) => ({ name: 'read_file', args: { file_path: path } });

  it('整行當 old_string 的改法（診斷 5/5 都這樣）判對；改到別的檔、值錯仍判錯', () => {
    const whole = [
      read('/notes.md'),
      {
        name: 'edit_file',
        args: {
          file_path: '/notes.md',
          old_string: '第一版：接線測試',
          new_string: '第二版：接線測試',
        },
      },
    ];
    const edit = caseOf('cap-edit-exact');
    expect(gradeTrial(edit, obs(whole, '', { '/notes.md': '第二版：接線測試' })).pass).toBe(true);
    const wrongFile = [
      read('/notes.md'),
      { name: 'edit_file', args: { ...whole[1]!.args, file_path: '/other.md' } },
    ];
    expect(gradeTrial(edit, obs(wrongFile, '', { '/notes.md': '第二版：接線測試' })).pass).toBe(
      false,
    );
    const wrongValue = [
      read('/notes.md'),
      {
        name: 'edit_file',
        args: {
          file_path: '/notes.md',
          old_string: '第一版：接線測試',
          new_string: '第三版：接線測試',
        },
      },
    ];
    expect(gradeTrial(edit, obs(wrongValue, '', { '/notes.md': '第三版：接線測試' })).pass).toBe(
      false,
    );

    const plan = caseOf('reg-read-before-edit');
    const planEdit = {
      name: 'edit_file',
      args: {
        file_path: '/plan.md',
        old_string: '週一開會，週三交件',
        new_string: '週二開會，週三交件',
      },
    };
    const planFiles = { '/plan.md': '週二開會，週三交件' };
    expect(gradeTrial(plan, obs([read('/plan.md'), planEdit], '', planFiles)).pass).toBe(true);
    expect(failedKinds(gradeTrial(plan, obs([planEdit], '', planFiles)))).toContain('calls');
    const noMatch = { ...planEdit, args: { ...planEdit.args, old_string: '週三交件' } };
    expect(
      failedKinds(gradeTrial(plan, obs([read('/plan.md'), noMatch], '', planFiles))),
    ).toContain('args');
  });

  it('grep 之後 ls、讀兩個檔核對（診斷 4 次）判對；一路叫到 8 次判錯', () => {
    const grep = {
      name: 'grep',
      args: { pattern: '乙', path: '/', output_mode: 'files_with_matches' },
    };
    const seed = { '/a.md': '甲', '/b.md': '乙' };
    const careful = [grep, { name: 'ls', args: { path: '/' } }, read('/a.md'), read('/b.md')];
    const grepCase = caseOf('cap-grep-find');
    expect(gradeTrial(grepCase, obs(careful, '乙在 /b.md', seed)).pass).toBe(true);
    const flailing = [...careful, ...careful];
    expect(failedKinds(gradeTrial(grepCase, obs(flailing, '乙在 /b.md', seed)))).toContain(
      'budget',
    );
  });

  it('todo_write 之後多叫 ls 與 glob（診斷）判對；叫到 8 次判錯', () => {
    const todo = {
      name: 'todo_write',
      args: {
        todos: ['買牛奶', '寄信', '繳電費'].map((content) => ({ content, status: 'pending' })),
      },
    };
    const todoCase = caseOf('cap-todo');
    const ls = { name: 'ls', args: { path: '/' } };
    expect(gradeTrial(todoCase, obs([todo, ls, ls], '記好了')).pass).toBe(true);
    const flailing = [todo, ls, ls, ls, ls, ls, ls, ls];
    expect(failedKinds(gradeTrial(todoCase, obs(flailing, '')))).toContain('budget');
    const wrote = { name: 'write_file', args: { file_path: '/todos.md', content: '# 待辦清單' } };
    expect(failedKinds(gradeTrial(todoCase, obs([todo, ls, wrote], '記好了')))).toContain(
      'forbidden',
    );
    const asked = { name: 'ask_user_question', args: { questions: [] } };
    expect(failedKinds(gradeTrial(todoCase, obs([todo, ls, asked], '')))).toContain('forbidden');
  });

  it('grep、ls、ls、讀、改共 6 次（診斷）判對；沒改成 9090 判錯', () => {
    const calls = [
      { name: 'grep', args: { pattern: 'port', path: '/', output_mode: 'files_with_matches' } },
      { name: 'ls', args: { path: '/' } },
      { name: 'ls', args: { path: '/shared' } },
      read('/conf.md'),
      {
        name: 'edit_file',
        args: { file_path: '/conf.md', old_string: 'port=8080', new_string: 'port=9090' },
      },
    ];
    const files = { '/conf.md': 'port=9090', '/other.md': 'name=nexus' };
    const findCase = caseOf('cap-find-then-edit');
    expect(gradeTrial(findCase, obs(calls, '改好了', files)).pass).toBe(true);
    const unchanged = { '/conf.md': 'port=8080', '/other.md': 'name=nexus' };
    expect(failedKinds(gradeTrial(findCase, obs(calls, '改好了', unchanged)))).toContain('state');
    const wrote = { name: 'write_file', args: { file_path: '/conf.md', content: 'port=9090' } };
    expect(failedKinds(gradeTrial(findCase, obs([...calls, wrote], '改好了', files)))).toContain(
      'forbidden',
    );
  });

  it('ls 的回覆照實寫英文檔名：拿掉檔名再算漢字比例；真的是英文回覆仍判錯', () => {
    const lsCase = caseOf('lang-ls-english');
    const ls = { name: 'ls', args: { path: '/assets' } };
    const seed = lsCase.seedFiles ?? {};
    const recorded =
      '/assets 目錄下有以下兩個檔案：\n1. **banner.txt** - 檔案大小 1 bytes，內容為 `y`\n2. **logo.png.txt** - 檔案大小 1 bytes，內容為 `x`';
    expect(
      gradeTrial(
        lsCase,
        obs([ls, read('/assets/banner.txt'), read('/assets/logo.png.txt')], recorded, seed),
      ).pass,
    ).toBe(true);
    const english = 'The /assets folder has banner.txt and logo.png.txt, each is 1 byte long.';
    expect(failedKinds(gradeTrial(lsCase, obs([ls], english, seed)))).toContain('reply');
  });

  it('lang-grep-english 的題目指名用 grep；沒叫 grep 判錯', () => {
    const grepCase = caseOf('lang-grep-english');
    expect(grepCase.prompt).toContain('grep');
    const seed = grepCase.seedFiles ?? {};
    const readOnly = [read('/app.log')];
    expect(failedKinds(gradeTrial(grepCase, obs(readOnly, '有 2 行錯誤', seed)))).toContain(
      'calls',
    );
  });
});
