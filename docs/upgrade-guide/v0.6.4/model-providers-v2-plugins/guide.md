---
kind: upgrade-guide
description: 模型供應端那兩列改成 v2 插件，模組 `#settings/live-model`、`#settings/scripted-model` 拿掉了：照舊寫這兩個 `name` 的 `--patch` 列或 `cordis.yml` 副本掛不上。
---

# 模型供應端改成插件，`#settings/live-model` 與 `#settings/scripted-model` 不在了

## 變更

- **舊行為：** 清單上的 `live-model` 那一列是 `name: '#settings/live-model'`，`cli-script` 那一列是 `name: '#settings/scripted-model'`；要換假模型的腳本，可以 `insert` 一列 `name: '#settings/scripted-model'`，再把 `agent-default-model` 的 `provider` 指過去。`live-model` 那一列關不掉。
- **新行為**（[#3727](https://github.com/DemianLi/nexus-agent/issues/3727)）：
  - 兩列改成 v2 插件：`live-model` 是 `@nexus/plugin-model-live`，`cli-script` 是 `@nexus/plugin-model-script`。列 id、`config` 的鍵、預設值都沒變，只寫 `id` 的 `--patch` 照舊生效。
  - `#settings/live-model` 與 `#settings/scripted-model` 這兩個模組拿掉了。`cordis.yml` 副本或 `--patch` 的 `insert` 還寫這兩個 `name` 的列載不起來：沒帶 `--live` 時啟動印「N 列沒有掛上」並照樣起來；帶 `--live` 而 `live-model` 那一列是這樣寫的，整個起不來。
  - `cli-script` 那一列在啟動時印的 `plugin：` 行與會話日誌 header 的 `plugins` 裡，名字從 `scripted-model` 變成 `cli-script`，模組名從 `#settings/…` 變成 `@nexus/plugin-model-…`。舊日誌照樣讀得進、續接得了。
  - `live-model` 那一列關得掉了：`disabled: true` 或拿掉它之後，帶 `--live` 起不來，訊息指名那一列；沒帶 `--live` 時沒有影響。

**受影響的是：** 自己 copy 了 `cordis.yml`、或在 `--patch` 裡 `insert` 了腳本列（`name: '#settings/scripted-model'`）的部署與測試；照 `plugin：` 行或會話 header 的 `plugins[].name` 做比對的腳本。

## 遷移

1. 在 `--patch` 檔與 `cordis.yml` 的副本裡找 `#settings/live-model` 與 `#settings/scripted-model`：前者換成 `@nexus/plugin-model-live`，後者換成 `@nexus/plugin-model-script`，其餘（`id`、`config`）不動。
2. 只是要換出貨假模型的腳本的話，可以不 `insert` 新列，直接覆寫 `cli-script` 那一列的 `config.turns`：

   ```yaml
   - id: cli-script
     config:
       turns:
         - { content: '好。' }
   ```

3. 比對 `plugin：` 行或會話 header `plugins[].name` 的腳本：把 `scripted-model` 換成 `cli-script`，模組名換成上面兩個套件名。
4. 確認：`--dump-config` 印出的那兩列 `name` 是 `@nexus/plugin-model-live` 與 `@nexus/plugin-model-script`；啟動訊息沒有「沒有掛上」的行指到它們。
