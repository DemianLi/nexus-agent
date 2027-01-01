# 出貨直接相依的所屬與逐字照抄盤點（#3025）

地圖 [#3024](https://github.com/DemianLi/nexus-agent/issues/3024)。核對基準：`origin/develop` `9c1f7018cec8fc6246136ff513c2b7136cf76405`；參考來源的本機 clone：`references/cordis` `01b396240ce47cf2779c40af9bc445bb748fe112`、`references/rutis` `921892d92fe3564a6c039ab39fd927acf53ce58d`。只讀本機（安裝在 `node_modules/.pnpm` 的 `package.json`、本機 cargo registry 的 crate 原始碼、vendor 與 native 的檔案），沒有下載。

這一份是給人讀的摘要；機器讀的在五個 JSON：

| 檔 | 內容 | 誰產生、誰檢查 |
| --- | --- | --- |
| [`direct-deps.json`](direct-deps.json) | 每個直接相依一列：用到它的 manifest 與段落、是否出貨、授權、所屬、出處 | `.github/scripts/inventory_direct_deps.py --write` 產生（同時重寫本檔的表）；`--check` 對 manifest 對帳，也比對本檔的表與清單（#3030 的 CI 讀這份，跑 `--check` 即可） |
| [`verbatim-scan.json`](verbatim-scan.json) | 逐字照抄的兩種證據：跟 Cordis、rutis 比出來的相同行，與程式碼註解自己寫明的來源 | `9fd5c97b95`（#3386）的紀錄，沒有現行的產生器 |
| [`provenance.json`](provenance.json) | 逐字取自 Cordis 的值表與跟 Cordis 名稱、語意對應的 Rust 內核：種類、nexus 的位置、來源專案、來源的位置、說明；頂層記 Cordis 與 rutis 的 SHA | 人維護（沒有產生器）；逐字照抄的值表記 `fingerprint`，`.github/scripts/check_provenance.py` 掃 repo 對它，指紋相同卻沒登記的值表就擋 |
| [`reference-files.json`](reference-files.json) | `docs/` 與 `provenance.json` 引用到的 Cordis、rutis 檔案，在 `refs` 那個版本的行數；不含原始碼 | `.github/scripts/check_reference_citations.py --write` 從本機 clone 產生；CI 的 `unittest discover` 拿引用對它 |
| [`cordis-imports.json`](cordis-imports.json) | `@nexus/cordis*` 的 import 逐檔逐行 | `a9c54c3efe`（#3577）的紀錄，沒有現行的產生器 |

## 一、直接相依與所屬

### 範圍與規則

- 範圍照卡：`harness/apps/*`、`harness/packages/*`、`harness/vendor/*` 的 `package.json`（49 個），加上 `harness/native/sandbox-spawner/Cargo.toml` 與 `host/Cargo.toml`。`web/` 不在這張卡的範圍（它的相依已列在 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)）；`@nexus/web` 與其餘 `@nexus/*` 是 repo 自己的 workspace 套件，只記名字在 `workspace_packages`（50 個，含 `web`）。
- 「出貨」= `dependencies`、`peerDependencies`、`optionalDependencies`（npm）與 `[dependencies]`、`[build-dependencies]`（cargo）；只在 `devDependencies`、`[dev-dependencies]` 的標「不出貨」。這是照卡第 1 項的字面；哪些 `apps/*` 實際進 `pnpm deploy` 的產物沒有另外核。
- 「所屬」= 這個套件發布的 `package.json`（crate 是 `Cargo.toml`）的 `repository` 欄位指到的 GitHub 擁有者（登入名），不是推論出的公司或個人身分；套件自己寫的 `author` 另列一欄。一個 GitHub 登入名是組織或個人、背後的公司登記，這一份沒有查（那需要連線讀公開頁面），要判所屬的政策（#3024〈範圍〉的所有權判準）時由人對照。
- 「未知」：不准有。`direct-deps.json` 的 `status` 全是「查到」，`--check` 遇到標「未知」的列就失敗；新的直接相依要查到 `owner` 與 `owner_source` 才能加。

<!-- direct-deps:counts:begin -->
數字：npm 出貨且非 `@nexus/*` 的外部套件 29 個；只在開發用的 17 個；vendor 進來的 `@nexus/cordis*` 4 個；Rust 11 個；`direct-deps.json` 共 61 列。
<!-- direct-deps:counts:end -->

「解析版本」是這份基準的 `node_modules` 裡該 manifest 實際解到的版本（兩個版本都裝時各取自己解到的）；`--check` 不比版本範圍與解析版本，只比相依名字、所在 manifest 與段落。

### npm 出貨

<!-- direct-deps:npm-ship:begin -->
| 套件 | 解析版本 | 授權 | 所屬（repository 擁有者） | 套件自己寫的 author |
| --- | --- | --- | --- | --- |
| `@eslint-community/regexpp` | 4.12.2 | MIT | eslint-community | Toru Nagashima |
| `@langchain/core` | 1.2.9 | MIT | langchain-ai | LangChain |
| `@langchain/langgraph` | 1.4.19 | MIT | langchain-ai | LangChain |
| `@langchain/langgraph-checkpoint` | 1.1.5 | MIT | langchain-ai | LangChain |
| `@langchain/langgraph-sdk` | 1.9.31 | MIT | langchain-ai | — |
| `@langchain/openai` | 1.5.10 | MIT | langchain-ai | LangChain |
| `@modelcontextprotocol/client` | 2.3.1 | Apache-2.0 | modelcontextprotocol | Anthropic, PBC |
| `@opentelemetry/api-logs` | 0.221.0 | Apache-2.0 | open-telemetry | OpenTelemetry Authors |
| `@opentelemetry/exporter-logs-otlp-http` | 0.221.0 | Apache-2.0 | open-telemetry | OpenTelemetry Authors |
| `@opentelemetry/otlp-exporter-base` | 0.221.0 | Apache-2.0 | open-telemetry | OpenTelemetry Authors |
| `@opentelemetry/resources` | 2.10.0 | Apache-2.0 | open-telemetry | OpenTelemetry Authors |
| `@opentelemetry/sdk-logs` | 0.221.0 | Apache-2.0 | open-telemetry | OpenTelemetry Authors |
| `@standard-schema/spec` | 1.1.0 | MIT | standard-schema | Colin McDonnell |
| `@vscode/ripgrep` | 1.18.0 | MIT | microsoft | Rob Lourens |
| `compression` | 1.8.2 | MIT | expressjs | — |
| `cosmokit` | 1.8.1 | MIT | shigma | Shigma |
| `deepagents` | 1.13.1 | MIT | langchain-ai | LangChain |
| `diff` | 9.0.0 | BSD-3-Clause | kpdecker | — |
| `gpt-tokenizer` | 4.0.0 | MIT | niieani | Bazyli Brzoska |
| `langchain` | 1.5.10 | MIT | langchain-ai | LangChain |
| `langsmith` | 0.9.0 | MIT | langchain-ai | LangChain |
| `negotiator` | 1.1.0 | MIT | jshttp | — |
| `openai` | 7.5.0 | Apache-2.0 | openai | OpenAI |
| `semver` | 7.8.6 | ISC | npm | GitHub Inc. |
| `sharp` | 0.35.5 | Apache-2.0 | lovell | Lovell Fuller |
| `undici` | 8.12.3 | MIT | nodejs | — |
| `ws` | 8.23.4 | MIT | websockets | Einar Otto Stangvik |
| `yaml` | 2.9.1 | ISC | eemeli | Eemeli Aro |
| `zod` | 4.6.7 | MIT | colinhacks | Colin McDonnell |
<!-- direct-deps:npm-ship:end -->

### vendor 的 Cordis 原始碼（`harness/vendor/`）

四個套件是上游原始碼複製進來、改名到 `@nexus` scope；上游與 commit 的登記在 [`harness/vendor/README.md`](../../harness/vendor/README.md)，`node harness/vendor/sync.mjs <上游 clone> --check` 逐檔比對與上游的差異。上游的 `LICENSE` 在每個目錄裡（`Copyright (c) 2021-present Shigma`）。

<!-- direct-deps:vendored:begin -->
| 套件 | 解析版本 | 授權 | 所屬（repository 擁有者） | 套件自己寫的 author |
| --- | --- | --- | --- | --- |
| `@nexus/cordis` | 4.0.0-rc.12 | MIT | cordiverse | — |
| `@nexus/cordis-plugin-include` | 1.2.0 | MIT | cordiverse | — |
| `@nexus/cordis-plugin-loader` | 1.0.0-rc.9 | MIT | cordiverse | — |
| `@nexus/cordis-plugin-logger-console` | 1.0.0 | MIT | cordiverse | — |
<!-- direct-deps:vendored:end -->

另外，這四個套件帶進來的第三方相依 `cosmokit`、`@standard-schema/spec`、`yaml` 已在上面的 npm 表裡（`cosmokit` 的 repository 擁有者是 `shigma`，跟 Cordis 同一位作者）。

### Rust（`harness/native/sandbox-spawner`）

<!-- direct-deps:rust:begin -->
| 套件 | 解析版本 | 授權 | 所屬（repository 擁有者） | 套件自己寫的 author |
| --- | --- | --- | --- | --- |
| `futures-core` | 0.3.34 | MIT OR Apache-2.0 | rust-lang | — |
| `landlock` | 0.4.7 | MIT OR Apache-2.0 | landlock-lsm | — |
| `libc` | 0.2.191 | MIT OR Apache-2.0 | rust-lang | — |
| `reqwest` | 0.13.5 | MIT OR Apache-2.0 | seanmonstar | Sean McArthur |
| `ring` | 0.17.14 | Apache-2.0 AND ISC | briansmith | — |
| `rmcp` | 3.9.0 | Apache-2.0 | modelcontextprotocol | — |
| `rustix` | 1.1.6 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | bytecodealliance | Dan Gohman、Jakub Konka |
| `rustls` | 0.23.46 | Apache-2.0 OR ISC OR MIT | rustls | — |
| `saphyr-parser` | 0.3.3 | MIT OR Apache-2.0 | saphyr-rs | Ethiraric、David Aguilar、Yuheng Chen |
| `serde_json` | 1.0.154 | MIT OR Apache-2.0 | serde-rs | — |
| `tokio` | 1.54.1 | MIT | tokio-rs | Tokio Contributors |
<!-- direct-deps:rust:end -->

不在 `Cargo.toml` 的內附 C 函式庫（靜態連進出貨的執行檔，授權原文在 `harness/native/sandbox-spawner/licenses/`）：musl 1.2.5（`COPYRIGHT` 第 4 行 `Copyright © 2005-2020 Rich Felker, et al.`）、LLVM libunwind 22.1.8（`LICENSE.TXT`）。`sharp` 的預編譯 `@img/sharp-libvips-linux-x64`（libvips，LGPL）是遞移相依，已記在 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)，不在直接相依清單。

### 只在開發用的（不出貨）

<!-- direct-deps:dev:begin -->
| 套件 | 解析版本 | 授權 | 所屬（repository 擁有者） | 套件自己寫的 author |
| --- | --- | --- | --- | --- |
| `@modelcontextprotocol/node` | 2.1.1 | Apache-2.0 | modelcontextprotocol | Anthropic, PBC |
| `@modelcontextprotocol/sdk` | 1.32.0 | MIT | modelcontextprotocol | Anthropic, PBC |
| `@modelcontextprotocol/server` | 2.3.1 | Apache-2.0 | modelcontextprotocol | Anthropic, PBC |
| `@types/compression` | 1.8.1 | MIT | DefinitelyTyped | — |
| `@types/js-yaml` | 4.0.9 | MIT | DefinitelyTyped | — |
| `@types/negotiator` | 0.6.5 | MIT | DefinitelyTyped | — |
| `@types/node` | 24.13.3 | MIT | DefinitelyTyped | — |
| `@types/semver` | 7.8.0 | MIT | DefinitelyTyped | — |
| `@types/ws` | 8.18.1 | MIT | DefinitelyTyped | — |
| `ajv` | 8.20.0 | MIT | ajv-validator | Evgeny Poberezkin |
| `eslint` | 9.39.5 | MIT | eslint | Nicholas C. Zakas |
| `js-tiktoken` | 1.0.21 | MIT | dqbd | — |
| `js-yaml` | 4.3.3 | MIT | nodeca | Vladimir Zapparov |
| `tsx` | 4.23.12 | MIT | privatenumber | Hiroki Osame |
| `typescript` | 5.9.3 | Apache-2.0 | microsoft | Microsoft Corp. |
| `typescript-eslint` | 8.67.0 | MIT | typescript-eslint | — |
| `vitest` | 4.1.11 | MIT | vitest-dev | Anthony Fu |
<!-- direct-deps:dev:end -->

## 二、逐字照抄的掃描

### 方法

1. **跟 Cordis、rutis 比**（卡第 3 項）：repo 裡所有追蹤的 `.ts`、`.tsx`、`.rs`、`.mjs`、`.js`（`harness/vendor/` 以外，共 2,624 個檔，含 `harness/native/` 的 Rust 與 `web/`）跟兩份 clone 的 `.ts`、`.tsx`、`.rs`、`.mjs`、`.js` 比；把空白收成一個、只留英數至少 8 個字的行、略過註解行，連續 3 行相同就列出。
2. **自己寫明的來源**：一行同時有「逐字／照搬／照抄／抄自／搬自／抄而不是／verbatim／copied from／ported from」與外部專案名（dsh、`@langchain/*`、`deepagents`／「基座」、cordis、rutis），而且不是「原樣交／轉／拋／傳／留／送／往」這類轉手的行；不限註解行，所以字串與程式碼裡的行也可能中。這是自述的清單，不是比對出來的：沒寫來源的照抄這裡看不到；dsh、`@langchain/*`、`deepagents` 沒有跟它們的原始碼比。
3. **vendor**：`harness/vendor/` 的 68 個檔本來就是上游原樣加登記的修改，不在上面兩種裡；與上游的差異以 `sync.mjs --check` 為準。

`verbatim-scan.json` 是 `9fd5c97b95`（#3386）的紀錄，不隨 repo 更新。重做要在那個 commit 上跑（腳本在那裡）；兩個子命令各印自己的 JSON，`verbatim-scan.json` 是兩份輸出加上 `ref_hits` 每筆的 `what` 說明手工合在一起的：

```bash
python3.12 .github/scripts/inventory_verbatim_scan.py refs <外層>/references/cordis <外層>/references/rutis
python3.12 .github/scripts/inventory_verbatim_scan.py declared '--source=dsh=\bdsh\b|deepseek-ai|DeepSeek 轉接器'
```

### 跟 Cordis、rutis 比的結果

- **Cordis：0 處**。
- **rutis：12 處**，11 處在 Rust、1 處在 TS（`summary-fidelity-cli.ts` 的三行欄位對映）；每一處都逐一讀過兩邊的內容，列在下面。這 12 處是 3 到 5 行的欄位對映、標準庫 `use`、`impl Drop` 清理、JSON 跳脫分支、百分號解碼迴圈尾段、tokio 執行期建構鏈這類寫法；沒有一處是一整個函式。窗口放寬到 2 行會多出很多只有 `use` 與括號的相同行，沒有逐一看。

| nexus | 來源 | 相同的是什麼 |
| --- | --- | --- |
| `harness/apps/harness/src/eval/summary-fidelity/summary-fidelity-cli.ts:124-126` | rutis `crates/rutis-dsh/src/aimux.rs:331` | 三行 name/description/parameters 的欄位對映；一邊是 TS 物件、一邊是 Rust 結構，周圍不同 |
| `harness/native/sandbox-spawner/host/examples/fake_mcp_server.rs:19-21` | rutis `crates/rutis-cli/src/main.rs:146` | 標準庫的參數迴圈 std::env::args().skip(1) 加 while let／match arg.as_str() |
| `harness/native/sandbox-spawner/host/src/mcp/pool.rs:17-19` | rutis `crates/rutis-bridge/src/session/testing.rs:30` | 三行 std::sync 與 std::time 的 use |
| `harness/native/sandbox-spawner/host/src/mcp/redact.rs:205-209` | rutis `crates/rutis/src/config/mod.rs:245` | JSON 字串跳脫的 match c 前五個分支；跳脫序列由 JSON 規格定，周圍函式不同 |
| `harness/native/sandbox-spawner/host/src/proxy.rs:125-133` | rutis `crates/rutis-dsh/src/profile/layers.rs:257` | 百分號解碼迴圈的尾段；前面的條件與取值寫法不同 |
| `harness/native/sandbox-spawner/host/tests/common/fake_mcp.rs:8-10` | rutis `crates/rutis-host/src/connect/listen.rs:12` | 三行 std 的 use |
| `harness/native/sandbox-spawner/host/tests/composition.rs:247-249` | rutis `crates/rutis-host/tests/reload.rs:701` | impl Drop 裡 child.kill() 與 child.wait() 兩句；型別名與其餘清理不同 |
| `harness/native/sandbox-spawner/host/tests/mcp_redact.rs:5-8` | rutis `crates/rutis-dsh/tests/web.rs:4` | JSON 字串跳脫的 match c 前五個分支；跳脫序列由 JSON 規格定，周圍函式不同 |
| `harness/native/sandbox-spawner/host/tests/mcp_supervisor.rs:299-301` | rutis `crates/rutis-bridge/tests/concurrent_launch.rs:143` | tokio 的 current_thread 執行期建構鏈（Builder::new_current_thread().enable_all().build().unwrap()） |
| `harness/native/sandbox-spawner/src/supervisor/process.rs:243-247` | rutis `crates/rutis-loader/src/runtime/binary.rs:526` | deadline.saturating_duration_since(Instant::now()) 再 is_zero() 回 false；前後邏輯不同 |
| `harness/native/sandbox-spawner/tests/common/host.rs:245-247` | rutis `crates/rutis-host/tests/reload.rs:701` | impl Drop 裡 child.kill() 與 child.wait() 兩句 |
| `harness/native/sandbox-spawner/tests/supervisor.rs:393-395` | rutis `crates/rutis-host/tests/reload.rs:701` | impl Drop 裡 child.kill() 與 child.wait() 兩句 |

### 註解自己寫明的來源（144 行，86 個檔）

來源標籤的行數（一行可能有兩個標籤）：dsh 91, deepagents 46, @langchain/openai 5, @langchain/langgraph 1, @langchain/core 1, cordis 1。完整清單在 `verbatim-scan.json` 的 `declared`（檔、行號、標籤、前 160 字）。這是候選，精確度不高（例如「基座」常指行為而不是程式碼）；幾個明確的整段照抄：

- `harness/apps/harness/src/base-chat-openai.ts:2`：照搬 `@langchain/openai@1.5.10`（MIT，Copyright (c) LangChain, Inc.），檔頭寫了授權全文位置。
- `harness/apps/harness/src/tracing.ts:33`：抄自 `@langchain/core@1.2.9` 的 `dist/utils/callbacks.js`。
- `harness/apps/harness/src/pruned-memory-saver.ts:73`：`@langchain/langgraph` 的 `TASKS`（沒有匯出）照抄。
- `harness/packages/nexus-core/src/base-prompt-text.ts:4`：記憶段的模板與格式化、skills 清單與來源目錄的格式化逐字照 `deepagents@1.13.1`（含記憶段的提示詞，提示詞段落歸 [#3012](https://github.com/DemianLi/nexus-agent/issues/3012)）。
- `harness/packages/nexus-core/src/code-language.ts:4`：逐字照抄 dsh 的 `@deepseek-ai/dsh-util-code-language`。
- `harness/apps/harness/src/contained-backend.ts:395`：錯誤字句逐字照抄基座的 `performStringReplacement`。
- **Cordis 本身**：nexus 自己的程式碼裡逐字取自 Cordis 的值表（`FIBER_STATE`、`STATE`、`LOG_LEVEL_NUMBERS`）與語意對應，都登記在 [`provenance.json`](provenance.json)；逐字掃描只抓得到其中碰巧含「verbatim」字樣的一處，所以以那份清單為準。`FIBER_STATE` 在 `harness/packages/nexus-sdk/src/fiber.ts`。

## 三、`@nexus/cordis*` 的 import 重數（卡第 6 項）

這一節在 `847e6323d91af6b529804f316adfffb102dbcf62` 加上 #3414 的改動上重數，跟本檔其他節的核對基準不同。非測試檔（測試檔 = `*.test.ts` 與 `*.fixture.ts`），`harness/vendor/` 以外，用 TypeScript 的語法樹數（多行 import 算進去）：

| | 值 import | 型別 import（`import type`） | 檔數 |
| --- | --- | --- | --- |
| 合計 | **17** 行 | **31** 行 | 29 個檔 |

- 多行 import：整個 repo **0 個**（所有 `@nexus/cordis*` 的 import 都是單行）；沒有漏的多行。
- 沒有 `import { type A }`（具名全是 `type` 修飾）、副作用 import、動態 `import()`、`export … from` 的形式。
- 不是 import、但寫了 `declare module '@nexus/cordis'` 的：`harness/apps/harness/src/cordis-root.ts:116`, `harness/apps/harness/src/measure/cordis-1386/coexist.ts:43`, `harness/apps/harness/src/measure/cordis-1386/compat.ts:40`, `harness/apps/harness/src/measure/cordis-1386/nodenext/consumer.ts:10`（4 個，另有 vendor 內 1 個與測試檔 1 個）。
- 為了對照：測試檔另有 值 29 行、型別 25 行（26 個檔）；`harness/vendor/` 內部互相 import 的非測試檔有值 17 行、型別 2 行（15 個檔，含 `.spec.ts`，刪 vendor 時一起消失）。
- 在 `package.json` 裡宣告 `@nexus/cordis*` 相依、與 `cordis.yml` 以外的檔案，不在 import 數裡。

逐檔列出（行號）：

| 檔 | 值 import 的行 | 型別 import 的行 |
| --- | --- | --- |
| `harness/apps/harness/src/cordis-root.ts` | — | 56, 57 |
| `harness/apps/harness/src/measure/cordis-1386/coexist.ts` | 29 | 30 |
| `harness/apps/harness/src/measure/cordis-1386/compat.ts` | — | 17 |
| `harness/apps/harness/src/measure/cordis-1386/contract.ts` | 19 | 20 |
| `harness/apps/harness/src/measure/cordis-1386/journal.ts` | — | 15 |
| `harness/apps/harness/src/measure/cordis-1386/nodenext/consumer.ts` | 7, 8 | — |
| `harness/apps/harness/src/measure/cordis-1386/tree.ts` | 13, 15 | 14, 16 |
| `harness/apps/harness/src/plugin-tree.ts` | 87, 89, 90 | 88, 91 |
| `harness/apps/harness/src/server-log-tree.ts` | 9 | 10 |
| `harness/apps/harness/src/shutdown-owner.ts` | — | 8 |
| `harness/apps/harness/src/startup-audit.ts` | — | 83 |
| `harness/apps/harness/src/tool-catalog.ts` | 29, 30 | — |
| `harness/apps/harness/src/v2-adapter.ts` | — | 3 |
| `harness/packages/nexus-agent-loop/src/provider.ts` | — | 22 |
| `harness/packages/nexus-approval-channel/src/provider.ts` | — | 19 |
| `harness/packages/nexus-commands/src/provider.ts` | — | 25 |
| `harness/packages/nexus-fs/src/provider.ts` | — | 19 |
| `harness/packages/nexus-plugin-system-prompt/src/index.ts` | — | 54 |
| `harness/packages/nexus-projections/src/provider.ts` | — | 29 |
| `harness/packages/nexus-sdk/src/conformance.ts` | 31, 33 | 32 |
| `harness/packages/nexus-sdk/src/contract.ts` | 26 | 27 |
| `harness/packages/nexus-sdk/src/fixtures/boot.ts` | 3, 5 | 4, 6 |
| `harness/packages/nexus-sdk/src/fixtures/registry.ts` | — | 6 |
| `harness/packages/nexus-sdk/src/fixtures/widget-plugin-with-default.ts` | — | 3 |
| `harness/packages/nexus-sdk/src/fixtures/widget-plugin.ts` | — | 3 |
| `harness/packages/nexus-sdk/src/token.ts` | — | 14 |
| `harness/packages/nexus-session/src/provider.ts` | — | 21 |
| `harness/packages/nexus-skills/src/provider.ts` | — | 30 |
| `harness/packages/nexus-tools/src/provider.ts` | — | 18 |

`cordis-imports.json` 是 `a9c54c3efe`（#3577）時的紀錄，不隨 repo 更新；逐筆的 `{f, spec, kind, lines}` 由 `git show 9fd5c97b95:.github/scripts/count_cordis_imports.cjs` 這支印出（參數是 typescript 套件目錄）；依「測試檔／vendor／其餘」分組與 `summary` 不是它印的，沒有另外的 script。

## 四、必答題：Cordis 的語意參考與版權聲明（交 demian 定）

這一節只列事實與選項，不下法律判斷。

### 事實

1. **Rust 沒有 Cordis 相依，也沒有任何一處 Rust 註解提到 Cordis**。`harness/native/` 下對 `cordis`、`rutis` 不分大小寫搜 `*.rs`，只有 `tests/spawner.rs:37` 一行（連到一份歸檔文件的檔名）。所以「有幾處語意參考自 Cordis」在程式碼裡沒有登記，下面是我讀兩邊程式碼對出來的。
2. 插件樹內核（`harness/native/sandbox-spawner/host/src/kernel/`，2,535 行，#2569）跟 Cordis 同名或同語意的有這 5 處：

| 概念 | nexus Rust | Cordis |
| --- | --- | --- |
| fiber 的六個狀態（Pending、Loading、Active、Failed、Unloading、Disposed） | `kernel/mod.rs:77-84` | `packages/core/src/fiber.ts:91-96`（同樣六個名字） |
| epoch：依賴實體換了，已啟用的 fiber 先卸載再重新套用 | `kernel/fiber.rs:3-4`、`kernel/mod.rs:15` | `fiber.ts:84`、`152`、`240`（`epoch`） |
| 每次 provide 一個 `uid`，依賴者用它判斷提供者換手 | `kernel/service.rs:38-46`、`kernel/mod.rs:467` | `fiber.ts:116`、`148`（`uid`） |
| 插件用 `inject` 宣告依賴的服務名 | `kernel/service.rs:12-33`（`Inject`） | `fiber.ts:139`、`172`（`inject`） |
| 服務記錄依賴它的 fiber，提供者要等依賴者卸載完才收 | `kernel/service.rs:43-46`（`dependents`）、`kernel/mod.rs:20-21` | `fiber.ts:430`、`461`、`478`（`dependents`） |

   這 5 處是名稱與語意的對應；兩邊的函式切分與控制流沒有逐行比（上面的逐字掃描在 Rust 與 Cordis 之間是 0 處）。
3. 授權事實：`harness/vendor/cordis/LICENSE`（以及 `include`、`loader`、`logger-console` 各自的）是 MIT，`Copyright (c) 2021-present Shigma`；`references/cordis/LICENSE` 同。`references/rutis/LICENSE` 是 MIT，`Copyright (c) 2021-present Shigma (Cordis)`；第二行是 `Copyright (c) 2026 eric8810 (rutis)`，所以 rutis 有第二位版權人，跟 Cordis 的不同。repo 根 [`LICENSE`](../../LICENSE) 沒有 Cordis 的字樣；Cordis 的版權聲明今天只在四個 vendor 目錄的 `LICENSE`，與 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)〈vendor 的原始碼〉那一節（由 `harness/scripts/gen-third-party-notices.ts` 產生）。
4. MIT 條文的字面：著作權聲明與許可聲明要附在軟體的所有副本或重要部分裡。條文沒有說「語意參考」要不要附；這一份不判斷 Rust 內核算不算、`FIBER_STATE` 那一份值表算不算。
5. #3030 刪 vendor 之後，上面第 3 點的聲明會跟著 vendor 目錄消失，除非另外安排；`THIRD_PARTY_NOTICES.md` 那一節是產生的，vendor 目錄沒了，它也會跟著變。

### 選項

| 選項 | 內容 | 代價 |
| --- | --- | --- |
| A | 刪 vendor 後仍在 repo 留一份 Cordis 的 MIT 聲明（例如 `licenses/` 加一份，並由 `THIRD_PARTY_NOTICES.md` 的產生器列出） | 多一個要維護的檔；之後還要決定 rutis 要不要同樣處理 |
| B（demian 2026-11-30 選定） | Cordis 與 rutis 的 MIT 聲明都永久保留，rutis 帶第二位版權人；放在 `licenses/`（`cordis-MIT.txt`、`rutis-MIT.txt`）並進產物，`THIRD_PARTY_NOTICES.md` 由產生器從 `licenses/` 列出，不依 `harness/vendor/`（#3393） | 多兩個要維護的檔；出處登記在 [`provenance.json`](provenance.json) |
| C | 一個都不留，改在文件寫「參考了 Cordis 與 rutis 的設計」 | 取決於上面第 4 點的判斷；這一份不判斷 |

新的逐字照抄沒登記在 [`provenance.json`](provenance.json) 時，由 `check_provenance.py` 擋：它掃 git 追蹤的 `.ts` `.tsx` `.mts` `.cts` `.js` `.mjs` `.cjs` `.rs` 檔（測試檔、`harness/vendor/`、`references/` 除外），找出大括號裡至少三項、每一項都是「名字（可帶引號）對十進位整數字面值」的值表（`enum` 可以只寫名字、取隱含值），算成指紋（名字轉小寫去底線、按名字排序後取 sha256）；跟登記的指紋相同而位置沒登記就失敗，登記了而那個檔裡找不到同指紋的值表也失敗。改名大小寫、換順序、物件與 enum 互換都還是同一個指紋；改了值或增減項目就不是。十六進位、`as number`、`Map`、陣列這類寫法與 `.vue`、`.html` 裡的程式碼認不出來。註解或字串裡的值表也會算；自己寫的值表若跟登記的同名同值（例如 `error`、`warn`、`info`、`debug` 對 0 到 3）也會失敗，不是照抄就換掉這組值。

## 五、驗收對照

- 清單涵蓋每一個直接相依：`python3.12 .github/scripts/inventory_direct_deps.py --check` 對 manifest 與 `Cargo.toml` 的結果；`test_inventory_direct_deps.py` 證明漏一列、多一列、狀態矛盾、`ships` 判錯都會失敗。
- 每列有所屬與出處、沒有「未知」：同一個 `--check`。
- 逐字照抄的掃描：第二節與 `verbatim-scan.json`；值表另由 `check_provenance.py` 對指紋，`test_check_provenance.py` 證明沒登記的照抄、登記了卻找不到、照抄條目沒指紋都會失敗。
- import 重數：第三節與 `cordis-imports.json`。

## 上游出處清單

[`upstream-sources.json`](upstream-sources.json) 記從 dsh 搬來或改寫的檔，一列一個「nexus 檔 × 上游路徑 × sha」（同一個檔的不同段落照不同版本搬，就各列一列）：

| 欄 | 內容 |
| --- | --- |
| `nexus` | 本 repo 根起算的路徑 |
| `source` | dsh repo 根起算的檔或目錄，不帶行號；查不出來填 `未知` |
| `sha` | 搬的時候照的 dsh commit；沒有紀錄填 `未知`，不猜 |
| `mode` | `照搬` 或 `改寫` |

查上游後來改了什麼，對本機的 dsh clone 跑（只讀、不 fetch，要更新先自己在 clone 裡做）：

```sh
python3 .github/scripts/check_dsh_sources.py --clone references/deepseek-harness
```

輸出落後的列與那些 commit 的標題；`source` 或 `sha` 是 `未知` 的列只計數、不比。`--rev <版本>` 比到指定版本。clone 要有完整歷史，淺層 clone 會直接報錯（落後數會少算）。上游把檔改名的話，只列到改名那個 commit，之後的要到新路徑看，並把那一列的 `source` 改過去。CI 的 `unittest discover` 會查清單上的 `nexus` 路徑都還存在（`--check` 是同一個檢查），所以搬走或刪掉一個檔時，同一張 PR 改清單。
