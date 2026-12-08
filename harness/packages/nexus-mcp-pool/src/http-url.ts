/**
 * MCP server 的 HTTP 網址：`http(s)://` 加不含 `@` 的 host（帶帳密的拒收），之後是路徑、query、fragment 或結尾。
 */
export const MCP_HTTP_URL_PATTERN = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/?#@\s]+(?:[/?#]\S*)?$/u;
