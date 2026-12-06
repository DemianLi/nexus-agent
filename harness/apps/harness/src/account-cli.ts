#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { ACCOUNT_ROLES, ACCOUNTS_FILE } from './accounts/account-file.js';
import type { AccountRole } from './accounts/account-file.js';
import { AccountStore } from './accounts/account-store.js';
import { assertPatchesOutsideWorkspace } from './assembly-root.js';
import { resolveHarnessHome } from './harness-home.js';
import { HARNESS_VERSION } from './harness-version.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { accountPolicyPlugin } from './settings/account-policy.js';
import { startupSetting } from './settings/startup.js';

import { join } from 'node:path';

export const ACCOUNT_CLI_USAGE = `用法：account add --id <帳號> --role <角色> [選項]

命令：
  add                       建一個帳號。密碼從終端提示輸入（不回顯、輸入兩次）；標準輸入不是終端時，整個標準輸入就是密碼

選項：
  --id <帳號>               小寫英數開頭、只含小寫英數與 . _ -、最長 64 字
  --role <角色>             ${ACCOUNT_ROLES.join('、')}
  --patch <file>            serve 帶的 --patch（可多次）。帳號規則讀有效的清單，不給就用出貨的規則
  --workspace <dir>         serve 帶的 --workspace
  --help                    印這段話
  --version                 印這個 harness 的版本就退出

帳號檔是 $NEXUS_AGENT_HOME/accounts.json（沒設就是 ~/.nexus-agent），權限 0600；誰擁有那個 home，誰就能建。
命令參數不收密碼：寫在命令列上，共用主機上的其他人用 ps 看得到。`;

export interface AccountCliPrinter {
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

export interface AccountCliOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly readPassword?: () => Promise<string>;
  readonly printer?: AccountCliPrinter;
}

const consolePrinter: AccountCliPrinter = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

class UsageError extends Error {}

const REJECTION_TEXT: Readonly<Record<string, string>> = {
  invalid_id: '帳號 id 不合格：小寫英數開頭、只含小寫英數與 . _ -、最長 64 字。',
  exists: '這個帳號已經存在。',
  too_short: '密碼太短，沒有達到有效規則的最短長度。',
  reused: '密碼與最近用過的相同。',
};

interface Parsed {
  readonly id: string;
  readonly role: AccountRole;
  readonly patches: readonly string[];
  readonly workspace?: string;
}

function parse(argv: readonly string[]): Parsed | 'help' | 'version' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        id: { type: 'string' },
        role: { type: 'string' },
        patch: { type: 'string', multiple: true },
        workspace: { type: 'string' },
        help: { type: 'boolean', default: false },
        version: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new UsageError(`${reason}\n命令參數不收密碼。\n\n${ACCOUNT_CLI_USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help === true) return 'help';
  if (values.version === true) return 'version';
  if (positionals.length !== 1 || positionals[0] !== 'add') {
    throw new UsageError(
      `只有 add 一個命令，而且不收別的位置參數（密碼不能寫在命令列上）。\n\n${ACCOUNT_CLI_USAGE}`,
    );
  }
  if (values.id === undefined || values.id === '') {
    throw new UsageError(`要用 --id 給帳號。\n\n${ACCOUNT_CLI_USAGE}`);
  }
  const role = values.role;
  if (role === undefined || !(ACCOUNT_ROLES as readonly string[]).includes(role)) {
    throw new UsageError(`--role 要是 ${ACCOUNT_ROLES.join('、')} 之一。\n\n${ACCOUNT_CLI_USAGE}`);
  }
  const patches = values.patch ?? [];
  if (patches.some((patch) => patch.trim() === '')) {
    throw new UsageError(`--patch 要給一個檔案路徑。\n\n${ACCOUNT_CLI_USAGE}`);
  }
  if (values.workspace?.trim() === '') {
    throw new UsageError(`--workspace 要給一個目錄。\n\n${ACCOUNT_CLI_USAGE}`);
  }
  return {
    id: values.id,
    role: role as AccountRole,
    patches,
    ...(values.workspace !== undefined && { workspace: values.workspace }),
  };
}

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let text = '';
    const finish = (settle: () => void): void => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      process.stderr.write('\n');
      settle();
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish(() => {
            resolve(text);
          });
          return;
        }
        if (char === '\u0003') {
          finish(() => {
            reject(new UsageError('已取消。'));
          });
          return;
        }
        if (char === '\u007f' || char === '\b') {
          text = [...text].slice(0, -1).join('');
        } else {
          text += char;
        }
      }
    };
    input.on('data', onData);
  });
}

async function readPipedPassword(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text.replace(/\r?\n$/u, '');
}

async function defaultReadPassword(): Promise<string> {
  if (!process.stdin.isTTY) return readPipedPassword();
  const first = await readHidden('密碼：');
  const second = await readHidden('再輸入一次：');
  if (first !== second) throw new UsageError('兩次輸入的密碼不一樣。');
  return first;
}

/**
 * @returns 退出碼：0 成功、1 帳號簿拒收或寫不了、2 用法錯。
 */
export async function runAccountCli(options: AccountCliOptions): Promise<number> {
  const printer = options.printer ?? consolePrinter;
  let parsed: Parsed | 'help' | 'version';
  try {
    parsed = parse(options.argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    printer.error(error.message);
    return 2;
  }
  if (parsed === 'help') {
    printer.log(ACCOUNT_CLI_USAGE);
    return 0;
  }
  if (parsed === 'version') {
    printer.log(HARNESS_VERSION);
    return 0;
  }
  try {
    const env = options.env ?? process.env;
    await assertPatchesOutsideWorkspace({
      workspace: parsed.workspace,
      cwd: process.cwd(),
      patches: parsed.patches,
    });
    const loaded = await loadDefaultPlugins({
      serve: true,
      env,
      warn: () => undefined,
      ...(parsed.patches.length > 0 && { patches: parsed.patches }),
    });
    const policy = startupSetting(loaded.plugins, accountPolicyPlugin);
    const password = await (options.readPassword ?? defaultReadPassword)();
    const store = AccountStore.load(join(resolveHarnessHome(env), ACCOUNTS_FILE), { policy });
    const result = await store.create({ id: parsed.id, role: parsed.role, password });
    if (!result.ok) {
      printer.error(`拒絕：${REJECTION_TEXT[result.reason] ?? result.reason}`);
      return 1;
    }
    printer.log(`已建帳號 ${parsed.id}（${parsed.role}）。`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      printer.error(error.message);
      return 2;
    }
    printer.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const code = await runAccountCli({ argv: process.argv.slice(2) });
  process.exitCode = code;
}
