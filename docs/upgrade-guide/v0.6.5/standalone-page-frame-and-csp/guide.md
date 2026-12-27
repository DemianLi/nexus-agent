---
kind: upgrade-guide
description: serve 的獨立頁與登入頁不能再放進 iframe；代理插進 HTML 的內嵌或外站腳本會被 CSP 擋下。
---

# 獨立頁拒絕被 iframe 框住，代理插的腳本被擋

## 變更

- **舊行為：** 任何網站都能用 iframe 嵌入獨立頁與登入頁；反向代理往 HTML 插的內嵌或外站腳本（例如監控片段）照樣執行。
- **新行為**（[#3937](https://github.com/DemianLi/nexus-agent/issues/3937)）：serve 在 HTML 回應（含登入頁）上帶安全標頭。
  - 放進 iframe（同源的也一樣），瀏覽器不顯示。
  - 代理插的內嵌腳本或外站腳本不執行，console 有 CSP violation。
  - 代理改寫了頁內腳本（例如 minify、`sub_filter`），那段腳本也被擋下，開頁時會先閃一下預設主題。

受影響的：把獨立頁放進 iframe 的部署（例如嵌在入口網站裡），以及代理會插腳本或改寫 HTML 的部署。嵌入版 `<nexus-chat>`（不走 iframe）、直接開獨立頁、從入口網站放連結開新分頁都不受影響。

## 遷移

1. 用 iframe 嵌獨立頁的，改用嵌入版 `<nexus-chat>`，或改成連結、開新分頁。嵌入版要宿主頁經反向代理跟 serve 同源，功能與登入方式也跟獨立頁不同，先看 [把對話框放進自己的網頁](../../../operations/embed-chat.md)。
2. 代理有插腳本或改寫 HTML 的，以及用 `proxy_hide_header`、`add_header` 動安全標頭的，拿掉這些設定。監控片段改放在宿主頁，用 `<nexus-chat>` 時由宿主頁載入。宿主頁上的腳本能以使用者的身分打 serve 的 API，只放信得過的。
3. 確認：
   - `curl -sI https://<對外網域>/<掛載路徑>/login`，回應有 `x-frame-options: DENY` 與 `content-security-policy`。沒登入時首頁只回 303，不帶這兩個標頭，所以查登入頁。
   - 登入後開獨立頁，瀏覽器 console 沒有 CSP violation。
   - 各標頭的內容見 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈放在反向代理後面〉的「安全標頭」一條。
