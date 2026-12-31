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

  it('名字帶 AUTHORIZATION、值寫成 ${NAME}：轉成憑證引用', async () => {
    expect(await connectionOf({ command: 'x', env: { HTTP_AUTHORIZATION: '${A}' } })).toMatchObject(
      { env: { HTTP_AUTHORIZATION: { credential: 'A' } } },
    );
    expect(
      await connectionOf({ url: 'https://h', headers: { 'X-Authorization': 'Bearer ${A}' } }),
    ).toMatchObject({ headers: { 'X-Authorization': { credential: 'A', prefix: 'Bearer ' } } });
  });

  it.each([
    [['-v', '--dir', '/d', '50%', '%zz']],
    [['https://host.example:8443/x', '@scope/package', 'repo/server:1.2', 'user@host']],
  ])('args %j 放行', async (args) => {
    expect(await connectionOf({ command: 'x', args })).toMatchObject({ args });
  });

  it.each(['Token ', 'Bearer ', ''])('前綴「%s」接 ${NAME}：兩種 header 名都收', async (prefix) => {
    const value = `${prefix}\${A}`;
    const expected = prefix === '' ? { credential: 'A' } : { credential: 'A', prefix };
    expect(
      await connectionOf({ url: 'https://h', headers: { Authorization: value, X: value } }),
    ).toMatchObject({ headers: { Authorization: expected, X: expected } });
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
    ['env 授權', { command: 'x', env: { HTTP_AUTHORIZATION: S } }, '直接寫了值'],
    ['X-Authorization', { url: 'https://h', headers: { 'X-Authorization': S } }, '直接寫了值'],
    ['前綴裡藏金鑰', { url: 'https://h', headers: { Authorization: `${S}\${A}` } }, '前綴只能'],
    [
      'X-Authorization 前綴不是一個詞',
      { url: 'https://h', headers: { 'X-Authorization': 'id-${A}' } },
      '前綴只能',
    ],
    ['url 帳密', { url: `https://u:${S}@h/mcp` }, 'connection.url'],
    ...(
      [
        ['密碼帶斜線', `postgresql://u:a/${S}@h/db`],
        ['密碼帶井號', `postgresql://u:a#${S}@h/db`],
        ['密碼帶問號', `postgresql://u:a?${S}@h/db`],
        ['密碼帶空白', `postgresql://u:a ${S}@h/db`],
        ['跳脫過的 JSON', `{\\"token\\":\\"${S}\\"}`],
        ['斜線開頭', `/token:${S}`],
        ['索引寫法', `headers[Authorization]=${S}`],
        ['env 索引寫法', `env["API_KEY"]="${S}"`],
        ['name／value 物件', `{"name":"API_KEY","value":"${S}"}`],
        ['旗標本身', '--token'],
        ['& 開頭的值', `--password=&${S}`],
        ['編碼過的字', `api_%6Bey=${S}`],
        ['secret 一詞', `client_secret=${S}`],
        ['還原後字不見、原文有', `%aAuthorization ${S}`],
        ['壞掉的 % 旁邊', `%zz%token=${S}`],
      ] as const
    ).map(([name, arg]): [string, unknown, string] => [
      name,
      { command: 'x', args: [arg] },
      'args.0 有像金鑰',
    ]),
    ['分開寫的旗標', { command: 'x', args: ['--token', S] }, 'args.0 有像金鑰'],
    ['command', { command: `srv --token=${S}` }, 'command 有像金鑰'],
    ['url 欄位', { url: `https://h/p?api_%6Bey=${S}` }, 'url 有像金鑰'],
    ['url 欄位帶 @', { url: `https://h/a@${S}` }, 'url 有像金鑰'],
    ['env 值', { command: 'x', env: { DB: `postgres://u:${S}@h` } }, 'env.DB 的值有像金鑰'],
    ['header 值', { url: 'https://h', headers: { X: `token=${S}` } }, 'headers.X 的值有像金鑰'],
    [
      'header 前綴',
      { url: 'https://h', headers: { X: `token=${S} \${A}` } },
      'headers.X 的前綴有像金鑰',
    ],
    ['args 不是字串', { command: 'x', args: [1] }, 'connection.args.0'],
    ['url 不是字串', { url: 1 }, 'connection.url'],
    ['command 不是字串', { command: 1 }, 'connection.command'],
    ['__proto__', JSON.parse('{"command":"x","env":{"__proto__":"v"}}'), '名字不能用'],
    ['__jsExpr', { command: 'x', env: { __jsExpr: 'v' } }, '名字不能用'],
    [
      'header 名稱不合法',
      { url: 'https://h', headers: { ok: 'v', [`bad ${S}`]: 'v' } },
      '第 2 個的名字',
    ],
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
