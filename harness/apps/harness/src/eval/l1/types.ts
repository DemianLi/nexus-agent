export type ArgMatcher =
  | string
  | number
  | boolean
  | null
  | readonly unknown[]
  | { readonly contains: string }
  | { readonly oneOf: readonly unknown[] }
  | { readonly satisfies: (value: unknown) => boolean; readonly describe: string };

/** 期望的一次呼叫：工具名，加上**只比列出來的鍵**的參數。 */
export interface ExpectedCall {
  readonly name: string;
  readonly args?: Readonly<Record<string, ArgMatcher>>;
}

export interface FileExpectation {
  /** 內容等於（兩邊都去掉結尾空白再比）。 */
  readonly equals?: string;
  readonly includes?: readonly string[];
  readonly excludes?: readonly string[];
  readonly absent?: true;
}

export type L1Kind = 'capability' | 'regression' | 'language';

export interface L1Case {
  readonly id: string;
  readonly kind: L1Kind;
  /** 這題取自哪個真實失敗或規格（issue 號或一句話）。 */
  readonly source: string;
  readonly prompt: string;
  /** 開跑前放進虛擬檔案系統的檔案（絕對路徑 → 文字）。 */
  readonly seedFiles?: Readonly<Record<string, string>>;
  readonly expect: {
    /** 該發生的呼叫，**順序有意義**（子序列比對，中間多叫不算順序錯）。 */
    readonly calls?: readonly ExpectedCall[];
    readonly forbidden?: readonly string[];
    /** 比期望序列多叫幾次仍算過；省略即 1。 */
    readonly maxExtraCalls?: number;
    /** 終態（τ-bench 式）：鍵是絕對路徑。 */
    readonly files?: Readonly<Record<string, FileExpectation>>;
    /** 唯讀題：所有起始檔案跑完必須原封不動，也不得多出新檔。 */
    readonly readOnly?: true;
    readonly reply?: {
      readonly includes?: readonly string[];
      readonly excludes?: readonly string[];
      /** 回覆要以中文為主：漢字占（漢字＋拉丁字母）的比例至少這麼多。 */
      readonly minHanRatio?: number;
      /** 算漢字比例前先從回覆拿掉的字串（回覆照實寫出的英文檔名）。 */
      readonly ratioIgnores?: readonly string[];
    };
  };
}

export interface L1Observation {
  readonly toolCalls: readonly {
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }[];
  readonly finalText: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface L1Check {
  readonly kind: 'calls' | 'args' | 'forbidden' | 'budget' | 'state' | 'reply';
  readonly pass: boolean;
  readonly detail: string;
}

export interface L1Verdict {
  readonly caseId: string;
  readonly pass: boolean;
  readonly checks: readonly L1Check[];
}
