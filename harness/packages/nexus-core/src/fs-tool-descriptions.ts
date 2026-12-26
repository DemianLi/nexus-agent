/**
 * 基座檔案工具的描述，換成講我們實際行為的精簡英文。
 *
 * 換的方式是 `createFilesystemMiddleware` 的
 * `customToolDescriptions`（認 `ls`、`read_file`、`write_file`、`edit_file`、`delete`、`glob`、`grep`、`execute`，`deepagents@1.13.1`，
 * `dist/langsmith-zm0ILQsV.js:2363-2407`）。
 *
 * 行號那一句寫 tab：基座寫「two spaces」、實際是 tab
 * （`formatContentWithLineNumbers`，`dist/langsmith-zm0ILQsV.js:155`），帶著前綴 `write_file` 不會出錯，只會靜靜把檔案寫壞。
 *
 * ## 開不開，看讀到哪與搜尋說明掛不掛
 *
 * 描述講實際行為，行為不在就是在說謊：`read_file` 的預設行數只在 `read-continuation.ts` 掛上時寫（預設的 `limit` 是它的
 * `wrapToolCall` 填的）；`grep`、`glob` 講的是工作區 backend 的語意，跟 `search-descriptions.ts` 同一個條件
 * （`FoldOptions.workspaceSearch`）一起換。fold 決定兩顆掛不掛，在同一處算好這份描述，放進 `FoldedAgentParams.fileToolDescriptions`。
 *
 * ## `read_file` 的 JSON schema 換不掉，留在 `read-continuation.ts`
 *
 * `customToolDescriptions` 只換描述。schema 那一半仍由 `read-continuation.ts` 的 `wrapModelCall` 在模型那一側換（偏離，理由 1）。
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
  /** `/large_tool_results/` 那一格是記憶體（沒有工具結果暫存），`grep` 說明要點名它也是字面比對。只在搜尋說明掛著時看得到。 */
  readonly literalToolResults?: boolean;
}

/** `createFilesystemMiddleware` 的 `customToolDescriptions` 形狀。 */
export type FilesystemToolDescriptions = Readonly<
  Record<'ls' | 'write_file' | 'edit_file' | 'delete', string> &
    Partial<Record<'read_file' | 'grep' | 'glob', string>>
>;

/** 各工具基座原描述的第一句（升版絆索）。 */
export const BASE_DESCRIPTION_HEADS = {
  ls: 'Lists all files in a directory.',
  read_file: 'Reads a file from the filesystem.',
  write_file: 'Writes content to a file.',
  edit_file: 'Performs exact string replacements in files.',
  delete: 'Deletes a file or directory from the filesystem.',
  glob: 'Find files matching a glob pattern, returning absolute paths.',
  grep: 'Search for a LITERAL text pattern across files (NOT regex).',
} as const;

const LS =
  'List the direct entries of one directory. Use glob to find files by name, grep to search contents.';

const WRITE_FILE =
  'Create a file, or replace all of it. To change part of an existing file use edit_file.';

const EDIT_FILE =
  'Replace an exact string in a file. You must read the file before editing; keep its indentation and leave out line-number prefixes.';

const DELETE = 'Delete a file or directory (recursively). Cannot be undone.';

const GLOB =
  'Find files (not directories) by path pattern, including hidden and ignored files, in modification-time order ' +
  '(oldest first); skips symlinked directories. Use grep to search contents.';

const GREP =
  'Search file contents with a ripgrep regular expression (literal under `/conversation_history/`); skips symlinked directories. ' +
  'Use glob for file names, read_file for a file you already know.';

/** 沒有工具結果暫存時那一版：多一格字面比對，其餘寫短，完整版的工具 schema 才不超過固定佔用上限（`context-budget.test.ts`）。 */
const GREP_LITERAL_TOOL_RESULTS =
  'Search file contents with a ripgrep regular expression (literal under `/conversation_history/`, `/large_tool_results/`); skips symlink dirs. ' +
  'Use glob for file names, read_file for a known file.';

function readFileDescription(readLimit: number): string {
  return (
    `Read a file. By default, it reads up to ${readLimit} lines; page long files with offset/limit. To find which file ` +
    'or line has something, use grep. Each line is its number, a tab, then the content: never copy the number or tab into ' +
    '`write_file` or `edit_file` strings. For images and PDFs pass `file_path` only.'
  );
}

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

function replace(tool: keyof typeof BASE_DESCRIPTION_HEADS, text: string): string {
  const head = BASE_DESCRIPTION_HEADS[tool];
  if (!(baseDescriptionsOf()[tool] ?? '').startsWith(head)) {
    throw new Error(
      `deepagents 的 ${tool} 工具描述不是預期的樣子，開頭不是「${head}」：升版後要對一次 fs-tool-descriptions.ts`,
    );
  }
  return text;
}

/**
 * 讀到哪（`read-continuation.ts`）與搜尋說明（`search-descriptions.ts`）掛上之後，基座檔案工具該用的描述。
 *
 * @param options - `tool-fs` 設定：`read_file` 描述裡的預設行數用 `readLimit`；缺席用 {@link READ_LIMIT}。
 * @returns 要交給 `createFilesystemMiddleware({ customToolDescriptions })` 的表。
 */
export function filesystemToolDescriptions(
  mounted: MountedDescriptionMiddleware,
  options?: Pick<FileToolsOptions, 'readLimit'>,
): FilesystemToolDescriptions {
  const { readContinuation: readFile, searchDescriptions: search } = mounted;
  return {
    ls: replace('ls', LS),
    write_file: replace('write_file', WRITE_FILE),
    edit_file: replace('edit_file', EDIT_FILE),
    delete: replace('delete', DELETE),
    ...(readFile && {
      read_file: replace('read_file', readFileDescription(options?.readLimit ?? READ_LIMIT)),
    }),
    ...(search && {
      grep: replace('grep', mounted.literalToolResults === true ? GREP_LITERAL_TOOL_RESULTS : GREP),
      glob: replace('glob', GLOB),
    }),
  };
}
