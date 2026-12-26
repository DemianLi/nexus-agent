/**
 * `failOnStartupError` 管的那個出口拋的錯：這一列的 server 起不來（連不上、逾時、憑證或沙箱包不起來、列不出工具）。
 * server 活著、工具或閘門註冊不上（撞名之類）不算，不包這一型。
 *
 * 宿主憑型別認它（[#4401](https://github.com/DemianLi/nexus-agent/issues/4401)）：出貨的 `mcp` 列因此掉了，那一列照算掉、講明原因，
 * 但對話照開——它的閘門規則只管自己那台的工具，server 起不來時那些工具本來就不在。別的錯不包這一型。
 *
 * @module
 */

/** 見檔頭。訊息照原樣，原錯放在 `cause`。 */
export class McpUnreachableError extends Error {
  /** @param cause - 原本要拋的錯。 */
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'McpUnreachableError';
  }
}
