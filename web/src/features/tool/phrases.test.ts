// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { catalogToolNames } from '@/test/tool-catalog';
import { runSentence, toolSentence } from '@/features/tool/phrases';

/**
 * 一列一句（#3020）：每支內建工具的現在式、過去式與計數句。期望值是字面的句子，不從 `tools.ts` 那張表讀出來。
 * `execute` 不在 wire 的目錄裡（`view.test.ts` 講過原因），手列。
 */
const SENTENCES: readonly (readonly [name: string, now: string, done: string, twice: string])[] = [
  ['ls', '正在列出資料夾…', '已列出資料夾', '列出了 2 個資料夾'],
  ['read_file', '正在讀取檔案…', '已讀取檔案', '讀取了 2 個檔案'],
  ['glob', '正在尋找檔案…', '已尋找檔案', '尋找了 2 次檔案'],
  ['grep', '正在搜尋內容…', '已搜尋內容', '搜尋了 2 次內容'],
  ['write_file', '正在寫入檔案…', '已寫入檔案', '寫入了 2 個檔案'],
  ['edit_file', '正在編輯檔案…', '已編輯檔案', '編輯了 2 個檔案'],
  ['execute', '正在執行指令…', '已執行指令', '執行了 2 個指令'],
  ['run_javascript', '正在執行程式…', '已執行程式', '執行了 2 段程式'],
  ['echo', '正在回聲…', '已回聲', '回聲了 2 次'],
  ['delete', '正在刪除檔案…', '已刪除檔案', '刪除了 2 個檔案'],
  ['copy_file', '正在複製檔案…', '已複製檔案', '複製了 2 個檔案'],
  ['task', '正在委派子代理…', '已委派子代理', '委派了 2 個子代理'],
  ['subagent', '正在委派子代理…', '已委派子代理', '委派了 2 個子代理'],
  ['list_agents', '正在列出子代理…', '已列出子代理', '列出了 2 次子代理'],
  ['interrupt_agent', '正在停止子代理…', '已停止子代理', '停止了 2 次子代理'],
  ['send_message', '正在傳送訊息…', '已傳送訊息', '傳送了 2 則訊息'],
  [
    'list_subagent_models',
    '正在列出可選的子代理模型…',
    '已列出可選的子代理模型',
    '列出了 2 次可選的子代理模型',
  ],
  ['todo_write', '正在更新待辦…', '已更新待辦', '更新了 2 次待辦'],
  ['create_goal', '正在設定目標…', '已設定目標', '設定了 2 次目標'],
  ['get_goal', '正在查看目標…', '已查看目標', '查看了 2 次目標'],
  ['update_goal', '正在更新目標…', '已更新目標', '更新了 2 次目標'],
  ['exit_plan_mode', '正在交出計劃…', '已交出計劃', '交出了 2 次計劃'],
  ['ask_user_question', '正在提問…', '已提問', '提問了 2 次'],
  ['present', '正在交付檔案…', '已交付檔案', '交付了 2 次檔案'],
  [
    'request_sandbox_escalation',
    '正在要求放寬檔案權限…',
    '已要求放寬檔案權限',
    '要求了 2 次放寬檔案權限',
  ],
  ['submit_record', '正在提交紀錄…', '已提交紀錄', '提交了 2 筆紀錄'],
  ['history_read', '正在讀回被摘要的原文…', '已讀回被摘要的原文', '讀回了 2 次被摘要的原文'],
  ['history_search', '正在搜尋被摘要的原文…', '已搜尋被摘要的原文', '搜尋了 2 次被摘要的原文'],
];

describe('每支內建工具的句子', () => {
  it('表涵蓋 wire 目錄裡的每一支加 execute', () => {
    expect(SENTENCES.map(([name]) => name).sort()).toEqual(
      [...catalogToolNames(), 'execute'].sort(),
    );
  });

  it.each(SENTENCES)('%s', (name, now, done, twice) => {
    expect(toolSentence(name, 'running', '')).toBe(now);
    expect(toolSentence(name, 'done', '')).toBe(done);
    expect(runSentence([name, name])).toBe(twice);
  });
});

describe('帶關鍵參數', () => {
  it.each([
    ['read_file', '/kb/config.yml', '正在讀取 /kb/config.yml…', '已讀取 /kb/config.yml'],
    ['glob', '**/*.ts', '正在尋找 **/*.ts…', '已尋找 **/*.ts'],
    ['task', '查天氣', '正在委派子代理 查天氣…', '已委派子代理 查天氣'],
    ['todo_write', '寫測試', '正在更新待辦 寫測試…', '已更新待辦 寫測試'],
  ])('%s', (name, summary, now, done) => {
    expect(toolSentence(name, 'running', summary)).toBe(now);
    expect(toolSentence(name, 'done', summary)).toBe(done);
  });

  it('沒有參數的 `{}` 不寫進句子', () => {
    expect(toolSentence('list_agents', 'done', '{}')).toBe('已列出子代理');
  });

  it('傳訊的摘要本身是「傳給某某：…」，直接接在時態後面', () => {
    expect(toolSentence('send_message', 'done', '傳給主對話：查好了')).toBe('已傳給主對話：查好了');
    expect(toolSentence('send_message', 'running', '傳給研究員：快一點')).toBe(
      '正在傳給研究員：快一點…',
    );
  });
});

describe('不認得的工具（MCP、頁面工具）', () => {
  it('退回「正在使用」「使用了」，名稱取 toolTitle', () => {
    expect(toolSentence('crm_lookup', 'running', '王小明')).toBe('正在使用工具 王小明…');
    expect(toolSentence('crm_lookup', 'done', '王小明')).toBe('已使用工具 王小明');
    expect(runSentence(['crm_lookup'])).toBe('使用了工具');
    expect(runSentence(['page__focus_device'])).toBe('使用了頁面工具：focus_device');
    expect(runSentence(['page__focus_device', 'page__focus_device'])).toBe(
      '使用了頁面工具：focus_device 2 次',
    );
  });
});

describe('一段的計數句', () => {
  it('同一句併起來數，照第一次出現的順序', () => {
    expect(
      runSentence([...Array<string>(7).fill('read_file'), 'write_file', 'task', 'subagent']),
    ).toBe('讀取了 7 個檔案、寫入了 1 個檔案、委派了 2 個子代理');
  });
});
