import type { WireClient } from '@nexus/wire';

/** 假 client 給的那幾支：名字要是 `WireClient` 上有的，值不檢查（測試的假回應常只帶它用到的那幾欄）。 */
export type StubMethods = { readonly [K in keyof WireClient]?: unknown };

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
