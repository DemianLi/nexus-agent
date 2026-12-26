import type { WireClient } from '@nexus/wire';

/**
 * 假 client 給的那幾支：名字、參數與回傳型別都照 `WireClient`，每一支都選填。
 *
 * 寫成函式型別而不是 `Partial<WireClient>`：`WireClient` 用方法寫法宣告，TypeScript 對方法的參數是雙向比對，
 * 收得比正式窄的參數不會紅；函式型別照 `strictFunctionTypes` 比。
 */
export type StubMethods = {
  readonly [K in keyof WireClient]?: (
    ...args: Parameters<WireClient[K]>
  ) => ReturnType<WireClient[K]>;
};

/**
 * 測試用的假 client：只給這個測試要用到的方法，沒給的方法一呼叫就拋錯，訊息指名是哪一支。
 *
 * `then` 與 symbol 鍵讀起來是 `undefined`，所以它被 `await`、被 vitest 印出來時不會誤當成呼叫了沒給的方法。
 */
export function stubClient(methods: StubMethods): WireClient {
  return new Proxy(methods as WireClient, {
    get(target, key, receiver) {
      if (typeof key === 'symbol' || key === 'then' || key in target)
        return Reflect.get(target, key, receiver);
      return () => {
        throw new Error(`假 client 沒給 ${key}：這個測試用到它，就把它傳進 stubClient`);
      };
    },
  });
}
