/**
 * 把市面上的 `mcpServers` 片段轉成清單上的 `@nexus/plugin-mcp` 列。只做轉換，不讀寫檔。
 *
 * - 一段裡只要有一台、一個欄位轉不了，整段都不轉（沒有部分成功）。
 * - 秘密不進設定檔：`env` 整格是 `${NAME}`、或 header 是「前綴接 `${NAME}`」時轉成憑證引用；其他 `${` 一律拒絕。
 *   名字像金鑰卻直接寫了值的也拒絕；名字看不出來的明文認不出來。
 * - 訊息只寫 server 名、欄位路徑與形狀安全的欄位名，不寫使用者填的值。
 * - 列的形狀由 `@nexus/plugin-mcp` 那一列的 `Config` 判（照列名載入，同宿主掛列時），這裡不另寫一份。
 *
 * @module
 */

import { AUTHORIZATION_HEADER_NAMES, CREDENTIAL_REF_PATTERN } from '@nexus/mcp-pool';

import { MCP_PLUGIN_MODULE } from './per-thread-mcp-report.js';
import { resolveEntryModule } from './plugin-config.js';

/** 要插進清單的一列。 */
export interface ImportedMcpRow {
  readonly id: string;
  readonly name: string;
  readonly config: {
    readonly serverName: string;
    readonly connection: Readonly<Record<string, unknown>>;
  };
}

export type McpImportResult =
  | { readonly rows: readonly ImportedMcpRow[]; readonly credentials: readonly string[] }
  | { readonly problems: readonly string[] };

/** 名字像金鑰。 */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/iu;

/** 整個字串以一個 `${NAME}` 結尾；前一段是前綴。 */
const TRAILING_REFERENCE = /^([\s\S]*)\$\{([^}]*)\}$/u;

/** 授權類 header 的前綴只收空的或一個 scheme 詞（`Bearer `）；別的字串會是直接寫的金鑰。 */
const SCHEME_PREFIX = /^(?:[A-Za-z]{1,16} +)?$/u;

/** 會被清單載入器或設定解析默默丟掉、拒收的鍵名。 */
const UNUSABLE_KEYS = new Set(['__proto__', '__jsExpr']);

type Table = Readonly<Record<string, unknown>>;

const isTable = (value: unknown): value is Table =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSecretName = (name: string): boolean =>
  SECRET_NAME.test(name) ||
  (AUTHORIZATION_HEADER_NAMES as readonly string[]).includes(name.toLowerCase());

/** 使用者打的欄位名：形狀單純才回印，否則只說第幾個。 */
const shownKey = (key: string, index: number): string =>
  /^[\w.-]{1,64}$/u.test(key) ? key : `第 ${String(index + 1)} 個`;

function isHeaderName(name: string): boolean {
  try {
    new Headers([[name, '']]);
    return true;
  } catch {
    return false;
  }
}

/** `env` 或 `headers`：逐格轉成字面值或憑證引用。 */
function convertValues(
  field: 'env' | 'headers',
  value: unknown,
  problem: (message: string) => void,
  credentials: Set<string>,
): unknown {
  if (value === undefined) return undefined;
  if (!isTable(value)) {
    problem(`${field} 要是一張表`);
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item], index): [string, unknown][] => {
      if (UNUSABLE_KEYS.has(key) || (field === 'headers' && !isHeaderName(key))) {
        problem(`${field} 第 ${String(index + 1)} 個的名字不能用`);
        return [];
      }
      const where = `${field}.${field === 'headers' ? key : shownKey(key, index)}`;
      if (typeof item !== 'string') {
        problem(`${where} 要是字串`);
        return [];
      }
      if (!item.includes('${')) {
        if (isSecretName(key) && item !== '') {
          problem(`${where} 直接寫了值；名字像金鑰的欄位請寫成 \${NAME}，值放憑證檔`);
        } else if (hasInlineSecret(item)) {
          problem(`${where} 的值裡直接寫了金鑰`);
        }
        return [[key, item]];
      }
      const match = TRAILING_REFERENCE.exec(item);
      const prefix = match?.[1] ?? '';
      const name = match?.[2] ?? '';
      if (
        !CREDENTIAL_REF_PATTERN.test(name) ||
        prefix.includes('${') ||
        (field === 'env' && prefix !== '')
      ) {
        problem(
          field === 'env'
            ? `${where} 的 \${…} 只認整格是 \${NAME}（不收預設值）`
            : `${where} 的 \${…} 只認「前綴接 \${NAME}」，放在最後（不收預設值）`,
        );
        return [];
      }
      if (hasInlineSecret(prefix)) {
        problem(`${where} 的前綴裡直接寫了金鑰`);
        return [];
      }
      if (field === 'headers' && isSecretName(key) && !SCHEME_PREFIX.test(prefix)) {
        problem(`${where} 的前綴只能是一個像 Bearer 的詞加空格`);
        return [];
      }
      credentials.add(name);
      return [[key, prefix === '' ? { credential: name } : { credential: name, prefix }]];
    }),
  );
}

/** 字串裡出現的「名字像金鑰」，含授權 header 的名字。 */
const SECRET_WORD = /KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION/iu;

/**
 * 一段字裡的「名字＝值」「名字: 值」，JSON 的 `"名字":"值"` 也算。值只往前看，所以 `--env=API_KEY=x` 兩層都對得到。
 * 空值不算：結尾、空引號、JSON 的收尾、查詢字串裡緊接下一個參數。
 */
const NAMED_VALUE =
  /([\w.\-[\]]+)["']?\s*([=:])(?!\s*(?:$|(?:""|'')(?:$|[\s,}\]&])|(?:\[\]|\{\})(?:$|[,}\]&])|["']?[}\]](?:$|[,}\]])|&(?:$|[\w.-]+=)|,(?:$|\s*")))/gu;

/** 一個字串裡空白分開的 `--token x`。 */
const SPACED_FLAG =
  /(?:^|\s)-{1,2}[\w.-]*(?:KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)[\w.-]*\s+(?!-)\S/iu;

/** 網址的帳號段：`://帳號@`，或密碼裡帶 `/`、`?`、`#` 的 `://帳號:密碼@`（`主機:埠` 不算）。 */
const URL_USERINFO = /:\/\/(?:[^/?#\s]*@|[^/?#\s:@]*:(?!\d+(?:[/?#\s]|$))\S*@)/u;

/** `//主機:埠` 與 `倉庫/映像:版本` 的冒號後面長這樣。 */
const PORT_OR_TAG = /^(?:\d{1,5}|v?\d+(?:\.\d+)+[\w.-]*|latest)(?=$|[/?#\s])/u;

/** 拿掉引號前的反斜線、解開 `%XX`：JSON 裡再包一層、網址編碼過的寫法。 */
const unescaped = (text: string): string =>
  text
    .replace(/\\+(["'])/gu, '$1')
    .replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

function matchesSecret(text: string): boolean {
  if (URL_USERINFO.test(text) || SPACED_FLAG.test(text)) return true;
  return [...text.matchAll(NAMED_VALUE)].some((match) => {
    const rest = text.slice(match.index + match[0].length);
    if (match[2] === ':' && text[match.index - 1] === '/' && PORT_OR_TAG.test(rest)) return false;
    return SECRET_WORD.test(match[1] as string);
  });
}

/** 這個字串裡直接寫了認得出來的金鑰。原文與解開跳脫後的都看。 */
const hasInlineSecret = (text: string): boolean =>
  matchesSecret(text) || matchesSecret(unescaped(text));

/** `args` 裡直接寫的金鑰：單一個字串裡的，或旗標與值分成兩個。 */
function secretArgument(args: readonly unknown[], index: number): boolean {
  const arg = args[index];
  if (typeof arg !== 'string') return false;
  if (hasInlineSecret(arg)) return true;
  const next = args[index + 1];
  return (
    arg.startsWith('-') &&
    !arg.includes('=') &&
    SECRET_WORD.test(arg) &&
    typeof next === 'string' &&
    !next.startsWith('-')
  );
}

/** `url` 的查詢參數與 `#` 後面，名字像金鑰且有值。 */
function secretInUrl(url: string): boolean {
  const start = url.search(/[?#]/u);
  if (start < 0) return false;
  const params = new URLSearchParams(url.slice(start).replace(/[?#]/gu, '&'));
  return [...params].some(([name, value]) => SECRET_NAME.test(name) && value !== '');
}

function convertServer(
  serverName: string,
  server: unknown,
  problem: (message: string) => void,
  credentials: Set<string>,
  schema: RowConfigSchema,
): ImportedMcpRow | undefined {
  if (!isTable(server)) {
    problem('要是一張表');
    return undefined;
  }
  const { type } = server;
  if (type === 'sse') {
    problem('type 是 sse；nexus 不支援 sse');
    return undefined;
  }
  let transport: 'stdio' | 'http';
  if (type === 'stdio' || (type === undefined && server['command'] !== undefined)) {
    transport = 'stdio';
  } else if (
    type === 'http' ||
    type === 'streamable-http' ||
    (type === undefined && server['url'] !== undefined)
  ) {
    transport = 'http';
  } else {
    problem(
      type === undefined
        ? '沒有 command 也沒有 url'
        : 'type 只收 stdio、http、streamable-http（nexus 不支援其他）',
    );
    return undefined;
  }

  const known = new Set(
    transport === 'stdio' ? ['type', 'command', 'args', 'env'] : ['type', 'url', 'headers'],
  );
  const unknown = Object.keys(server).flatMap((key, index) =>
    known.has(key) ? [] : [shownKey(key, index)],
  );
  if (unknown.length > 0) problem(`不認得的欄位：${unknown.join('、')}`);

  const { command, args, url } = server;
  const plain: [string, unknown][] =
    transport === 'stdio'
      ? [
          ['command', command],
          ...(Array.isArray(args)
            ? args.map((arg, index): [string, unknown] => [`args.${String(index)}`, arg])
            : []),
        ]
      : [['url', url]];
  for (const [where, value] of plain) {
    if (typeof value === 'string' && value.includes('${')) {
      problem(`${where} 裡有 \${…}；這一格不代入變數`);
    }
  }
  if (transport === 'stdio' && Array.isArray(args)) {
    args.forEach((_, index) => {
      if (secretArgument(args, index)) {
        problem(`args.${String(index)} 是名字像金鑰的參數，直接寫了值`);
      }
    });
  }
  if (transport === 'stdio' && typeof command === 'string' && hasInlineSecret(command)) {
    problem('command 裡直接寫了金鑰');
  }
  if (
    transport === 'http' &&
    typeof url === 'string' &&
    (secretInUrl(url) || hasInlineSecret(url))
  ) {
    problem('url 裡直接寫了金鑰');
  }

  const values =
    transport === 'stdio'
      ? { env: convertValues('env', server['env'], problem, credentials) }
      : { headers: convertValues('headers', server['headers'], problem, credentials) };
  // 沒寫的欄位是 undefined：設定解析當成缺席，印成 YAML 也不會出現。
  const connection = {
    transport,
    ...(transport === 'stdio' ? { command, args } : { url }),
    ...values,
  };
  const config = { serverName, connection };
  const checked = schema.safeParse(config);
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      const path = issue.path.map((part, index) => shownKey(String(part), index)).join('.');
      // serverName 的那一句已經在外層講了。
      if (path !== 'serverName') problem(`${path}：${issue.message}`);
      else problem('名字只能是 1 到 32 個 [A-Za-z0-9_-]');
    }
    return undefined;
  }
  return { id: `mcp-${serverName}`, name: MCP_PLUGIN_MODULE, config };
}

/** 那一列的 `Config`。 */
async function rowConfigSchema() {
  const { plugin } = await resolveEntryModule({ name: MCP_PLUGIN_MODULE });
  if (plugin.Config === undefined) throw new Error(`${MCP_PLUGIN_MODULE} 沒有 Config`);
  return plugin.Config;
}

type RowConfigSchema = Awaited<ReturnType<typeof rowConfigSchema>>;

/** 轉一整段。`value` 是解析好的片段。 */
export async function importMcpServers(value: unknown): Promise<McpImportResult> {
  if (!isTable(value)) return { problems: ['片段要是一張表，最外層是 mcpServers'] };
  if (value['servers'] !== undefined) {
    return { problems: ['不支援 VS Code 的 servers／inputs 格式；只收 mcpServers'] };
  }
  const unknown = Object.keys(value).flatMap((key, index) =>
    key === 'mcpServers' ? [] : [shownKey(key, index)],
  );
  if (unknown.length > 0) return { problems: [`最外層不認得的欄位：${unknown.join('、')}`] };
  const servers = value['mcpServers'];
  if (!isTable(servers) || Object.keys(servers).length === 0) {
    return { problems: ['mcpServers 要是一張表，而且至少有一台'] };
  }
  const schema = await rowConfigSchema();
  const problems: string[] = [];
  const credentials = new Set<string>();
  const rows = Object.entries(servers).flatMap(([name, server]) => {
    const problem = (message: string): void => {
      problems.push(`server ${JSON.stringify(name.slice(0, 64))}：${message}`);
    };
    const row = convertServer(name, server, problem, credentials, schema);
    return row === undefined ? [] : [row];
  });
  return problems.length > 0 ? { problems } : { rows, credentials: [...credentials] };
}
