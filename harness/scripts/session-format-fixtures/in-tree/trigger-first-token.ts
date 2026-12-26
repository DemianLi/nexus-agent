/**
 * 格式 57 的夾具觸發（[#4526](https://github.com/DemianLi/nexus-agent/issues/4526)）：用**那一版自己的** `createNexusAgent` 與
 * `ThreadPump` 跑一輪，寫一條帶 `model/first-token` 的會話 `first-token`。首字事件只有串流呼叫寫得出來，而 CLI 一輪是非串流的
 * 呼叫，碰不到；事件本身由那一版的寫入點寫，這支不手動 `append`。模型是那一版的假模型，不打任何端點。
 *
 * 由 `harness/scripts/session-format-fixtures/generate.ts` 複製進那一版的 `harness/apps/harness/src/` 再跑，**不在今天的樹裡編**。
 * 用法：tsx __session-format-trigger-first-token.ts <run 目錄>
 */

import { MemorySaver } from '@langchain/langgraph';
import { attachSessionPersistence } from '@nexus/core';
import { createNexusAgent } from './agent-factory.js';
import { openJsonlSessionStore } from './jsonl-session-store.js';
import { ScriptedChatModel } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';

const directory = process.argv[2];
if (directory === undefined) throw new Error('要給 run 目錄。');

const built = await createNexusAgent({
  model: new ScriptedChatModel({ turns: [{ content: '首字到了。' }] }),
  checkpointer: new MemorySaver(),
  plugins: [],
});
const pump = new ThreadPump(built.agent, 'first-token');
const persistence = attachSessionPersistence(pump.sessions, openJsonlSessionStore({ directory }), {
  cwd: process.cwd(),
});
const detach = built.attachSession(pump.sessions);
await pump.submit({ kind: 'message', text: '你好' });
if (!pump.sessions.root.events.some((event) => event.type === 'model/first-token')) {
  throw new Error('這一版這一輪沒寫出 model/first-token。');
}
detach();
await built.dispose();
await persistence.dispose();
console.log('寫了 first-token。');
