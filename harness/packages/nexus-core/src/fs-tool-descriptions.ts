/**
 * 基座檔案工具的描述，換成講得出我們實際行為的那一份（[#1563](https://github.com/DemianLi/nexus-agent/issues/1563)、[#2286](https://github.com/DemianLi/nexus-agent/issues/2286)）。
 *
 * 基座 `read_file` 的描述寫死「By default, it reads up to 100 lines」（`READ_FILE_TOOL_DESCRIPTION`，`deepagents@1.13.1`，
 * `dist/langsmith-zm0ILQsV.js:1951-1963`），而我們的預設一頁是 {@link READ_LIMIT} 行（照 dsh，#602）；寫錯的描述會讓模型照 100 行規劃分頁。
 * 以前 `read-continuation.ts` 在 `wrapModelCall` 裡改送給模型的工具定義，理由是「`customToolDescriptions` 沒有往下傳」——那只對
 * `createDeepAgent` 成立（它建 `createFilesystemMiddleware` 時只傳 `{ backend, permissions, tools }`）。自有組裝收得到它
 * （#1776 補正）：`createFilesystemMiddleware` 的 `customToolDescriptions` 認 `ls`、`read_file`、`write_file`、`edit_file`、`delete`、`glob`、
 * `grep`、`execute`，每個工具建立時把 `customDescription || 基座預設` 當 `description`（`dist/langsmith-zm0ILQsV.js:2363-2407`）。所以描述現在由這裡換。
 *
 * **講行號的那一句也換**（[#2286](https://github.com/DemianLi/nexus-agent/issues/2286)）：基座寫行號後面是「two spaces」、實際是 tab（`formatContentWithLineNumbers`，
 * `dist/langsmith-zm0ILQsV.js:155`），「Never include …」也只講 `when editing`，`write_file` 帶著前綴不會出錯，只會靜靜把檔案寫壞。
 * 這只是描述更正：寫入時沒有檢查，模型照抄不保證逐字，根因追在 [#2289](https://github.com/DemianLi/nexus-agent/issues/2289)。
 *
 * ## 開不開，看讀到哪與搜尋說明掛不掛
 *
 * 描述講實際行為，行為不在就是在說謊：`read_file` 的「預設 {@link READ_LIMIT} 行」只在 `read-continuation.ts` 掛上時寫（預設的
 * `limit` 是它的 `wrapToolCall` 填的）；`grep`、`glob` 講的是工作區 backend 的語意，跟 `search-descriptions.ts` 同一個條件
 * （`FoldOptions.workspaceSearch`）一起換。fold 決定兩顆掛不掛，在同一處算好這份描述，放進 `FoldedAgentParams.fileToolDescriptions`
 * 交給組裝。行號那一句跟著 `read_file` 的開關換：不開時 `read_file` 的描述維持基座原文，逐位元組相同。
 *
 * ## `read_file` 的 JSON schema 換不掉，留在 `read-continuation.ts`
 *
 * `customToolDescriptions` 只換描述。`limit` 是 `z.coerce.number().optional().default(100)`（`langsmith-zm0ILQsV.js:2129`），
 * 被 langchain 轉成「必填、預設 100」的 JSON schema，`createFilesystemMiddleware` 沒有任何選項換 schema；`tools` 選項只是**名單**
 * （哪幾個基座工具要掛），不收工具實例。換掉實例又會被 langchain 拒絕（同名不同實例的 client tool）。所以 schema 那一半仍由
 * `read-continuation.ts` 的 `wrapModelCall` 在模型那一側換（偏離，理由 1）。
 *
 * @module
 */

import { createFilesystemMiddleware } from 'deepagents';

import type { FileToolsOptions } from './fs-tools-options.js';
import { READ_LIMIT } from './read-continuation.js';

/** 讀到哪（`read-continuation.ts`）與搜尋說明（`search-descriptions.ts`）這次組裝掛了沒。 */
export interface MountedDescriptionMiddleware {
  readonly readContinuation: boolean;
  readonly searchDescriptions: boolean;
}

/** `createFilesystemMiddleware` 的 `customToolDescriptions` 形狀。 */
export type FilesystemToolDescriptions = Readonly<
  Partial<Record<'read_file' | 'grep' | 'glob' | 'ls' | 'edit_file' | 'delete', string>>
>;

const BASE_GREP_LITERAL_HEAD_END = '\n\nReturns matching files';
const BASE_GREP_LITERAL_HEAD_START = 'Search for a LITERAL text pattern across files (NOT regex).';

const SYMLINKS_NOT_SEARCHED = 'Directory searches skip symbolic links.';

const GREP_REGEXP_HEAD =
  'Search file contents with a ripgrep regular expression.\n\n' +
  'Files under `/conversation_history/` are the exception: they are searched as literal text.\n\n' +
  SYMLINKS_NOT_SEARCHED +
  '\n\nReturns matching files or content per `output_mode`. ' +
  'To match file names use glob; to view a file you already know use read_file.';

/** 基座 `glob` 描述的第一句（`GLOB_TOOL_DESCRIPTION`，`dist/langsmith-zm0ILQsV.js`）。後面講 `*`、`**`、`?` 的一段原樣留著。 */
const BASE_GLOB_HEAD = 'Find files matching a glob pattern, returning absolute paths.';

const GLOB_HEAD =
  'Find files, not directories, whose paths match a glob pattern, including hidden and ignored files. ' +
  'Returns absolute paths in modification-time order, oldest first. ' +
  SYMLINKS_NOT_SEARCHED +
  ' To search inside files use grep.';

/** 基座 `read_file` 描述裡講預設行數的那一句（`READ_FILE_TOOL_DESCRIPTION`，`dist/langsmith-zm0ILQsV.js:1951-1963`）。 */
const BASE_READ_DEFAULT = 'By default, it reads up to 100 lines';

/** 基座 `read_file` 描述裡講行號格式的那一段。 */
const BASE_READ_LINE_PREFIX =
  'then two spaces, then the source line. Never include these line-number prefixes when editing.';

/** 換進去的說法：分隔符照實際輸出，禁止範圍涵蓋 `write_file` 的 `content` 與 `edit_file` 的兩個字串參數。 */
const READ_LINE_PREFIX =
  'then a tab, then the source line. The number and the tab are not file content: ' +
  'never include them in `write_file` content or in `edit_file` old_string or new_string.';

const READ_FILE_TRIMS: readonly (readonly [string, string])[] = [
  [
    'Reads a file from the filesystem.',
    'Reads a file from the filesystem. To find which file or line contains something, use grep.',
  ],
  [' Assume any path the user provides is valid; reading a missing file returns an error.', ''],
  [
    '\n- Lines over 5,000 characters are split with continuation markers (e.g. 5.1, 5.2); `limit` counts source lines, so continuation rows do not consume the budget.',
    '',
  ],
  [
    '\n- Speculatively batch multiple `read_file` calls in one response when several files may be useful.',
    '',
  ],
  ['\n- An empty file returns a system-reminder warning in place of contents.', ''],
  [
    '\n- Large tool results may be offloaded to a file; the tool message gives the path. Read that path here, paging with `offset`/`limit`.',
    '',
  ],
  [
    '\n- Images (`.png`, `.jpg`, etc.), audio, video, and PDFs return multimodal content blocks (https://docs.langchain.com/javascript/langchain/messages#multimodal).\n- For images and PDFs, pagination via `offset`/`limit` is text-only - supply `file_path` only.',
    '\n- For images and PDFs, supply `file_path` only.',
  ],
  ['\n- Always read a file before editing it.', ''],
];

/** `ls` 與 `glob`、`grep` 的分工（#3515）：名字像、容易選錯。 */
const LS_DESCRIPTION =
  'Lists the direct entries of one directory. To find files by name use glob; to search file contents use grep.';

const LS_TRIMS: readonly (readonly [string, string])[] = [
  ['Lists all files in a directory.', LS_DESCRIPTION],
  [
    '\n\nThis is useful for exploring the filesystem and finding the right file to read or edit.\nYou should almost ALWAYS use this tool before using the read_file or edit_file tools.',
    '',
  ],
];
const EDIT_FILE_TRIMS: readonly (readonly [string, string])[] = [
  [
    '\n- Prefer editing an existing file over creating a new one.\n- Only use emojis if the user explicitly requests it.',
    '',
  ],
];
const DELETE_TRIMS: readonly (readonly [string, string])[] = [
  ['\n- Permanently removes the file or directory at the given absolute path.', ''],
  [' Prefer\n  deleting a directory in one call over deleting each file individually.', ''],
];

/** 基座檔案工具的原描述，每個進程算一次。 */
let baseDescriptions: Readonly<Record<string, string>> | undefined;

function baseDescriptionsOf(): Readonly<Record<string, string>> {
  if (baseDescriptions !== undefined) return baseDescriptions;
  // 工具建出來不碰 backend（執行時才 `resolveBackend`），所以給個空殼就夠。
  const { tools } = createFilesystemMiddleware({ backend: {} as never });
  baseDescriptions = Object.fromEntries(
    (tools ?? []).map((each) => [each.name, String(each.description)]),
  );
  return baseDescriptions;
}

/** 在基座的原描述裡逐一換掉 `[from, to]`；找不到就拋，讓升版時的改動顯形。 */
function swap(tool: string, ...swaps: readonly (readonly [string, string])[]): string {
  return swaps.reduce((description, [from, to]) => {
    if (!description.includes(from)) {
      throw new Error(
        `deepagents 的 ${tool} 工具描述不是預期的樣子，找不到「${from}」：升版後要對一次 fs-tool-descriptions.ts`,
      );
    }
    return description.replace(from, to);
  }, baseDescriptionsOf()[tool] ?? '');
}

function grepRegexpDescription(): string {
  const description = baseDescriptionsOf()['grep'];
  const end = description?.indexOf(BASE_GREP_LITERAL_HEAD_END) ?? -1;
  if (
    description === undefined ||
    !description.startsWith(BASE_GREP_LITERAL_HEAD_START) ||
    end < 0
  ) {
    throw new Error(
      'deepagents 的 grep 工具描述不是預期的樣子，找不到講字面比對的開頭：升版後要對一次 fs-tool-descriptions.ts',
    );
  }
  return GREP_REGEXP_HEAD;
}

/**
 * 讀到哪（`read-continuation.ts`）與搜尋說明（`search-descriptions.ts`）掛上之後，基座檔案工具該用的描述。
 *
 * @param mounted - 這次組裝掛了哪幾顆。
 * @param options - `tool-fs` 設定（#1605）：`read_file` 描述裡的預設行數用 `readLimit`；缺席用 {@link READ_LIMIT}。
 * @returns 要交給 `createFilesystemMiddleware({ customToolDescriptions })` 的表；`ls`、`edit_file`、`delete` 永遠在裡面（#3014）。
 */
export function filesystemToolDescriptions(
  mounted: MountedDescriptionMiddleware,
  options?: Pick<FileToolsOptions, 'readLimit'>,
): FilesystemToolDescriptions {
  const { readContinuation: readFile, searchDescriptions: search } = mounted;
  return {
    ls: swap('ls', ...LS_TRIMS),
    edit_file: swap('edit_file', ...EDIT_FILE_TRIMS),
    delete: swap('delete', ...DELETE_TRIMS),
    ...(readFile && {
      read_file: swap(
        'read_file',
        [BASE_READ_DEFAULT, `By default, it reads up to ${options?.readLimit ?? READ_LIMIT} lines`],
        [BASE_READ_LINE_PREFIX, READ_LINE_PREFIX],
        ...READ_FILE_TRIMS,
      ),
    }),
    ...(search && {
      grep: grepRegexpDescription(),
      glob: swap('glob', [BASE_GLOB_HEAD, GLOB_HEAD]),
    }),
  };
}
