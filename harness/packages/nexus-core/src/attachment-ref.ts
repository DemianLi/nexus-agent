/**
 * 附件的參照與它們在訊息裡的樣子（[#732](https://github.com/DemianLi/nexus-agent/issues/732)）。
 *
 * 位元組存在會話日誌與存檔點之外（`harness/apps/harness` 的 `attachment-store.ts`，內容定址），訊息與日誌**只留參照**。這一支只放
 * 「參照長什麼樣、訊息裡的區塊長什麼樣、檔案給模型的那一行字」：不碰檔案系統，所以 token 估算與日誌折疊都能用。
 *
 * ## 照 dsh 的部分（`packages/attachment/attachment/src/types.ts`、`packages/llm/llm/src/content.ts`，`5badb150`）
 *
 * - 參照：`{ attachmentId, name, bytes }`（檔案）、`{ attachmentId, mediaType, bytes, width, height, name?, originalDimensions? }`（圖；
 *   圖的欄位描述的是落盤那一份規範化過的圖，`originalDimensions` 只在規範化縮過時才有）。
 * - 訊息裡的區塊：`{ type: 'file', attachment }`、`{ type: 'image', attachment }`。
 * - **檔案從不以位元組到達任何供應商**：組請求時每個檔案區塊換成確定性的一行（{@link fileHandleText}），模型要讀就用檔案工具
 *   讀存下來的唯讀副本。
 *
 * ## 偏離（依 docs/plugin-contract.md〈偏離〉 登記）
 *
 * 1. **區塊型別叫 `nexus-file`／`nexus-image`，不叫 `file`／`image`。** LangChain 的訊息塊自己有標準的 `file`／`image`（欄位不同），
 *    我們的區塊裝不進去，也不能讓基座或 `@langchain/openai` 把它當成它認得的那一種。形狀照 dsh（`{ type, attachment }`），
 *    只有型別名不同。基座表達不出 dsh 的 `ImageBlock`／`FileBlock`，所以退到自己的區塊型別。
 *
 * @module
 */

/** 模型讀附件的虛擬前綴（沒有結尾斜線）。路由由組裝點掛上，見 `harness/apps/harness/src/agent-factory.ts`。 */
export const ATTACHMENTS_MODEL_PREFIX = '/attachments';

/**
 * 一張圖估多少 token。**量到的**：`meta/llama-3.2-11b-vision-instruct` 上，帶圖那一格的 `prompt_tokens` 減去無圖對照組 =
 * 3225 − 59 = 3166（工具結果後接圖的形狀是 3433 − 264 = 3169，兩個形狀差 0.1%）。見 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/model-inventory.md「收圖實測」。
 *
 * 這是**那顆模型**的數字，不是每顆視覺模型的：圖的 token 數由端點怎麼切塊決定，跟位元組數與像素數都不成比例。型錄之後
 * 若出現別的看圖模型，要各自量，這個值只在沒有更好的資料時用。
 */
export const IMAGE_TOKENS = 3166;

/** 一份存好的檔案的參照；日誌與訊息只留這個。 */
export interface FileAttachmentRef {
  /** `sha256:<64 位十六進位>`，內容定址。 */
  readonly attachmentId: string;
  /** 清過的葉名，也是存放路徑的最後一段。 */
  readonly name: string;
  /** 確切位元組數。 */
  readonly bytes: number;
}

/** 內嵌圖片允許的媒體類型，同 dsh 的 `ImageMediaType`。 */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/** 一張存好的圖的參照；日誌與訊息只留這個。 */
export interface ImageAttachmentRef {
  /** `sha256:<64 位十六進位>`，內容定址。 */
  readonly attachmentId: string;
  /** 從存下來的位元組驗出來的媒體類型。 */
  readonly mediaType: ImageMediaType;
  /** 編碼後的確切位元組數。 */
  readonly bytes: number;
  /** 圖的寬（像素）。 */
  readonly width: number;
  /** 圖的高（像素）。 */
  readonly height: number;
  /** 顯示名，不含本機路徑；不當路徑解讀。 */
  readonly name?: string;
  /** 規範化縮過時，收下的原圖套過 EXIF 轉向之後的寬高；沒縮就沒有這一格。 */
  readonly originalDimensions?: { readonly width: number; readonly height: number };
}

/**
 * 日誌與送出佇列裡一件附件的樣子：`type` 判別。順序是使用者選的順序。
 *
 * 跟訊息區塊（{@link FileBlock}／{@link ImageBlock}）是同一份資料換個包法：佇列與 `turn/start` 存這個，組成 `HumanMessage` 時
 * 才變成區塊。
 */
export type AttachmentRef =
  | ({ readonly type: 'file' } & FileAttachmentRef)
  | ({ readonly type: 'image' } & ImageAttachmentRef);

/** 訊息內容裡的檔案區塊。 */
export interface FileBlock {
  readonly type: 'nexus-file';
  readonly attachment: FileAttachmentRef;
}

/** 訊息內容裡的圖片區塊。 */
export interface ImageBlock {
  readonly type: 'nexus-image';
  readonly attachment: ImageAttachmentRef;
  /**
   * 這個出現被省略了（[#1270](https://github.com/DemianLi/nexus-agent/issues/1270)，`image/offload`）：組請求時換成佔位字
   * （{@link offloadedImageText}），不讀位元組、不算 token。**只存在於每次叫模型前現算出來的請求副本上**，日誌與存檔點裡的區塊沒有這一格。
   */
  readonly offloaded?: true;
}

/**
 * 一個參照放進訊息內容時的區塊。**只挑型別裡的欄位**（[#2323](https://github.com/DemianLi/nexus-agent/issues/2323)）：
 * 參照帶了型別以外的鍵也不進訊息（`isAttachmentRef` 不擋多出來的鍵，例如命令 handler 經 `steer` 傳進來的），
 * 所以訊息的層數不隨參照多帶的鍵變深（`harness/apps/harness/src/checkpoint-serde.ts` 靠這一點）。選填欄位沒有就不出現；
 * 鍵的順序同附件儲存建參照的順序。
 */
export function attachmentBlock(ref: AttachmentRef): FileBlock | ImageBlock {
  return ref.type === 'file'
    ? { type: 'nexus-file', attachment: fileRefFields(ref) }
    : { type: 'nexus-image', attachment: imageRefFields(ref) };
}

/**
 * 每一格都要列，沒有的填 `undefined`：參照的型別多一格、這裡沒挑，就編不過。
 */
type AllFields<T> = { readonly [K in keyof Required<T>]: T[K] | undefined };

/** 拿掉值是 `undefined` 的格，其餘照列的順序。 */
function definedFields<T>(fields: AllFields<T>): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

/** 檔案參照只留型別裡的欄位，順序同附件儲存建參照的順序（`harness/apps/harness/src/attachment-store.ts`）。 */
function fileRefFields(ref: FileAttachmentRef): FileAttachmentRef {
  return definedFields<FileAttachmentRef>({
    attachmentId: ref.attachmentId,
    name: ref.name,
    bytes: ref.bytes,
  });
}

/** 圖片參照只留型別裡的欄位（`originalDimensions` 底下也是），順序同附件儲存建圖片參照的順序（`harness/apps/harness/src/attachment-store.ts`）。 */
function imageRefFields(ref: ImageAttachmentRef): ImageAttachmentRef {
  const original = ref.originalDimensions;
  return definedFields<ImageAttachmentRef>({
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    name: ref.name,
    originalDimensions:
      original === undefined
        ? undefined
        : definedFields<NonNullable<ImageAttachmentRef['originalDimensions']>>({
            width: original.width,
            height: original.height,
          }),
  });
}

/** 區塊還原成參照（{@link attachmentBlock} 的反向）；不是附件區塊回 `undefined`。 */
export function attachmentRefOfBlock(block: unknown): AttachmentRef | undefined {
  if (isFileBlock(block)) return { type: 'file', ...block.attachment };
  if (isImageBlock(block)) return { type: 'image', ...block.attachment };
  return undefined;
}

/** 這個內容區塊是不是檔案區塊。 */
export function isFileBlock(block: unknown): block is FileBlock {
  return (
    block !== null &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'nexus-file' &&
    isFileRef((block as { attachment?: unknown }).attachment)
  );
}

/** 這個內容區塊是不是圖片區塊。 */
export function isImageBlock(block: unknown): block is ImageBlock {
  return (
    block !== null &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'nexus-image' &&
    isImageRef((block as { attachment?: unknown }).attachment)
  );
}

const ATTACHMENT_ID = /^sha256:[a-f0-9]{64}$/;
const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** 這個值是不是物件形狀的紀錄：非 `null`、非陣列的物件。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 一個數字算不算數。照 dsh `turn-usage.ts` 的 `isCount`：安全整數且非負。
 *
 * `Number.isSafeInteger` 順手把 `NaN`、`Infinity`、小數與超出安全範圍的整數一起擋掉
 * ——那四種進了 {@link ./session-log.ts | SessionLog.append} 不是拋就是記下一個
 * 沒有意義的數字。
 *
 * @param value - 要檢查的東西。
 * @returns 是不是一個算得上數量的值。
 */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 這個值是不是形狀合格的檔案參照。 */
export function isFileRef(value: unknown): value is FileAttachmentRef {
  if (value === null || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref['attachmentId'] === 'string' &&
    ATTACHMENT_ID.test(ref['attachmentId']) &&
    typeof ref['name'] === 'string' &&
    ref['name'] !== '' &&
    isCount(ref['bytes'])
  );
}

/** 這個值是不是形狀合格的圖片參照。 */
export function isImageRef(value: unknown): value is ImageAttachmentRef {
  if (value === null || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref['attachmentId'] === 'string' &&
    ATTACHMENT_ID.test(ref['attachmentId']) &&
    typeof ref['mediaType'] === 'string' &&
    IMAGE_MEDIA_TYPES.has(ref['mediaType']) &&
    isCount(ref['bytes']) &&
    isCount(ref['width']) &&
    isCount(ref['height']) &&
    (ref['name'] === undefined || typeof ref['name'] === 'string') &&
    (ref['originalDimensions'] === undefined || isDimensions(ref['originalDimensions']))
  );
}

function isDimensions(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const dimensions = value as Record<string, unknown>;
  return isCount(dimensions['width']) && isCount(dimensions['height']);
}

/** 這個值是不是形狀合格的附件參照（含 `type`）。 */
export function isAttachmentRef(value: unknown): value is AttachmentRef {
  if (value === null || typeof value !== 'object') return false;
  const kind = (value as { type?: unknown }).type;
  return kind === 'file' ? isFileRef(value) : kind === 'image' ? isImageRef(value) : false;
}

/** 模型讀一份檔案參照的虛擬路徑：`/attachments/<雜湊前兩碼>/<雜湊>/<檔名>`。參照不合格式回 `undefined`。 */
export function fileModelPath(ref: FileAttachmentRef): string | undefined {
  if (!isFileRef(ref)) return undefined;
  const sha256 = ref.attachmentId.slice('sha256:'.length);
  return `${ATTACHMENTS_MODEL_PREFIX}/${sha256.slice(0, 2)}/${sha256}/${ref.name}`;
}

/**
 * 一個檔案給模型的那一行。**逐字照 dsh `fileHandleText`**（`packages/llm/llm/src/content.ts`，`5badb150`）：檔名、位元組數、
 * 雜湊前八碼、存放路徑；路徑讀不到時改說「無法存取，不要聲稱讀過」。
 *
 * 路徑是**每次組請求時**才決定的（儲存裡還在不在、這個執行環境讀不讀得到），所以日誌與存檔點存的是參照、不是這一行。
 *
 * @param ref - 檔案參照。
 * @param readablePath - 這個執行環境讀得到的路徑；讀不到是 `undefined`。
 */
export function fileHandleText(ref: FileAttachmentRef, readablePath: string | undefined): string {
  const digest = ref.attachmentId.slice('sha256:'.length, 'sha256:'.length + 8);
  const identity = `File ${JSON.stringify(ref.name)} (${String(ref.bytes)} bytes, sha256:${digest})`;
  if (readablePath === undefined) {
    return `[${identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`;
  }
  return `[${identity}: verbatim read-only copy saved at ${JSON.stringify(readablePath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`;
}
