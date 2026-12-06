---
kind: upgrade-guide
description: 瀏覽器不再用 serve 啟動時印的帶 token 網址登入，沒登入的網頁一律轉到登入頁，要先用命令列建帳號。
---

# 網頁只能用帳號密碼登入，啟動 token 網址沒有了

## 變更

- **舊行為：** `serve` 啟動時印一條帶 `?token=…` 的網址，瀏覽器開它就換到擁有者身分的 cookie；整合測試、量具與驗證腳本也靠這條網址登入。
- **新行為**（[#3753](https://github.com/DemianLi/nexus-agent/issues/3753)）：`serve` 的輸出不印任何憑證，`GET /?token=…` 沒有作用，舊版簽的 token cookie 不再被認。沒登入打 `/` 或 `/index.html` 回 `303`，轉到相對的 `./login`；登入頁用帳號密碼登入，登入的狀態住在 serve 的記憶體（重啟要重登）。
- 帳號簿是空的時候沒有人登得進去，serve 啟動時會多印一行提醒。

**受影響的是：** 開啟啟動網址上網頁的人、解析 `serve` 啟動輸出裡 `?token=` 的腳本與量具、靠這條網址登入的自動化測試。

## 遷移

1. 先建帳號：`account add --id <帳號> --role <角色>`（密碼從終端提示輸入；非終端時整個標準輸入就是密碼），見 [`operations.md`](../../../operations.md)〈帳號密碼登入〉。
2. 瀏覽器開 `serve` 印出的網址，會轉到登入頁，用上一步的帳號密碼登入。
3. 腳本與測試改成：`POST <網址>/auth/login`（JSON `{ "id": …, "password": … }`、帶 `Origin` 與 `Host` 同源），之後帶回傳的 `set-cookie`；不要再解析啟動輸出裡的 `?token=`。
4. 確認：沒帶 cookie 打 `/` 回 `303` 且 `location: ./login`，也沒有 `set-cookie`；登入之後打 `/` 回 `200`。
