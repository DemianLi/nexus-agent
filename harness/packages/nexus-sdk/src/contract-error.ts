/** 跟 {@link import('./contract.js').ContractService} 分檔：只認錯誤型別的呼叫端不必載到 Cordis。 */

/** 契約不相容：指名消費者與提供者那兩列、服務、兩邊的版本與範圍。 */
export class ContractError extends Error {
  constructor(
    /** 消費者那一列的 id。 */
    readonly consumer: string,
    /** 提供者那一列的 id。 */
    readonly provider: string,
    /** 服務名（token 名）。 */
    readonly service: string,
    /** 提供者的契約版本。 */
    readonly provided: string,
    /** 消費者要的範圍。 */
    readonly range: string,
  ) {
    super(`插件 ${consumer} 要的服務 ${service} 是 ${range}，${provider} 提供的是 ${provided}`);
    this.name = 'ContractError';
  }
}
