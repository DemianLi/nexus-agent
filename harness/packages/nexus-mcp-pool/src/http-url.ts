/**
 * MCP server 的 HTTP 網址：`http(s)://` 加不含 `@` 的 host（帶帳密的拒收），之後是路徑、query、fragment 或結尾。
 *
 * `@nexus/plugin-mcp` 的設定 schema 用它驗 `connection.url`；宿主在組合模式的葉子換掉網址時，也照它判斷原網址合不合法，
 * 兩邊才判得一樣。
 */
export const MCP_HTTP_URL_PATTERN = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/?#@\s]+(?:[/?#]\S*)?$/u;
