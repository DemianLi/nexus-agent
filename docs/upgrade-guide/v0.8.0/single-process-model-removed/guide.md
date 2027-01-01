---
kind: upgrade-guide
description: "serve 拿掉 single 行程模型：旗標或設定列寫著它、或停用 process-model 那一列，serve 不啟動。"
---

# 拿掉 single 行程模型

## 變更

- **不能再選 `single`**：舊版用 `--process-model single`、`process-model` 那一列的 `mode: single`，或停用那一列，就是所有對話共用一個行程。新版這三種都不啟動，訊息寫出是哪裡寫的。
- **不退回**：舊版在疊層或那一列寫壞時改跑 `single`。新版停下。
- **沒寫 `mode`**：整列覆寫而沒寫 `mode` 時，舊版是 `single`，新版是 `per-thread`。
- **出問題時**：`per-thread` 起不來時不能切到 `single` 應急，只能修好或退回舊版。
- **原始碼目錄**：`pnpm --filter @nexus/harness run serve` 會先編原生執行檔，要先裝 Rust 和一個 C 編譯器。

受影響的是用過上面任一種寫法的部署。

## 遷移

1. 啟動指令有 `--process-model single` 的，拿掉：systemd 看 `ExecStart`，Docker 看 `docker run` 的參數。
2. `--patch` 檔裡的 `process-model` 那一列寫著 `mode: single` 或 `disabled: true` 的，整列刪掉。檔案只剩這一列時，內容寫 `[]`。
3. 用 `nexus-plugin` 改過這一列的：停用過的跑 `nexus-plugin enable process-model`，改過設定的跑 `nexus-plugin config reset process-model`。兩種都改過的兩個都跑。容器起不來時怎麼跑 `nexus-plugin`，見[管理插件](../../../operations/plugins.md)。
4. 確認主機是 Linux，原生執行檔在安裝樹的 `native/`（tar.gz 與 Docker 映像自帶）。
5. 重啟 `serve`。看到啟動網址，沒有「已經沒有 single 行程模型」或「serve 起不來，也不退回別的模式」，就改好了。
