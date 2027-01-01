# 發版檔案查閱表

核對步驟見[核對安裝內容](../operations/verify-install.md)。

## Release 附的檔

| 檔 | 內容 |
| --- | --- |
| `nexus-agent-<版本>-linux-x64.tar.gz` | 安裝檔。解開就能用，不用裝 pnpm，也不用連網 |
| `nexus-agent-<版本>-linux-x64.cdx.json` | 套件清單（SBOM），CycloneDX 1.6 JSON |
| `nexus-agent-<版本>-audit.json` | 發版當下的漏洞掃描結果 |
| 上面三個檔名加 `.sha256` | 那個檔的 SHA-256 |

只出 `linux-x64` 這一個平台。清單裡的平台套件也是 `linux-x64` 版。

## 安裝檔裡的東西

| 路徑 | 內容 |
| --- | --- |
| `lib/` | 程式。`serve.js` 是伺服器，`account-cli.js` 建帳號，`docker-check.js` 驗證沙箱 |
| `cordis.yml`、`cordis.serve.yml` | 預設的插件清單 |
| `native/nexus-sandbox-spawner` | 起沙箱裡的工具 |
| `native/nexus-supervisor`、`native/nexus-host`、`native/nexus-composition` | `per-thread` 行程模型要用的三支 |
| `node_modules/` | 全部相依套件 |
| `sbom.cdx.json` | 套件清單，跟 Release 附的那一份位元組相同 |
| `build-stamp.json` | 從哪個 commit 建的 |
| `LICENSE`、`THIRD_PARTY_NOTICES.md` | 本專案的授權、第三方授權清單 |
| `licenses/` | 第三方授權全文。`licenses/sandbox-spawner/` 是四支原生執行檔用到的 |

## 套件清單

列出每一顆套件的名字、版本和授權。`hashes` 是什麼看種類：

| 種類 | `hashes` | 能不能拿主機上的檔重算 |
| --- | --- | --- |
| 第三方 npm 套件 | npm registry 上那個 `.tgz` 的雜湊，通常是 SHA-512 | 不能 |
| `@nexus/*` | 沒有。內容由 `tar.gz` 的 `.sha256` 保證，授權是 MIT | |
| 四支原生執行檔 | 執行檔的 SHA-256 | 能，用 `sha256sum` |
| 連進執行檔的 Rust 套件 | crates.io 上那個 `.crate` 的 SHA-256 | 不能 |
| Rust 標準函式庫、musl、LLVM libunwind | 沒有 | |

核對指令的輸出裡，`cargo:<名字>@<版本>` 是 Rust 套件。

## 漏洞掃描

掃描只在 GitHub 上跑，主機上不跑，也不連網。分兩支，一支紅了另一支照樣跑完：npm 只看正式相依，開發工具不算；Rust 看版控裡的每一份 `Cargo.lock`，包括開發工具。

| 什麼時候 | 結果 |
| --- | --- |
| 每天台北時間 08:43 | 不合格就把那一輪標成失敗，也可以手動執行 |
| 每次發版，打包之前 | 不合格就停止發版 |

PR 不跑掃描。

### npm

| 掃到什麼 | 結果 |
| --- | --- |
| `high`、`critical`，不在例外清單 | 不合格 |
| `moderate`、`low`、`info` | 只列出 |
| 認不得的嚴重度 | 不合格 |
| 例外到期 | 不合格 |
| 列為例外的弱點有了修補版，或已經不再出現 | 不合格 |
| 列為例外的弱點出現在沒列的路徑 | 不合格 |
| 掃描的輸出讀不出來 | 不合格 |

### Rust

對的是 RustSec 公告資料庫。結果只在那一輪的紀錄裡，不附在 Release 上。

| 掃到什麼 | 結果 |
| --- | --- |
| 列為漏洞，不在例外清單，不分嚴重度 | 不合格 |
| 停止維護、不安全用法、被作者撤回的版本 | 只列出 |
| 例外沒寫公告編號或理由 | 不合格 |
| 列為例外的公告已經用不到 | 不合格 |
| 公告資料庫抓不到，或掃描的輸出讀不出來 | 不合格 |

例外清單是 `deny.toml` 的 `advisories.ignore`，每條寫 `id` 與 `reason`。列進去等於接受一個風險，要專案負責人同意。

### `audit.json` 的欄位

| 欄位 | 內容 |
| --- | --- |
| `audit` | `pnpm audit --prod --json` 的原始輸出 |
| `exceptions` | 當時的例外清單 |
| `checkedOn` | 掃描日期，UTC |

它只反映發版那一天。之後才公布的弱點，要拿套件清單去對弱點資料庫。

### npm 例外清單的欄位

檔案是 `.github/audit-exceptions.json`。列進去等於接受一個風險，要專案負責人同意。六個欄位都必填。

| 欄位 | 內容 |
| --- | --- |
| `advisory` | GHSA 編號 |
| `paths` | 接受的相依路徑，寫法同掃描輸出的 `findings[].paths` |
| `reason` | 為什麼接受，附上同意的紀錄 |
| `expires` | 到期日，`YYYY-MM-DD`。當天仍有效，UTC 的隔天起不合格 |
| `review` | 到期前要重新評估什麼 |
| `removal` | 什麼條件成立就拿掉 |

`pnpm-workspace.yaml` 不能用 `auditConfig.ignoreGhsas`。列進去的弱點會從掃描輸出消失，看不到它有沒有修補版。判斷只看例外清單，所以自己執行 `pnpm audit` 仍會看到清單上那幾筆。
