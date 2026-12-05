/**
 * 每個套件的 vitest setup：測試行程不送 LangSmith trace（[#3630](https://github.com/DemianLi/nexus-agent/issues/3630)）。
 *
 * LangChain 只要在環境變數讀到 tracing 設定，就自己建 tracer 把每次 agent run 送出去，開發機為了別的工作設了它們，
 * 跑一次測試就把測試資料送到外部，而且沒有紅燈。所以照前綴刪、不列清單：langsmith 讀的變數超過二十個，升版還會再加。
 * 要在測試裡驗 tracing 的檔自己在檔內設變數、端點釘在 loopback（`tracing.test.ts`）。
 */
const TRACING_ENV_NAME = /^(LANGSMITH|LANGCHAIN)_/;

export const stripTracingEnv = (env: Record<string, string | undefined>): void => {
  for (const name of Object.keys(env)) {
    if (TRACING_ENV_NAME.test(name)) delete env[name];
  }
};

stripTracingEnv(process.env);
