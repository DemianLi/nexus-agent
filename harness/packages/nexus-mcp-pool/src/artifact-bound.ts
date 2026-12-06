/**
 * 工具結果的 `artifact` 進會話日誌之前先設上限。
 *
 * MCP 結果拆成給模型的 `content` 與不給模型的 `artifact`（`tool-call.ts` 的 `convertCallToolResult`）。
 * 實測（2026-10-10，經 `@langchain/mcp-adapters` 2.0.0，`convertCallToolResult` 與它同形）：內嵌資源要求 3072 KB 時，會話日誌的 `tool/result` 達 3,146,139 位元組；`structuredContent` 要求 1024 KB 時達 663,043 位元組。
 * 圖片不在 artifact 裡；**內嵌資源與 `structuredContent` 會整份進日誌**，`toLoggedMessage` 用 `toDict()` 把 `artifact` 一起帶進 `tool/result`。
 *
 * 上線的那一側不受影響：`thread-pump.ts` 送給瀏覽器的是抽好的結果文字，不是序列化的 ToolMessage，所以 artifact 到不了瀏覽器。受影響的是會話日誌（磁碟與記憶體裡的 `SessionLog`）、LangGraph state 與存檔點。
 *
 * ## 處理：單條 artifact 超過上限就換成占位
 *
 * 結構值不上線，上線的只有 render 文字與呈現用的 meta：**原始資料不進日誌**。
 * 小的 `mcp_content`（resource link）本來就遠低於上限，原樣保留。
 *
 * 規則只有一條：**單條序列化後超過 {@link ARTIFACT_ENTRY_MAX_BYTES} 位元組的 artifact，換成
 * `{ type: 'mcp_omitted', originalType, bytes, uri?, mimeType? }`**——留下原型別、原始大小與（有的話）URI 和 MIME，資料拿掉。
 * 占位的 `type` 不沿用原型別：`type: 'resource'` 說的是一份完整的內嵌資源（`resource.uri` 等），占位冒用它，讀日誌的一方
 * 會照完整資源解讀；換成自己的型別才分得出這是占位。
 * 以大小而不是型別判斷，因為我們沒辦法預先列舉 server 會塞什麼（`_meta` 也是 server 自訂的）；未超過的原樣保留。
 *
 * @module
 */

/** 單條 artifact 進日誌的位元組上限（序列化後）。小的 resource link、`_meta` 遠低於它；整份資源與結構值遠高於它。 */
export const ARTIFACT_ENTRY_MAX_BYTES = 8 * 1024;

/** 換成占位之後的樣子。 */
export interface OmittedArtifact {
  readonly type: 'mcp_omitted';
  /** 被拿掉的那一條原本的 `type`。 */
  readonly originalType: string;
  /** 原本序列化後的位元組數。 */
  readonly bytes: number;
  readonly uri?: string;
  readonly mimeType?: string;
}

/**
 * 把超過上限的 artifact 換成占位。
 *
 * @param artifacts - `convertCallToolResult` 回的 artifact 陣列。
 * @returns 有任何一條被換掉就回新陣列，沒有就回 `undefined`（照原樣）。
 */
export function boundArtifacts<T>(artifacts: readonly T[] | undefined): T[] | undefined {
  if (artifacts === undefined) return undefined;
  let changed = false;
  const bounded = artifacts.map((entry) => {
    const bytes = sizeOf(entry);
    if (bytes <= ARTIFACT_ENTRY_MAX_BYTES) return entry;
    changed = true;
    return omitted(entry, bytes) as T;
  });
  return changed ? bounded : undefined;
}

function sizeOf(entry: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(entry) ?? '');
  } catch {
    // 序列化不了的東西進不了日誌，也沒有意義留著。
    return Number.POSITIVE_INFINITY;
  }
}

function omitted(entry: unknown, bytes: number): OmittedArtifact {
  const record = isRecord(entry) ? entry : {};
  const { uri, mimeType } = locate(record);
  return {
    type: 'mcp_omitted',
    originalType: typeof record['type'] === 'string' ? record['type'] : 'unknown',
    bytes: Number.isFinite(bytes) ? bytes : -1,
    ...(uri !== undefined && { uri }),
    ...(mimeType !== undefined && { mimeType }),
  };
}

/**
 * 從 artifact 條目找出 URI 與 MIME。`convertCallToolResult` 產出兩種帶 URI 的形狀：
 * - `{ type: 'resource', resource: { uri, mimeType, … } }`（只放 artifact 的內嵌資源）；
 * - `{ type: 'mcp_content', data: { type: 'resource_link', uri, … } }`（`data` 是 MCP 原始區塊，連結的 URI 在頂層）。
 * 第三種 `{ type: 'mcp_content', data: { type: 'resource', resource: { uri, mimeType, … } } }`（URI 在 `data.resource` 底下）今天沒有生產者，是防禦。
 * 依序往下找第一個帶字串 `uri` 的物件。
 */
function locate(record: Record<string, unknown>): { uri?: string; mimeType?: string } {
  const data = isRecord(record['data']) ? record['data'] : undefined;
  const candidates = [record['resource'], data?.['resource'], data].filter(isRecord);
  const found = candidates.find((candidate) => typeof candidate['uri'] === 'string');
  if (found === undefined) return {};
  const mimeType = found['mimeType'];
  return {
    uri: found['uri'] as string,
    ...(typeof mimeType === 'string' && { mimeType }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
