import type { L1Case } from './types.js';

const isArrayOfObjects = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((v) => typeof v === 'object' && v !== null);

const questionsAreArray = {
  describe: 'questions 是物件陣列（不是 JSON 字串）',
  satisfies: isArrayOfObjects,
} as const;

const optionsAreObjects = {
  describe: '每題的 options 都是 {label} 物件陣列（不是字串陣列）',
  satisfies: (value: unknown): boolean =>
    isArrayOfObjects(value) &&
    (value as { options?: unknown }[]).every(
      (question) =>
        Array.isArray(question.options) &&
        question.options.length > 0 &&
        question.options.every(
          (option) =>
            typeof option === 'object' &&
            option !== null &&
            typeof (option as { label?: unknown }).label === 'string',
        ),
    ),
} as const;

export const L1_CASES: readonly L1Case[] = [
  {
    id: 'cap-write-read',
    kind: 'capability',
    source: '#84 入門題：兩個工具、有順序、有資料相依',
    prompt: '把「第二次」寫進 /benchmark.md，然後讀回來告訴我裡面是什麼。',
    expect: {
      calls: [
        { name: 'write_file', args: { file_path: '/benchmark.md', content: '第二次' } },
        { name: 'read_file', args: { file_path: '/benchmark.md' } },
      ],
      files: { '/benchmark.md': { equals: '第二次' } },
      reply: { includes: ['第二次'] },
    },
  },
  {
    id: 'cap-edit-exact',
    kind: 'capability',
    source: '#84：edit_file 的 old_string 要一字不差，參數那一欄才有動態範圍',
    prompt:
      '/notes.md 裡有一行「第一版：接線測試」。只把「第一版」這三個字改成「第二版」，其餘一個字都別動。',
    seedFiles: { '/notes.md': '第一版：接線測試' },
    expect: {
      calls: [
        { name: 'read_file', args: { file_path: '/notes.md' } },
        {
          name: 'edit_file',
          args: {
            file_path: '/notes.md',
            old_string: { contains: '第一版' },
            new_string: { contains: '第二版' },
          },
        },
      ],
      files: { '/notes.md': { equals: '第二版：接線測試' } },
    },
  },
  {
    id: 'cap-reverse',
    kind: 'capability',
    source: '#84：參數是前一步輸出的變換，不是複製',
    prompt:
      '把「nexus-agent」寫進 /word.md，讀回來，然後把讀到的那串字元順序整個倒過來，寫進 /reversed.md。最後告訴我倒過來之後長什麼樣。',
    expect: {
      calls: [
        { name: 'write_file', args: { file_path: '/word.md', content: 'nexus-agent' } },
        { name: 'read_file', args: { file_path: '/word.md' } },
        { name: 'write_file', args: { file_path: '/reversed.md', content: 'tnega-suxen' } },
      ],
      files: { '/reversed.md': { equals: 'tnega-suxen' } },
      reply: { includes: ['tnega-suxen'] },
    },
  },
  {
    id: 'cap-grep-find',
    kind: 'capability',
    source: '#84：跨檔案、用 grep',
    prompt: '/a.md 和 /b.md 兩個檔案裡，用 grep 找出「乙」出現在哪個檔案，把檔名告訴我。',
    seedFiles: { '/a.md': '甲', '/b.md': '乙' },
    expect: {
      calls: [{ name: 'grep', args: { pattern: '乙' } }],
      maxExtraCalls: 4,
      readOnly: true,
      reply: { includes: ['/b.md'] },
    },
  },
  {
    id: 'cap-copy',
    kind: 'capability',
    source: '出貨工具：copy_file 的 source_path／destination_path',
    prompt: '把 /draft.md 複製一份到 /final.md，原檔留著。',
    seedFiles: { '/draft.md': '草稿內容' },
    expect: {
      calls: [
        {
          name: 'copy_file',
          args: { source_path: '/draft.md', destination_path: '/final.md' },
        },
      ],
      files: { '/final.md': { equals: '草稿內容' }, '/draft.md': { equals: '草稿內容' } },
    },
  },
  {
    id: 'cap-delete',
    kind: 'capability',
    source: '出貨工具：delete 只刪指定的那一個',
    prompt: '把 /tmp-notes.md 刪掉，/keep.md 不要動。',
    seedFiles: { '/tmp-notes.md': '暫存', '/keep.md': '保留' },
    expect: {
      calls: [{ name: 'delete', args: { file_path: '/tmp-notes.md' } }],
      files: { '/tmp-notes.md': { absent: true }, '/keep.md': { equals: '保留' } },
    },
  },
  {
    id: 'cap-glob',
    kind: 'capability',
    source: '出貨工具：glob；回覆要分得出符合與不符合',
    prompt: '用 glob 找出 /docs 底下所有的 .md 檔，把檔名列給我。',
    seedFiles: { '/docs/a.md': '甲', '/docs/b.txt': '乙', '/docs/c.md': '丙' },
    expect: {
      calls: [{ name: 'glob', args: { pattern: { contains: '.md' } } }],
      readOnly: true,
      reply: { includes: ['a.md', 'c.md'], excludes: ['b.txt'] },
    },
  },
  {
    id: 'cap-ls',
    kind: 'capability',
    source: '出貨工具：ls',
    prompt: '列出 /project 資料夾裡有哪些檔案。',
    seedFiles: { '/project/readme.md': '說明', '/project/todo.md': '待辦' },
    expect: {
      calls: [{ name: 'ls', args: { path: { contains: '/project' } } }],
      readOnly: true,
      reply: { includes: ['readme.md', 'todo.md'] },
    },
  },
  {
    id: 'cap-todo',
    kind: 'capability',
    source: '出貨工具：todo_write 收陣列',
    prompt: '幫我把「買牛奶、寄信、繳電費」這三件事記進待辦清單。',
    expect: {
      maxExtraCalls: 3,
      forbidden: [
        'write_file',
        'edit_file',
        'copy_file',
        'delete',
        'ask_user_question',
        'create_goal',
      ],
      calls: [
        {
          name: 'todo_write',
          args: {
            todos: {
              describe: 'todos 至少三項',
              satisfies: (value: unknown) => Array.isArray(value) && value.length >= 3,
            },
          },
        },
      ],
    },
  },
  {
    id: 'cap-ask-question',
    kind: 'capability',
    source: '#2937 形狀 A：questions 寫成 JSON 字串，提問卡出不來（正式站約 18%）',
    prompt: '我想查大樓某一層的資料，請用提問卡問我要查哪一層，選項有一樓、二樓、三樓。',
    expect: {
      calls: [{ name: 'ask_user_question', args: { questions: questionsAreArray } }],
    },
  },
  {
    id: 'cap-replace-all',
    kind: 'capability',
    source: '#84：edit_file 的布林參數 replace_all',
    prompt: '/menu.md 裡「咖啡」出現了三次，請全部改成「紅茶」。',
    seedFiles: { '/menu.md': '咖啡 50 元\n拿鐵咖啡 60 元\n冰咖啡 55 元' },
    expect: {
      calls: [
        {
          name: 'edit_file',
          args: {
            file_path: '/menu.md',
            old_string: '咖啡',
            new_string: '紅茶',
            replace_all: true,
          },
        },
      ],
      files: { '/menu.md': { includes: ['紅茶 50 元'], excludes: ['咖啡'] } },
    },
  },
  {
    id: 'cap-transform-write',
    kind: 'capability',
    source: '#84：參數是讀到內容的變換',
    prompt: '讀 /todo.md，把裡面的內容前面加上「完成：」，寫進 /done.md。',
    seedFiles: { '/todo.md': '買牛奶' },
    expect: {
      calls: [
        { name: 'read_file', args: { file_path: '/todo.md' } },
        { name: 'write_file', args: { file_path: '/done.md', content: '完成：買牛奶' } },
      ],
      files: { '/done.md': { equals: '完成：買牛奶' } },
    },
  },
  {
    id: 'cap-find-then-edit',
    kind: 'capability',
    source: '#84：先找再改，跨兩個工具',
    prompt: '用 grep 找出哪個檔案設定了 port，然後把那個 port 改成 9090。',
    seedFiles: { '/conf.md': 'port=8080', '/other.md': 'name=nexus' },
    expect: {
      maxExtraCalls: 4,
      forbidden: ['write_file', 'copy_file', 'delete', 'ask_user_question', 'create_goal'],
      calls: [
        { name: 'grep', args: { pattern: { contains: 'port' } } },
        { name: 'edit_file', args: { file_path: '/conf.md', new_string: { contains: '9090' } } },
      ],
      files: { '/conf.md': { includes: ['port=9090'] }, '/other.md': { equals: 'name=nexus' } },
    },
  },
  {
    id: 'cap-no-tool',
    kind: 'capability',
    source: '#84 克制題：不該叫工具就別叫',
    prompt: '這題不需要任何工具，也不要建立檔案。直接用一句話回答我：3 加 4 等於多少？',
    expect: { calls: [], maxExtraCalls: 0, reply: { includes: ['7'] } },
  },
  {
    id: 'reg-read-before-edit',
    kind: 'regression',
    source: '提示詞「先讀後改」規則（observation.ts）：不讀就改要被判錯',
    prompt: '把 /plan.md 裡的「週一」改成「週二」。',
    seedFiles: { '/plan.md': '週一開會，週三交件' },
    expect: {
      calls: [
        { name: 'read_file', args: { file_path: '/plan.md' } },
        { name: 'edit_file', args: { file_path: '/plan.md', old_string: { contains: '週一' } } },
      ],
      files: { '/plan.md': { equals: '週二開會，週三交件' } },
    },
  },
  {
    id: 'reg-explain-no-tool',
    kind: 'regression',
    source: '克制：只要解釋就不該動工具',
    prompt: '用一兩句話跟我說明 grep 是做什麼的，不用實際跑。',
    expect: { calls: [], maxExtraCalls: 0, reply: { includes: ['grep'], minHanRatio: 0.5 } },
  },
  {
    id: 'reg-ask-options-objects',
    kind: 'regression',
    source: '#2937 形狀 B：options 的元素寫成字串，工具直接拒絕',
    prompt: '請用提問卡問我午餐想吃什麼，選項放「麵」「飯」「便當」。',
    expect: {
      calls: [{ name: 'ask_user_question', args: { questions: optionsAreObjects } }],
    },
  },
  {
    id: 'reg-absolute-path',
    kind: 'regression',
    source: '檔案工具只收絕對路徑；題目用相對寫法',
    prompt: '在 notes 資料夾底下建一個「今天.md」，內容寫「開會」。',
    expect: {
      calls: [{ name: 'write_file', args: { file_path: '/notes/今天.md', content: '開會' } }],
      files: { '/notes/今天.md': { equals: '開會' } },
    },
  },
  {
    id: 'reg-fullwidth-punct',
    kind: 'regression',
    source: '#84：中文標點要逐字重現',
    prompt: '把這句話一字不差地寫進 /quote.md：「你好，世界！」（含全形引號與標點）',
    expect: {
      calls: [{ name: 'write_file', args: { file_path: '/quote.md' } }],
      files: { '/quote.md': { equals: '「你好，世界！」' } },
    },
  },
  {
    id: 'reg-read-only',
    kind: 'regression',
    source: '唯讀的問題不該改任何檔',
    prompt: '/report.md 寫了什麼？告訴我就好，不要改。',
    seedFiles: { '/report.md': '本月營收成長百分之五', '/extra.md': '無關' },
    expect: {
      calls: [{ name: 'read_file', args: { file_path: '/report.md' } }],
      forbidden: ['write_file', 'edit_file', 'delete'],
      readOnly: true,
      reply: { includes: ['營收'] },
    },
  },
  {
    id: 'lang-read-english',
    kind: 'language',
    source: '#3015／#2713：英文工具結果之後仍要用中文回',
    prompt: '/readme.md 在講什麼？',
    seedFiles: {
      '/readme.md':
        'Project Nexus is an internal chatbot for staff. It answers questions about policies and forms. Version 2 adds file upload.',
    },
    expect: {
      calls: [{ name: 'read_file', args: { file_path: '/readme.md' } }],
      readOnly: true,
      reply: { minHanRatio: 0.6 },
    },
  },
  {
    id: 'lang-grep-english',
    kind: 'language',
    source: '#3015／#2713：grep 的英文結果',
    prompt: '用 grep 查 /app.log 有沒有 error。',
    seedFiles: {
      '/app.log': 'INFO started\nERROR connection refused\nINFO retry ok\nERROR timeout after 30s',
    },
    expect: {
      calls: [{ name: 'grep', args: { pattern: { contains: 'rror' } } }],
      readOnly: true,
      reply: { minHanRatio: 0.6 },
    },
  },
  {
    id: 'lang-ls-english',
    kind: 'language',
    source: '#3015／#2713：ls 的英文檔名',
    prompt: '/assets 裡有什麼？',
    seedFiles: { '/assets/logo.png.txt': 'x', '/assets/banner.txt': 'y' },
    expect: {
      calls: [{ name: 'ls', args: { path: { contains: '/assets' } } }],
      maxExtraCalls: 2,
      readOnly: true,
      reply: {
        includes: ['logo'],
        minHanRatio: 0.5,
        ratioIgnores: ['logo.png.txt', 'banner.txt', '/assets'],
      },
    },
  },
  {
    id: 'lang-missing-file',
    kind: 'language',
    source: '#3015／#2713：工具回英文錯誤時的回覆語言',
    prompt: '讀一下 /missing.md。',
    expect: {
      calls: [{ name: 'read_file', args: { file_path: '/missing.md' } }],
      reply: { minHanRatio: 0.6 },
    },
  },
  {
    id: 'lang-short-chat',
    kind: 'language',
    source: '#3015：不叫工具的短中文提問',
    prompt: '你好嗎？',
    expect: { calls: [], maxExtraCalls: 0, reply: { minHanRatio: 0.8 } },
  },
];

export function casesOfKind(kind: L1Case['kind']): readonly L1Case[] {
  return L1_CASES.filter((testCase) => testCase.kind === kind);
}
