# 把對話框放進自己的網頁

這一頁給把 `<nexus-chat>` 放進自己系統的前端工程師。屬性、事件和上限見[嵌入版對話框查閱表](../reference/embed-chat.md)。

「宿主頁」是放這個元素的網頁。元件用 Shadow DOM，它的樣式不會影響宿主頁，宿主頁的樣式也進不來。

## 放進網頁

1. 請主機管理者在宿主頁前面架反向代理，把 `/nexus/` 底下的請求去掉前綴後轉給 serve。範本見[放在反向代理後面](reverse-proxy.md)。宿主頁和 serve 要同源，元件才連得上。
2. 確認宿主頁自己的會話 cookie 有標 `HttpOnly`。serve 的頁面跟宿主頁同源，讀得到沒標的 cookie 和 `localStorage`。
3. 在網頁載入元件，放進有高度的容器。

   ```html
   <script type="module" src="/nexus/embed.js"></script>

   <div style="height: 600px">
     <nexus-chat theme="auto"></nexus-chat>
   </div>
   ```

   元素會填滿容器。容器沒有高度時，元素的高度是 0。建議至少寬 360、高 560。

4. 讓使用者登入。正式上線用換票登入，做法見[開通嵌入換票登入](embed-login.md)。開發時可以先開 `/nexus/`，用開發者管理員帳號登入，再回到宿主頁。一般使用者和買方管理員的帳號不能在元件裡開對話。
5. 打開網頁送一句話，看到回覆就完成了。

宿主頁上的任何腳本，都能用使用者的身分打 `/nexus/` 底下的 API。只載入信得過的腳本。

## 帶上畫面上選取的東西

1. 使用者選取東西時，設定 `context`。

   ```ts
   const chat = document.querySelector('nexus-chat');
   chat.context = { label: 'AHU-07' };
   ```

2. 取消選取時清掉。

   ```ts
   chat.context = null;
   ```

元件會把當下的值附在每一句話上，模型看到的是「畫面上目前選取 AHU-07」。問句自己指名別的東西時，模型照問句回答。

`label` 超過 200 字時，那一句話會送不出去，所以長度要自己控制。

## 讓模型操作網頁

宿主頁可以宣告自己的工具，例如把鏡頭轉到某台設備。

1. 在元素放進頁面之前，設好 `hostTools` 和監聽。

   ```ts
   const chat = document.createElement('nexus-chat');
   chat.hostTools = [
     {
       name: 'focus_device',
       description: '把鏡頭轉到指定的設備。',
       parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
     },
   ];
   chat.addEventListener('nexus-host-tool', (event) => {
     const { name, args, respond, fail } = event.detail;
     if (name !== 'focus_device') return;
     const found = scene.focus(args.id);
     if (found) respond({ focused: args.id });
     else fail(`找不到設備 ${args.id}`);
   });
   container.append(chat);
   ```

   元件一連上就會補發還沒交回的呼叫。那時還沒宣告的工具會直接失敗，還沒監聽的要等到期限才失敗。

2. 不能重做的動作，用 `event.detail.id` 記住做過了沒有，例如存在 `sessionStorage`。頁面在執行完、還沒交回時重新整理，同一次呼叫會再來一次，`id` 不變。
3. 每次呼叫預設都要使用者先核准。要免核准，請主機管理者把工具名加進 `host-tools` 那一列，再重啟 serve。

   ```yaml
   - id: host-tools
     config:
       approval:
         exempt: [focus_device]
   ```

   這一列整份取代，沒寫的欄位回到出廠值。之前改過 `timeoutMs` 的話要一起寫，不然會回到 30 秒。

中途改 `hostTools`，下一句話才生效。

## 避免打字觸發快捷鍵

使用者在對話框打字時，鍵盤事件會傳到宿主頁，但 `event.target` 是 `<nexus-chat>`，看不出正在打字。

1. 全域快捷鍵改用 `composedPath()[0]` 判斷。

   ```ts
   window.addEventListener('keydown', (event) => {
     const origin = event.composedPath()[0];
     const typing =
       origin instanceof HTMLElement &&
       (origin.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(origin.tagName));
     if (typing) return;
     // 宿主頁自己的快捷鍵
   });
   ```

2. 滾輪和拖曳掛在場景自己的元素上，例如 `<canvas>`，不要掛在 `window`。在對話框上捲動才不會縮放場景。

## 在 Vue 裡用

1. 告訴 Vue 的編譯器 `nexus-chat` 是自訂元素。

   Vite 的 `vite.config.ts`：

   ```ts
   import vue from '@vitejs/plugin-vue';
   import { defineConfig } from 'vite';

   export default defineConfig({
     plugins: [
       vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === 'nexus-chat' } } }),
     ],
   });
   ```

   Vue CLI 的 `vue.config.js`：

   ```js
   const { defineConfig } = require('@vue/cli-service');

   module.exports = defineConfig({
     chainWebpack: (config) => {
       config.module
         .rule('vue')
         .use('vue-loader')
         .tap((options) => ({
           ...options,
           compilerOptions: {
             ...options?.compilerOptions,
             isCustomElement: (tag) => tag === 'nexus-chat',
           },
         }));
     },
   });
   ```

   Vue CLI 要設給 `vue-loader`。`app.config.compilerOptions` 對 `.vue` 檔沒有作用。

2. `context` 和 `hostTools` 加 `.prop`，物件才會原樣交給元件。

   ```vue
   <nexus-chat
     :theme="theme"
     :context.prop="selected === null ? null : { label: selected }"
     :hostTools.prop="tools"
     @nexus-host-tool="onHostTool"
   />
   ```

3. 把 `/nexus/nexus-chat.d.ts` 存成檔放進專案，加進 `tsconfig` 的 `include`，就有型別。

## 沒有 serve 時先開發

模擬模式照你寫的劇本回話，不打任何網路請求。它只用來測宿主頁這一側的接線，測不出模型會不會在對的時機叫對的工具。

1. 在 `nexus-agent` 的原始碼目錄建置。

   ```bash
   pnpm --filter @nexus/web run build:mock
   ```

2. 把 `web/dist-mock/` 整個資料夾放到宿主頁的開發伺服器，`embed-mock.js` 和 `assets/` 要在同一層。
3. 把 `embed.js` 換成 `embed-mock.js`。
4. 寫劇本。`turns` 的第 n 項給第 n 句話用。

   ```ts
   globalThis.nexusChatMock = {
     turns: [
       [{ say: '先轉過去。' }, { tool: 'focus_device', args: { id: 'B-07' } }, { say: '好了。' }],
     ],
   };
   ```

   要看「上一次的結果不明」那張卡，放一步 `{ unknownOutcome }`，內容是中斷酬載的 `question`、`current`、`items`。答了才接下一步：

   ```ts
   globalThis.nexusChatMock = {
     turns: [
       [
         {
           unknownOutcome: {
             question: 'q-1',
             current: { log: 'root', seq: 9, callId: 'c-9', tool: 'send_mail', arguments: '{}' },
             items: [
               { log: 'root', seq: 4, callId: 'c-4', tool: 'send_mail', arguments: '{}', time: 0 },
             ],
           },
         },
       ],
     ],
   };
   ```

   要照每一句話決定時，改用 `reply`：

   ```ts
   globalThis.nexusChatMock = {
     reply: ({ text, context, hostTools }) => [{ say: `收到：${text}` }],
   };
   ```

5. 送一句話，確認核准卡、`nexus-host-tool` 事件和工具卡上的結果都對。

`embed-mock.js` 只給本機開發，serve 不供應它。

## 開發時接上另一台主機的 serve

在自己的電腦開前端的開發伺服器，接到同一個區網裡另一台主機上的 serve。下面假設 serve 跑在 Docker、只聽容器裡的 `127.0.0.1:8787`，啟動時沒有加 `--trusted-host`。

這個做法只限開發。轉送代理開著的時候，同網段的任何人都連得到這台 serve，擋人的只剩登入。走 HTTP 時，密碼和 cookie 在區網上都是明文。

### 在 serve 那台主機

1. 存一份 `dev-proxy.mjs`。它把區網進來的請求原樣轉給 serve，包含 WebSocket。

   ```js
   import { createServer, request } from 'node:http';
   import { connect } from 'node:net';

   const SERVE_PORT = Number(process.env.SERVE_PORT ?? 8787);
   const PORT = Number(process.env.PORT ?? 8080);

   const server = createServer((req, res) => {
     const upstream = request(
       {
         host: '127.0.0.1',
         port: SERVE_PORT,
         method: req.method,
         path: req.url,
         headers: req.headers,
       },
       (up) => {
         res.writeHead(up.statusCode ?? 502, up.headers);
         up.pipe(res);
       },
     );
     upstream.on('error', () => {
       if (!res.headersSent) res.writeHead(502);
       res.end();
     });
     req.pipe(upstream);
   });

   server.on('upgrade', (req, socket, head) => {
     const upstream = connect(SERVE_PORT, '127.0.0.1', () => {
       const lines = [`${req.method} ${req.url} HTTP/1.1`];
       for (let i = 0; i < req.rawHeaders.length; i += 2)
         lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
       upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
       upstream.write(head);
       upstream.pipe(socket);
       socket.pipe(upstream);
     });
     upstream.on('error', () => socket.destroy());
     socket.on('error', () => upstream.destroy());
   });

   server.listen(PORT, '0.0.0.0', () => console.log(`dev-proxy :${PORT} → 127.0.0.1:${SERVE_PORT}`));
   ```

   不要改寫 `Host` 和 `Origin`，改了哪一個，API 和 WebSocket 都會回 `403`。

2. 起 serve 的 `docker run` 加上 `-p <主機的區網 IP>:18080:8080`。轉送代理跟 serve 共用網路，所以 port 要開在 serve 的容器上。

   容器已經在跑時，`docker restart` 不會加上 port。要移除容器，帶著原本的參數和掛載重新 `docker run`。移除之前，先照[第一次加覆寫檔](accounts.md#第一次加覆寫檔)第 3 步的 Docker 部分核對掛載、存下設定、停掉並移除容器。重新 `docker run` 時，那一步要加的覆寫檔 `-v` 和 `--patch` 不用加。沒有掛 volume 就移除，帳號和對話會不見。serve 起來之後，照那一節第 4 步刪掉存的檔。檔案裡可能有金鑰，而且沒刪的話，下次存設定會失敗。以後每次重建 serve 的容器，也要移除轉送代理的容器，再做一次下面的第 3 步。
3. 起轉送代理。serve 的 port 不是 8787 時，加 `-e SERVE_PORT=<port>`。

   ```bash
   docker run -d --name nexus-dev-proxy --network container:<serve 容器> \
     -v <dev-proxy.mjs 所在目錄>:/proxy:ro node:22-bookworm-slim node /proxy/dev-proxy.mjs
   ```

4. 防火牆放行 18080。
5. 建一個[開發者管理員帳號](accounts.md#建其他人的帳號)交給工程師。

### 在自己的電腦

1. 開發伺服器把 `/nexus/` 去掉前綴轉給 serve，包含 WebSocket。

   Vite 的 `vite.config.ts`：

   ```ts
   server: {
     proxy: {
       '^/nexus/': {
         target: 'http://<serve 主機的區網 IP>:18080',
         changeOrigin: false,
         ws: true,
         rewrite: (path) => path.replace(/^\/nexus/, ''),
       },
     },
   },
   ```

   Vue CLI 的 `vue.config.js`：

   ```js
   devServer: {
     proxy: {
       '^/nexus/': {
         target: 'http://<serve 主機的區網 IP>:18080',
         changeOrigin: false,
         ws: true,
         pathRewrite: { '^/nexus': '' },
       },
     },
   },
   ```

   `changeOrigin` 要是 `false`，也不要用只寫網址的簡寫。`Host` 被改掉時，API 和 WebSocket 都會回 `403`。

   Vite 只驗過開發伺服器，沒驗過 `vite preview`。

   key 要用 `^` 開頭，照正規表示式比。沒有 `^` 時，Vite 只比路徑的開頭，Vue CLI 連路徑中間有這幾個字也會轉走。

2. 網頁載入 `/nexus/embed.js`。不要改掛在 `/embed.js`，元件的字型會跟宿主頁自己的 `/assets` 撞路徑。
3. 開 `http://localhost:<port>/nexus/`，用拿到的帳號登入，看到 serve 的對話頁。
4. 開 `http://localhost:<port>/` 底下自己的頁面，元件就能用了。

一定要用 `localhost`。用開發伺服器印的區網網址開，API 和 WebSocket 全部回 `403`。

登入的 cookie 會送到 `localhost` 上所有 port 的伺服器，因為 cookie 不分 port。
