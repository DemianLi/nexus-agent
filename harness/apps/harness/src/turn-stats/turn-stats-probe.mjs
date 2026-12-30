/* global Buffer, URL, process */
/**
 * 測試與量測專用：統計表還沒有對外路由，要從外面查一台真的 serve（出貨版、含 per-thread 的前台）手上的那一份，用
 * `node --import <這個檔>?socket=<路徑> lib/serve.js …` 起它。
 *
 * 載入 `lib/serve-run-*.js` 時，在建 `TurnStatsService` 那一處多接一份出來，其餘照原樣跑；接到的行程（`single` 的 serve 或前台）在
 * `socket` 上開一個 HTTP：本文是查詢就回查詢結果，`{"hammer":true}` 開始、`{"hammer":false}` 停止連續查詢。
 */

import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { isMainThread } from 'node:worker_threads';

const CONSTRUCTION = 'new TurnStatsService(';
const HOOK = '__nexusTurnStatsProbe';

if (isMainThread) {
  const socket = new URL(import.meta.url).searchParams.get('socket');
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!/\/lib\/serve-run-[^/]*\.js$/u.test(url)) return loaded;
      const source = String(loaded.source);
      if (source.split(CONSTRUCTION).length !== 2) {
        throw new Error(`探針接不上：${url} 裡建統計表的地方不是剛好一處`);
      }
      return {
        ...loaded,
        source: source.replace(CONSTRUCTION, `globalThis.${HOOK} = ${CONSTRUCTION}`),
      };
    },
  });
  Object.defineProperty(globalThis, HOOK, {
    set(stats) {
      serve(stats, socket);
    },
  });
}

function serve(stats, socket) {
  let hammering = false;
  let hammered = Promise.resolve();
  const hammer = async (query) => {
    while (hammering) await stats.query(query);
  };
  // 上一台被 SIGKILL 時留下的。
  rmSync(socket, { force: true });
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { hammer: on, query } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (on === undefined) {
      response.end(JSON.stringify(await stats.query(query)));
      return;
    }
    hammering = on;
    if (on) hammered = hammer(query);
    else await hammered;
    response.end('{}');
  });
  server.listen(socket);
  server.unref();
  process.once('exit', () => rmSync(socket, { force: true }));
}
