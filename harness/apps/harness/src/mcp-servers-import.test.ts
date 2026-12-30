/**
 * `mcpServers` 片段轉列：收哪些、拒哪些、訊息裡不帶值。期望值是手寫的字面值。
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { importMcpServers } from './mcp-servers-import.js';
import { runPluginCli } from './plugin-cli.js';

async function connectionOf(server: unknown): Promise<unknown> {
  const result = await importMcpServers({ mcpServers: { s: server } });
  if (!('rows' in result)) throw new Error(result.problems.join('\n'));
  return result.rows[0]?.config.connection;
}

async function problemsOf(value: unknown): Promise<string> {
  const result = await importMcpServers(value);
  if (!('problems' in result)) throw new Error('應該被拒絕');
  return result.problems.join('\n');
}

const refused = (server: unknown): Promise<string> => problemsOf({ mcpServers: { s: server } });

describe('收下的', () => {
  it('兩台轉成兩列，id 與 serverName 各自一個', async () => {
    const result = await importMcpServers({
      mcpServers: { a: { command: 'x' }, b: { url: 'https://h/mcp' } },
    });
    expect(result).toEqual({
      credentials: [],
      rows: [
        {
          id: 'mcp-a',
          name: '@nexus/plugin-mcp',
          config: { serverName: 'a', connection: { transport: 'stdio', command: 'x' } },
        },
        {
          id: 'mcp-b',
          name: '@nexus/plugin-mcp',
          config: { serverName: 'b', connection: { transport: 'http', url: 'https://h/mcp' } },
        },
      ],
    });
  });

  it.each(['stdio', undefined])('type %s 帶 command 是 stdio', async (type) => {
    expect(await connectionOf({ type, command: 'x', args: ['-v', '--dir', '/d'] })).toEqual({
      transport: 'stdio',
      command: 'x',
      args: ['-v', '--dir', '/d'],
    });
  });

  it.each(['http', 'streamable-http', undefined])('type %s 帶 url 是 http', async (type) => {
    expect(await connectionOf({ type, url: 'https://h/mcp?v=2#top' })).toEqual({
      transport: 'http',
      url: 'https://h/mcp?v=2#top',
    });
  });

  it('env 整格 ${NAME} 與 header 的前綴接 ${NAME} 轉成憑證引用，名字列出來', async () => {
    const result = await importMcpServers({
      mcpServers: {
        a: { command: 'x', env: { GITHUB_TOKEN: '${GH_PAT}', LANG: 'C', MY_KEY: '' } },
        b: {
          url: 'https://h',
          headers: {
            Authorization: 'Bearer ${GH_PAT}',
            'X-Api-Key': '${OTHER}',
            'X-Trace': 'id-${TRACE}',
            'X-Plain': 'hello',
          },
        },
      },
    });
    if (!('rows' in result)) throw new Error(result.problems.join('\n'));
    expect(result.credentials).toEqual(['GH_PAT', 'OTHER', 'TRACE']);
    expect(result.rows.map((row) => row.config.connection)).toEqual([
      {
        transport: 'stdio',
        command: 'x',
        env: { GITHUB_TOKEN: { credential: 'GH_PAT' }, LANG: 'C', MY_KEY: '' },
      },
      {
        transport: 'http',
        url: 'https://h',
        headers: {
          Authorization: { credential: 'GH_PAT', prefix: 'Bearer ' },
          'X-Api-Key': { credential: 'OTHER' },
          'X-Trace': { credential: 'TRACE', prefix: 'id-' },
          'X-Plain': 'hello',
        },
      },
    ]);
  });

  it('url 裡名字像金鑰但沒有值，放行', async () => {
    expect(await connectionOf({ url: 'https://h/mcp?token=' })).toMatchObject({
      transport: 'http',
    });
  });

  it.each([
    [['--token', '--verbose']],
    [['--token=']],
    [['-e', 'GITHUB_TOKEN']],
    [['--mode=fast', 'Accept: text/plain']],
    [['--api-key']],
    [['run', 'token', 'x']],
    [['--token=', 'positional']],
    [['--token', '-starts-with-dash', 'u:pw-0123456789@host']],
    [['run --token --verbose']],
    [['https://keycloak.example:8443/x', 'repo/token-server:1.2']],
    [['--header', '{"X-Api-Key":""}', 'https://h:8443/a@b']],
    [['repo/token-server:latest', 'https://token.example:8443', 'https://h/?token=&x=1']],
    [["token=''", '{"apiKey":"","a":1}', '{"token":[]}', 'token=,']],
  ])('args %j 沒有直接寫值，放行', async (args) => {
    expect(await connectionOf({ command: 'x', args })).toMatchObject({ args });
  });
});

describe('拒絕的', () => {
  const S = 'sk-literal-0123456789';

  it.each<[string, unknown, string]>([
    ['不是表', 'x', '要是一張表'],
    ['sse', { type: 'sse', url: 'https://h' }, '不支援 sse'],
    ['別的 type', { type: 'ws', url: 'https://h' }, 'type 只收'],
    ['沒有 command 也沒有 url', {}, '沒有 command 也沒有 url'],
    ['stdio 缺 command', { type: 'stdio' }, 'connection.command'],
    ['http 缺 url', { type: 'http' }, 'connection.url'],
    ['不認得的欄位', { command: 'x', disabled: true, envFile: 'f' }, 'disabled、envFile'],
    ['兩邊都寫', { command: 'x', url: 'https://h' }, '不認得的欄位：url'],
    ['stdio 帶 headers', { command: 'x', headers: {} }, '不認得的欄位：headers'],
    ['http 帶 env', { url: 'https://h', env: {} }, '不認得的欄位：env'],
    ['args 不是陣列', { command: 'x', args: 'a' }, 'connection.args'],
    ['env 不是表', { command: 'x', env: ['A=1'] }, 'env 要是一張表'],
    ['env 值不是字串', { command: 'x', env: { A: { credential: 'B' } } }, 'env.A 要是字串'],
    ['command 有變數', { command: '${BIN}' }, 'command 裡有'],
    ['args 有變數', { command: 'x', args: ['a', '${DIR}/f'] }, 'args.1 裡有'],
    ['url 有變數', { url: 'https://${HOST}/mcp' }, 'url 裡有'],
    ['env 預設值', { command: 'x', env: { A: '${B:-c}' } }, 'env.A 的'],
    ['env 帶前綴', { command: 'x', env: { A: 'p${B}' } }, 'env.A 的'],
    ['env 變數後面還有字', { command: 'x', env: { A: '${B}x' } }, 'env.A 的'],
    ['header 兩個變數', { url: 'https://h', headers: { A: '${B}${C}' } }, 'headers.A 的'],
    ['header 預設值', { url: 'https://h', headers: { A: 'p ${B:-c}' } }, 'headers.A 的'],
    ['env 金鑰', { command: 'x', env: { api_key: S } }, 'env.api_key 直接寫了值'],
    ['env 密碼', { command: 'x', env: { DB_PASSWORD: S } }, '直接寫了值'],
    ['env secret', { command: 'x', env: { CLIENT_SECRET: S } }, '直接寫了值'],
    ['Authorization', { url: 'https://h', headers: { Authorization: S } }, '直接寫了值'],
    [
      'Proxy-Authorization',
      { url: 'https://h', headers: { 'proxy-authorization': S } },
      '直接寫了值',
    ],
    ['X-API-Key', { url: 'https://h', headers: { 'X-API-Key': S } }, '直接寫了值'],
    ['前綴裡藏金鑰', { url: 'https://h', headers: { Authorization: `${S}\${A}` } }, '前綴只能'],
    ['url 帳密', { url: `https://u:${S}@h/mcp` }, 'connection.url'],
    ['url 參數', { url: `https://h/mcp?v=1&api_key=${S}` }, 'url 裡直接寫了'],
    ['url 片段', { url: `https://h/mcp#access_token=${S}` }, 'url 裡直接寫了'],
    ['url 參數後的片段', { url: `https://h/mcp?v=1#access_token=${S}` }, 'url 裡直接寫了'],
    ['args 不是字串', { command: 'x', args: [1] }, 'connection.args.0'],
    ['url 不是字串', { url: 1 }, 'connection.url'],
    ['command 不是字串', { command: 1 }, 'connection.command'],
    ['args 分開', { command: 'x', args: ['--api-key', S] }, 'args.0'],
    ['args 黏著', { command: 'x', args: [`--token=${S}`] }, 'args.0'],
    ['args 指派', { command: 'x', args: ['-e', `API_KEY=${S}`] }, 'args.1'],
    ['args header', { command: 'x', args: ['--header', `X-API-Key: ${S}`] }, 'args.1'],
    ['args header 黏著', { command: 'x', args: [`--header=Authorization:Bearer ${S}`] }, 'args.0'],
    ['args 兩層等號', { command: 'x', args: [`--env=API_KEY=${S}`] }, 'args.0'],
    ['args 網址第二個參數', { command: 'x', args: [`https://h/?a=1&api_key=${S}`] }, 'args.0'],
    ['args 黏著短旗標', { command: 'x', args: [`-HAuthorization: Bearer ${S}`] }, 'args.0'],
    ['args 裡的 JSON', { command: 'x', args: ['-H', `{"X-API-Key":"${S}"}`] }, 'args.1'],
    ['args 單一字串空白分開', { command: 'x', args: [`run --api-key ${S}`] }, 'args.0'],
    ['args 授權旗標分開', { command: 'x', args: ['--authorization', `Bearer ${S}`] }, 'args.0'],
    ['args 連線字串', { command: 'x', args: [`postgres://u:${S}@h/db`] }, 'args.0'],
    ['command 裡的金鑰', { command: `srv --token=${S}` }, 'command 裡直接寫了'],
    [
      'env 值裡的 JSON',
      { command: 'x', env: { HEADERS: `{"Authorization":"Bearer ${S}"}` } },
      'env.HEADERS 的值裡',
    ],
    ['header 值裡', { url: 'https://h', headers: { X: `api_key=${S}` } }, 'headers.X 的值裡'],
    [
      'header 前綴裡',
      { url: 'https://h', headers: { X: `token=${S} \${A}` } },
      'headers.X 的前綴裡',
    ],
    ['url 分號', { url: `https://h/p?a=1;api_key=${S}` }, 'url 裡直接寫了'],
    ['url 編碼的名字', { url: `https://h/p?api_%6Bey=${S}` }, 'url 裡直接寫了'],
    ['url 路徑裡', { url: `https://h/token=${S}` }, 'url 裡直接寫了'],
    ['__proto__', JSON.parse('{"command":"x","env":{"__proto__":"v"}}'), '名字不能用'],
    ['__jsExpr', { command: 'x', env: { __jsExpr: 'v' } }, '名字不能用'],
    [
      'header 名稱不合法',
      { url: 'https://h', headers: { ok: 'v', [`bad ${S}`]: 'v' } },
      '第 2 個的名字',
    ],
    ...(
      [
        ['密碼帶斜線', `postgres://u:ab/${S}@h/db`],
        ['密碼帶井號', `postgres://u:ab#${S}@h/db`],
        ['密碼帶問號', `redis://u:ab?${S}@h`],
        ['只有帳號段', `https://${S}@github.com/x`],
        ['跳脫過的 JSON', `{\\"token\\":\\"${S}\\"}`],
        ['值以逗號開頭', `password=,${S}`],
        ['值以 & 開頭', `password=&${S}`],
        ['值以右括號開頭', `password=}${S}`],
        ['值以空引號開頭', `token=""${S}`],
        ['斜線開頭的選項', `/apikey:${S}`],
        ['斜線後帶空白', `/token: ${S}`],
        ['名字帶索引', `token[0]=${S}`],
        ['名字編碼', `https://h/?api_%6Bey=${S}`],
        ['等號編碼', `API_KEY%3D${S}`],
        ['解碼後像下一個參數', `password=%26${S}=`],
      ] as const
    ).map(([name, arg]): [string, unknown, string] => [
      name,
      { command: 'x', args: [arg] },
      'args.0',
    ]),
  ])('%s', async (_name, server, expected) => {
    const message = await refused(server);
    expect(message).toContain(expected);
    expect(message).toContain('server "s"');
    expect(message).not.toContain(S);
  });

  it('形狀怪的欄位名只說第幾個', async () => {
    const message = await refused({ command: 'x', 'sk weird': 1 });
    expect(message).toContain('第 2 個');
    expect(message).not.toContain('sk weird');
  });

  it('名字不合的 server：指出是哪一個', async () => {
    expect(await problemsOf({ mcpServers: { 'bad name': { command: 'x' } } })).toContain(
      'server "bad name"：名字只能',
    );
  });

  it('一台好一台壞：整段不轉', async () => {
    const result = await importMcpServers({
      mcpServers: { good: { command: 'x' }, bad: { type: 'sse' } },
    });
    expect(result).not.toHaveProperty('rows');
  });

  it.each<[unknown, string]>([
    [[], '片段要是一張表'],
    [null, '片段要是一張表'],
    [{ servers: {}, inputs: [] }, 'VS Code'],
    [{ mcpServers: { a: { command: 'x' } }, extra: 1 }, '最外層不認得的欄位：extra'],
    [{}, '至少有一台'],
    [{ mcpServers: {} }, '至少有一台'],
    [{ mcpServers: [] }, '至少有一台'],
  ])('最外層 %j', async (value, expected) => {
    expect(await problemsOf(value)).toContain(expected);
  });
});

describe('import-mcp 指令', () => {
  async function run(argv: string[], stdin: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPluginCli({
      argv,
      env: {},
      stdin: () => stdin,
      printer: { log: (line) => out.push(line), error: (line) => err.push(line) },
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  const argv = ['import-mcp', '--file', '-', '--workspace', '/w'];

  it('標準輸出是可以直接存檔的 patch，憑證名走標準錯誤', async () => {
    const { code, out, err } = await run(
      argv,
      '{"mcpServers":{"a":{"command":"x","env":{"A_TOKEN":"${PAT}"}}}}',
    );
    expect(code).toBe(0);
    expect(parseYaml(out)).toEqual([
      {
        insert: [
          {
            id: 'mcp-a',
            name: '@nexus/plugin-mcp',
            config: {
              serverName: 'a',
              connection: {
                transport: 'stdio',
                command: 'x',
                env: { A_TOKEN: { credential: 'PAT' } },
              },
            },
          },
        ],
      },
    ]);
    expect(err).toContain('PAT');
  });

  it('有一台不能轉：非零結束、標準輸出是空的', async () => {
    const { code, out, err } = await run(
      argv,
      '{"mcpServers":{"a":{"command":"x"},"b":{"type":"sse"}}}',
    );
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('server "b"');
  });

  it.each([
    ['同一個名字寫兩次', '{"mcpServers":{"a":{"command":"x"},"a":{"command":"sk-literal-99"}}}'],
    ['壞掉的 JSON', '{"mcpServers": "sk-literal-99'],
  ])('%s：拒絕、不回印內容', async (_name, text) => {
    const { code, out, err } = await run(argv, text);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).not.toContain('sk-literal-99');
  });

  it('解析器的警告不引用片段原文', async () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    onTestFinished(() => warned.mockRestore());
    await run(argv, '{"mcpServers": !unknown "sk-literal-99"}');
    expect(warned).not.toHaveBeenCalled();
  });

  it.each([[['import-mcp']], [['import-mcp', '--file', '']], [['import-mcp', 'x', '--file', '-']]])(
    '用法錯 %j',
    async (bad) => {
      const { code, err } = await run(bad, '{}');
      expect(code).toBe(2);
      expect(err).toContain('用法：plugin');
    },
  );
});
