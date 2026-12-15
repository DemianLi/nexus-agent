import base from '../eslint.config.js';

export default [
  ...base,
  {
    rules: {
      // 照 dsh `.oxlintrc.json` 的同一條。範圍只到會跑在瀏覽器裡的程式碼（這裡與 `@nexus/wire`），不照 dsh 放全 repo：
      // harness 跑在 Node 上，`crypto.randomUUID` 一定有。測試不排除：模擬非安全環境的測試也該走同一支。
      'no-restricted-properties': [
        'error',
        {
          object: 'crypto',
          property: 'randomUUID',
          message:
            '瀏覽器在非安全環境（內網用 IP 開的 http:// 頁面）不給 crypto.randomUUID；改用 @/shared/lib/uuid 的 randomUuid()。',
        },
      ],
    },
  },
  {
    // zod 不進瀏覽器的包（#3336）：下行框的宣告 `@nexus/wire` 的 `channel-schema.ts` 是 zod 寫的，瀏覽器只拿它的型別。
    // 以值 import 它或 zod 就把整包 zod 打進來；`import type` 編譯完就消失，照放。測試不進包，不擋。
    files: ['**/*.ts', '**/*.tsx'],
    ignores: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'zod',
              allowTypeImports: true,
              message: 'zod 不進瀏覽器的包；只要型別就用 import type。',
            },
          ],
          patterns: [
            {
              group: ['zod/*', '**/channel-schema', '**/channel-schema.js', '**/channel-schema.ts'],
              allowTypeImports: true,
              message:
                '下行框的宣告是 zod 寫的，以值 import 會把 zod 打進瀏覽器的包；型別從 @nexus/wire 拿（import type）。',
            },
          ],
        },
      ],
    },
  },
];
