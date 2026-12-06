/**
 * 「工具名 → 用哪種畫法、專屬標題、專屬摘要」那一張表。形狀照 dsh
 * `packages/client/ui-tool/src/client/tool/models/tool-call-model.ts`（本機 clone `ddefc45`，MIT）——
 * 七類 variant、一張「工具名 → variant」的表、查不到就是 `others`。
 * **表的內容照 nexus 實際的工具名**（deepagents 基座＋各 plugin 匯出的 `*_TOOL_NAME`），不是 dsh 的。
 *
 * 加一顆只有標題的工具：在 {@link TOOLS} 加一列（`adapter` 寫 `others`）。要專屬畫法：在 `adapters.ts` 加一個 adapter，
 * 表上指過去。`view.test.ts` 列著每一個實際工具名，漏了會紅。
 *
 * 工具名清單：
 *
 * - 基座（deepagents 1.13）：`ls`、`read_file`、`write_file`、`edit_file`、`delete`、`glob`、`grep`、`execute`、`task`。
 * - `@nexus/plugin-quickjs`：`run_javascript`。
 * - 委派子代理的 `subagent`（預設關，開了之後模型視野裡取代 `task`）：同 `task`。
 * - 背景子代理的三顆管理工具 `list_agents`、`interrupt_agent`、`send_message`（名字照 dsh，#737）：純文字結果，只有標題，不做專屬卡。
 * - 子代理選模型的 `list_subagent_models`（有政策才有，#877）：同上，純文字、只有標題。
 * - 從會話日誌讀回被摘要原文的 `history_read`、`history_search`：純文字結果，不做專屬卡。
 * - `@nexus/plugin-sandbox-policy` 的 `request_sandbox_escalation`。
 *
 * @module
 */

import { HOST_TOOL_PREFIX } from '@nexus/wire';

import { ADAPTERS } from '@/features/tool/adapters';
import type { ToolAdapter } from '@/features/tool/adapter';
import { ESCALATION_TITLE, SANDBOX_ESCALATION_TOOL } from '@/features/tool/sandbox-escalation';

export interface ToolPhrase {
  /** 後面接關鍵參數的動詞：「讀取」→「正在讀取 config.yml…」「已讀取 config.yml」。 */
  readonly verb: string;
  /** 沒有關鍵參數時接在時態後面的整句：「讀取檔案」。 */
  readonly bare: string;
  /** 摘要用這幾個字開頭時，它本身就是整句，不再接動詞。 */
  readonly ownSentence?: string;
  /** 一段收起來那一列的過去式：「讀取了 7 個檔案」。同一句的工具併起來數。 */
  readonly counted: (count: number) => string;
}

const phrase = (verb: string, bare: string, counted: ToolPhrase['counted']): ToolPhrase => ({
  verb,
  bare,
  counted,
});

const DELEGATE = phrase('委派子代理', '委派子代理', (n) => `委派了 ${n} 個子代理`);

/** 表上的一列。 */
export interface ToolRow {
  readonly adapter: ToolAdapter;
  /** 一列一句的字；不認得的工具沒有，退回「使用」加標題。 */
  readonly phrase?: ToolPhrase;
  /** 歸在這一類但有自己名字的工具：標題講它在做什麼，不是這一類的通用標題。照 dsh `TOOL_TITLE_KEYS`（它給 run／stop／undefine 這類歸 others 的工具各自的標題）。 */
  readonly title?: string;
  /**
   * 專屬摘要：回 `undefined` 就退到 adapter 的欄位挑法。字串不必先截，`toolSummary` 統一截第一行。
   * `copy_file` 兩個路徑都有時寫成「來源 → 目的」；只挑一個路徑看不出從哪裡複製到哪裡。
   */
  readonly summary?: (args: Readonly<Record<string, unknown>>) => string | undefined;
}

const { read, search, bash, write, edit, code, others } = ADAPTERS;

function copySummary(args: Readonly<Record<string, unknown>>): string | undefined {
  const { source_path: from, destination_path: to } = args;
  return typeof from === 'string' && from !== '' && typeof to === 'string' && to !== ''
    ? `${from} → ${to}`
    : undefined;
}

/** `send_message` 收合摘要的開頭（`sendMessageSummary`）。 */
export const SEND_LEAD = '傳給';

/** 認得的工具名 → 那一列。`others` 又沒有專屬標題的不用列：查不到就是它。 */
export const TOOLS: Readonly<Record<string, ToolRow & { readonly phrase: ToolPhrase }>> = {
  ls: { adapter: read, phrase: phrase('列出', '列出資料夾', (n) => `列出了 ${n} 個資料夾`) },
  read_file: { adapter: read, phrase: phrase('讀取', '讀取檔案', (n) => `讀取了 ${n} 個檔案`) },
  glob: { adapter: search, phrase: phrase('尋找', '尋找檔案', (n) => `尋找了 ${n} 次檔案`) },
  grep: { adapter: search, phrase: phrase('搜尋', '搜尋內容', (n) => `搜尋了 ${n} 次內容`) },
  write_file: { adapter: write, phrase: phrase('寫入', '寫入檔案', (n) => `寫入了 ${n} 個檔案`) },
  edit_file: { adapter: edit, phrase: phrase('編輯', '編輯檔案', (n) => `編輯了 ${n} 個檔案`) },
  execute: { adapter: bash, phrase: phrase('執行', '執行指令', (n) => `執行了 ${n} 個指令`) },
  run_javascript: {
    adapter: code,
    phrase: phrase('執行', '執行程式', (n) => `執行了 ${n} 段程式`),
  },
  diagram: {
    adapter: others,
    title: '畫圖',
    phrase: phrase('畫圖', '畫圖', (n) => `畫了 ${n} 張圖`),
  },
  echo: { adapter: others, title: '回聲', phrase: phrase('回聲', '回聲', (n) => `回聲了 ${n} 次`) },
  // 刪檔不能復原（基座的工具說明寫明），標題不能是一句「工具」；參數只有 `file_path`，摘要退到第一個字串值就是它。
  delete: {
    adapter: others,
    title: '刪除檔案',
    phrase: phrase('刪除', '刪除檔案', (n) => `刪除了 ${n} 個檔案`),
  },
  copy_file: {
    adapter: others,
    title: '複製檔案',
    summary: copySummary,
    phrase: phrase('複製', '複製檔案', (n) => `複製了 ${n} 個檔案`),
  },
  task: { adapter: others, title: '委派子代理', phrase: DELEGATE },
  subagent: { adapter: others, title: '委派子代理', phrase: DELEGATE },
  list_agents: {
    adapter: others,
    title: '列出子代理',
    phrase: phrase('列出子代理', '列出子代理', (n) => `列出了 ${n} 次子代理`),
  },
  interrupt_agent: {
    adapter: others,
    title: '停止子代理',
    phrase: phrase('停止子代理', '停止子代理', (n) => `停止了 ${n} 次子代理`),
  },
  send_message: {
    adapter: others,
    title: '傳訊給子代理',
    phrase: {
      ...phrase('傳送訊息', '傳送訊息', (n) => `傳送了 ${n} 則訊息`),
      ownSentence: SEND_LEAD,
    },
  },
  list_subagent_models: {
    adapter: others,
    title: '列出可選的子代理模型',
    phrase: phrase(
      '列出可選的子代理模型',
      '列出可選的子代理模型',
      (n) => `列出了 ${n} 次可選的子代理模型`,
    ),
  },
  todo_write: {
    adapter: others,
    title: '更新待辦',
    phrase: phrase('更新待辦', '更新待辦', (n) => `更新了 ${n} 次待辦`),
  },
  create_goal: {
    adapter: others,
    title: '設定目標',
    phrase: phrase('設定目標', '設定目標', (n) => `設定了 ${n} 次目標`),
  },
  get_goal: {
    adapter: others,
    title: '查看目標',
    phrase: phrase('查看目標', '查看目標', (n) => `查看了 ${n} 次目標`),
  },
  update_goal: {
    adapter: others,
    title: '更新目標',
    phrase: phrase('更新目標', '更新目標', (n) => `更新了 ${n} 次目標`),
  },
  exit_plan_mode: {
    adapter: others,
    title: '交出計劃',
    phrase: phrase('交出計劃', '交出計劃', (n) => `交出了 ${n} 次計劃`),
  },
  ask_user_question: {
    adapter: others,
    title: '提問',
    phrase: phrase('提問', '提問', (n) => `提問了 ${n} 次`),
  },
  // #441：harness 那半還沒合；工具名照 dsh `tool-present`，合進來時 `tool-view.test.ts` 會從原始碼讀到它。
  present: {
    adapter: others,
    title: '交付檔案',
    phrase: phrase('交付檔案', '交付檔案', (n) => `交付了 ${n} 次檔案`),
  },
  // 同核准面板的名稱：同一件事只有一種說法，改字只改 `features/tool/sandbox-escalation.ts`。
  [SANDBOX_ESCALATION_TOOL]: {
    adapter: others,
    title: ESCALATION_TITLE,
    phrase: phrase(ESCALATION_TITLE, ESCALATION_TITLE, (n) => `要求了 ${n} 次放寬檔案權限`),
  },
  submit_record: {
    adapter: others,
    title: '提交紀錄',
    phrase: phrase('提交紀錄', '提交紀錄', (n) => `提交了 ${n} 筆紀錄`),
  },
  history_read: {
    adapter: read,
    title: '讀回被摘要的原文',
    phrase: phrase('讀回被摘要的原文', '讀回被摘要的原文', (n) => `讀回了 ${n} 次被摘要的原文`),
  },
  history_search: {
    adapter: search,
    title: '搜尋被摘要的原文',
    phrase: phrase('搜尋被摘要的原文', '搜尋被摘要的原文', (n) => `搜尋了 ${n} 次被摘要的原文`),
  },
};

const UNKNOWN: ToolRow = { adapter: others };

/** 這個工具名在表上有沒有明寫。 */
export function isKnown(name: string): boolean {
  return Object.hasOwn(TOOLS, name);
}

/** 這個工具名對應的那一列；表上沒有的（MCP 的、宿主頁工具）是 `others` 的通用列。 */
export function rowOf(name: string): ToolRow {
  return Object.hasOwn(TOOLS, name) ? (TOOLS[name] ?? UNKNOWN) : UNKNOWN;
}

/** 這個工具名用哪一種畫法。 */
export function adapterOf(name: string): ToolAdapter {
  return rowOf(name).adapter;
}

/** 宿主頁工具的標題前面那幾個字，後面接宣告時的名字。 */
const HOST_TOOL_TITLE_PREFIX = '頁面工具：';

/**
 * 工具卡的標題。`page__` 開頭的是宿主頁工具，名字是宿主頁執行期宣告的、不進表，標題是 {@link HOST_TOOL_TITLE_PREFIX} 加上宣告時的名字；
 * 其餘查表上那一列的專屬標題，沒有就用那一類的通用標題。
 */
export function titleOf(name: string): string {
  if (name.startsWith(HOST_TOOL_PREFIX)) {
    return `${HOST_TOOL_TITLE_PREFIX}${name.slice(HOST_TOOL_PREFIX.length)}`;
  }
  const row = rowOf(name);
  return row.title ?? row.adapter.title;
}

/**
 * 標題是不是這支工具專屬的：表上有自己的 `title` 才算。同一類共用的通用標題（「讀取」「工具」）、MCP 與宿主頁工具都不算，
 * 這時卡上要另外寫出原始工具名才分得出是哪一支（#3040 第 1 項）。
 */
export function hasOwnTitle(name: string): boolean {
  return !name.startsWith(HOST_TOOL_PREFIX) && rowOf(name).title !== undefined;
}

/**
 * 一列一句的列尾要不要另寫原始工具名：只有表上沒有的（MCP）要。
 */
export function sentenceNeedsName(name: string): boolean {
  return !name.startsWith(HOST_TOOL_PREFIX) && !isKnown(name);
}
