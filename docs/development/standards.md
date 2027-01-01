# 程式碼規範

程式碼該怎麼寫。提交規則（PR 標題、分支命名、PR 內文）見 [contributing.md](contributing.md)。

這份文件只寫已經定案的條文。沒遇過的問題不先寫規範 — 憑空發明的條文與實際長出來的程式碼對不上，最後會變成沒人遵守、卻被 code review 拿來挑錯的死條文。

## 測試

**不設覆蓋率門檻。** 這個專案的風險在「plugin 契約有沒有被正確呼叫」，那是覆蓋率量不出來的東西；此刻設門檻只會逼出為了數字而寫的測試。

要測的是行為，不是行數：

- **plugin 契約的每個擴充點** — 註冊、呼叫時機、回傳值處理，各要有測試。
- **修 bug 先寫測試** — 測試要能在修好之前重現該 bug，否則無從證明它修好了。
- **沒有測試的套件不得通過 gate** — 範圍是 `harness/packages/*`、`harness/apps/*` 與 `web`，在 PR 上就擋。輕的模式（功能分支 → `develop` 的 PR）由 [`plan_ci.py`](../../.github/scripts/plan_ci.py) 的 `light` 數這次改動到的套件裡有沒有 `*.test.ts`、`*.test.tsx`，一個都沒有就紅；刪掉最後一個測試檔也算改動。全跑而且要掃 TypeScript 時（`plan()` 算出 `mode` 是 `full`、`ts` 是 `true`）跑 `harness/packages/*`、`harness/apps/harness` 與 `web` 的測試，vitest 找不到測試檔就是紅燈；`harness/apps/` 底下其他的 app 全跑時也不測。不要用 `passWithNoTests`，也不要改成 `--if-present` 把它繞過去。這個 gate 的價值就在於它會因為缺測試而失敗。

測試與護欄也會說謊：宣稱的比實際觀察的多、或期望值跟被測物是同一個來源，綠燈就什麼都沒證明。三條（照 dsh `docs/testing.md`「Verify the world, not the self-report」與「A guard only guards if the regression fails it」）：

- **期望值不取自被測物。** 驗證器或測試的「期望」要來自另一個來源 — 獨立重算、固定字面值、從外面重讀 — 不是被測函式自己吐出來再拿來比。沒動過的東西，斷言位元組相同。例：`attachment-store.test.ts` 的參照期望值用測試自己的 `createHash` 算，不拿 `save()` 回的 `attachmentId` 去比 `save()`。
- **護欄要證明會紅。** 新加或改動護欄（防回歸的測試、型別絆索、驗證器）時，PR 留言寫明「引入了什麼回歸、哪幾條測試紅、已還原」，內文 `Verification` 放連結；沒有 PR 的外層卡寫在卡上。要真的做過，不是推論。紅的數量是 0 不算：那通常是指令沒跑起來，或測的不是那條路。例：[#214](https://github.com/DemianLi/nexus-agent/pull/214) 對兩條絆索各做突變，四個突變四個都紅，不然一條 `@ts-expect-error` 綠著，分不出「擋住了」與「那行根本沒被檢查」。
  - **engineer 貼判斷表。** 這張 PR 新加或改過的每個判斷，一列一個。判斷的每個分支、每種寫法（空格分開、黏著、`=`、合併旗標）各算一列，寫它的擋例（或紅例）與放行例（或綠例）各在哪個測試。表貼 PR 留言，內文 `Verification` 放連結；沒有 PR 的外層卡寫在卡上。格式：`| 判斷（path:line，哪個分支或寫法） | 擋例／紅例（測試名） | 放行例／綠例（測試名） |`。
  - **verifier 照表與 diff 判。** 兩種情況 FAIL：diff 裡有判斷沒列進表；表上有一列缺一個方向，或它寫的測試不存在。表以外找到的反例，屬使用者會碰到的錯（含邊界輸入、惡意或注入內容、併發與中斷）或測試假綠（斷言看不到它宣稱驗的東西，或護欄拿掉測試照綠，輸出就是那一輪綠的執行），且附重現步驟與失敗輸出的，判 FAIL；base 本來就有、這張 PR 沒複製也沒新踩到的只回報一行；其他（含沒附步驟或輸出的、設計債）寫進 NOTES，不擋。
- **斷言要看得到被宣稱的東西。** 測試名或註解宣稱「攔下 X」時，斷言要能分辨「攔下了」與「X 本來就沒發生」；分不出，就是這條測試對那件事什麼都沒說。例：[#117](https://github.com/DemianLi/nexus-agent/pull/117) 的「記憶與指引共存」那條抓不到取代式的實作 — 計劃模式的 middleware 站在記憶外面，整個換掉 `systemMessage` 它照樣綠 — 量到之後把這個限制寫進註解，另外釘真正擋得住的那條。

錯誤路徑另有一條：

- **斷言呼叫端會分支的錯誤型別，不斷言錯誤訊息。** 錯誤路徑的測試斷言呼叫端拿來分支的東西：錯誤型別、錯誤碼、判別欄位；不斷言錯誤訊息的字串，改措辭不該讓測試紅。只有訊息本身是對使用者的契約時（例如固定顯示在畫面上、或寫進稽核紀錄的文字），才斷言訊息。例：`harness/packages/nexus-plugin-feedback/src/index.test.ts:457` 只斷言拋出 `FeedbackLogCorruptionError`，因為 `harness/apps/harness/src/wire-handler.ts:1695` 依這個型別決定回哪一種錯誤。

等 Phase 1 有真正的 plugin 實作之後，再回頭評估要不要加量化門檻。

## 註解

**註解寫 HEAD 的現況：契約、不變量、理由、外部限制，以及程式碼表達不出來的事。** 變更的來龍去脈（原本怎樣、改成怎樣、審查時怎麼決定）寫在 PR 內文；squash 合併時 PR 內文會成為 develop 上的 commit 內文，那裡就是它的家。對照 dsh 的出處與取捨同理，寫在 PR 內文 `Tradeoffs` 的「對照 dsh」，符合條件的寫成 ADR（[contributing](contributing.md#adr)），不寫進程式碼與註解；註解只用 nexus 自己的話寫這段程式碼的契約與理由。拿不準的註解就刪，刪掉的每一條列在 PR 的一則留言、內文連過去（內文有 40 行上限）。

Rust 的每個 `unsafe` 區塊上方寫一則 `// SAFETY:`（冒號用半形，clippy 才認），寫明這一處靠什麼前提成立；前提不同的區塊各寫各的。clippy 的 `undocumented_unsafe_blocks` 擋沒寫的；寫得對不對，和只在非 Linux 編的區塊（CI 的 clippy 看不到）有沒有寫，由審查看。

`nexus-host` 的 `host/src/` 只有 `sys.rs` 准有 `unsafe`，檔內測試也算：`lib.rs` 寫 `#![deny(unsafe_code)]`，`sys` 以外的每個模組與兩個執行檔寫 `forbid(unsafe_code)`，新加的模組也要寫。[`test_rust_forbid_unsafe.py`](../../.github/scripts/test_rust_forbid_unsafe.py) 每次拿編譯器證明擋得住，`lib.rs` 放寬 `sys` 以外的東西也會紅。它只在跑它的平台上編四種組態（出貨的 release、debug、帶 `test-hooks`、測試）；只在 musl、arm64、macOS 才編的，和同時要兩種組態的條件，由審查看；`lib.rs` 裡寫在相依套件巨集參數裡的 `#[allow(unsafe_code)]` 與 `unsafe` 它也看不到，一樣由審查看。要系統呼叫時先用標準函式庫，沒有的用 `rustix`。兩個都做不到的才放 `harness/native/sandbox-spawner/host/src/sys.rs`（收 SIGTERM、還原 SIGCHLD、`poll` 一批只有號碼的 fd、exec 之前在子行程裡跑的、讀對端身分），對外的函式要是安全的：傳什麼進來都不會出記憶體錯誤。

## 秘密與環境變數

GitHub 端已啟用 secret scanning 與 push protection，但它們只擋得住已知格式的憑證被 push，擋不住自己造的洞。三條規範：

1. **所有 secret 一律走環境變數。** 不寫進程式碼、不寫進設定檔、不寫進測試 fixture。**唯一的例外是使用者自己的受管憑證檔**（[#730](https://github.com/DemianLi/nexus-agent/issues/730)）：harness home 的 `.credentials.yaml`（預設 `~/.nexus-agent/`，`chmod 600`），它住在使用者家目錄、不在程式碼資料夾裡，也不進版控；值只在請求當下讀，不寫進行程的環境變數。serve 讀它而且**它優先於環境變數**（[#1540](https://github.com/DemianLi/nexus-agent/issues/1540)，照 dsh Web profile）；一次性入口（CLI、eval）不讀它。
2. **`.env.example` 列出每個必要的 key，但不放值。** 值填進 harness home 的 `.env`、受管憑證檔，或目前資料夾的 `.env`（見[金鑰從哪裡找](../reference/credentials.md#金鑰從哪裡找)）。`.gitignore` 已經預留 `!.env.example` 例外。
3. **不得有預設 key 或 fallback。** `process.env.API_KEY ?? 'sk-...'` 這種寫法一律不接受。缺少必要的環境變數時要直接失敗並說明缺哪一個，不要靜默降級。

## Rust 相依版本

**`harness/native/` 底下每份 `Cargo.toml` 的外部 crate 用 `=x.y.z` 鎖版本，不收 `git`。** 只有 `path` 的本地 crate 與 `workspace = true` 除外。由 [`check_exact_pins.py`](../../.github/scripts/check_exact_pins.py) 守，它的測試在 CI 對這個資料夾跑一次。它只查相依表，不查 `[patch]` 與 `[replace]`：用這兩張表把 crate 換成 `git` 來源，由下面的來源檢查擋。

**每一份 `Cargo.lock` 都由 cargo-deny 查，規則寫在 [`deny.toml`](../../deny.toml)，每條旁邊有理由。** 用 [`check_cargo_deny.py`](../../.github/scripts/check_cargo_deny.py) 跑，它鎖定 cargo-deny 的版本、核對 SHA-256，並先跑一次壞樣本：

- **授權、來源、禁用的 crate**：PR 動到任一份 `Cargo.lock`、`Cargo.toml` 或 `deny.toml` 時跑，紅了擋合併。完整一輪也跑。只收寬鬆授權與 crates.io；新授權要放行，先問專案負責人。
- **已知漏洞（RustSec）**：每天與發版打包前跑，不擋 PR，不分嚴重度。暫時不能升級的寫進 `advisories.ignore`，要有公告編號與理由；用不到了就要撤，否則紅。

**PR 新帶進任一份 `Cargo.lock` 的 crate 版本，發布不到 `minimumReleaseAge` 就紅。** 門檻寫在 `pnpm-workspace.yaml`，跟 npm 同一個；發布時間以 crates.io 回的為準，查不到也紅。由 [`check_crate_age.py`](../../.github/scripts/check_crate_age.py) 守，只查 crates.io 來源。真的等不了，在 [`crate-age-exceptions.json`](../../.github/crate-age-exceptions.json) 加一條精確版本並寫理由：`{"crate": "name@x.y.z", "reason": "為什麼不能等"}`。

## 會話日誌格式

**升 `SESSION_LOG_FORMAT_VERSION` 就要在版本邊目錄補一條邊**（`harness/packages/nexus-core/src/session-format.ts`，[#1529](https://github.com/DemianLi/nexus-agent/issues/1529)）：`additive` 或 `breaking`，讀方為舊形狀留了分支的填 `readerBranch`，並讓一份比它舊的夾具含觸發它的事件。不補邊，模組載入就拋。**要發的版本格式版本是新的**（不在 `RELEASED_SESSION_FORMAT_VERSIONS` 裡），**發版前**開一張進 `develop` 的 PR 補上：把它加進 `RELEASED_SESSION_FORMAT_VERSIONS`，在 `harness/scripts/session-format-fixtures/generate.ts` 的 `TARGETS` 加一筆，`rev` 填當下 `develop` 的 commit（版號 PR 不動格式，用它之前或之後的 commit 都一樣），以那一版的寫入器凍一份夾具到 `harness/apps/harness/src/fixtures/session-format/v<N>/`。不能留到發版那一步：`develop → main` 的 PR 不另加 commit，tag 也要 Release 跑完才有。這張合進去之後到 Release 發出之前，若又升了格式版本，就照新的版本重做一次。

## home 底下的狀態檔

**改這幾份檔（`.credentials.yaml`、`plugin-journal.jsonl`、`browser-session.json`、`thread-organization.json`、`config-hash-key.json`、`thread-deletions.json`、`accounts.json`）的 schema 或版本，同一張 PR 要留著 `harness/apps/harness/src/fixtures/home-state/v1/` 的夾具，並在 `home-state-v1-fixtures.test.ts` 旁邊證明 v1 怎麼處置**（[#1507](https://github.com/DemianLi/nexus-agent/issues/1507)，照 dsh `session-projection-cache/README.zh.md:130`）：讀相容、照當前版本重寫，或 backup-and-skip；就算選擇直接丟掉舊記錄，也要證明不會讓啟動失敗。出貨新版本時另放 `v2/`，不動 `v1/`。backup-and-skip 只給可以重建的衍生資料，這幾份都是權威狀態，沒有理由用它（見[檔案壞了會怎樣](../reference/home-files.md#檔案壞了會怎樣)）。夾具裡的值一律是假的（見上面〈秘密與環境變數〉：夾具不放真的 secret）。

## 跨套件的型別收緊必須原子落地

`harness/packages/*` 的一次型別收緊會讓消費它的 `apps/*` **當場編不過**。拆成兩張 PR 的話，中間那段
時間樹是紅的，而 `develop` 要求 gate 綠燈 —— 兩張都合不進去。

收緊型別的那張 PR 原則上只改自己的套件。**先確認拆不開。** 很多收緊其實拆得開，而拆開是預設：加一個必填欄位就是 —— 對方那一刀
（把新欄位補進測試建構器之類）在**還沒有那個欄位的樹上**照樣編得過、照樣綠，先合它完全無害。
判準是實測，不是直覺：把對方那一刀單獨套在今天的 `develop` 上，typecheck 與測試跑一遍。

拆不開的長這樣：**聯集少一支、欄位改名、函式簽名換形狀** —— 對方的適配在舊樹上編不過，
你的改動在對方適配之前也編不過，**沒有一個順序是綠的**。這一節管的就是這一類。

那時候：**提出改動的那一方可以連同對方目錄裡那份最小機械適配一起送**，三個條件要全部成立：

- **真的拆不開**，而且是上面那段的實測判準說拆不開，不是覺得麻煩。
- **只做機械適配**，不做對方領域的設計判斷。分不出算不算「機械」的時候，它就不算 —— 停下來
  交回去問。
- **足跡取最小**。改一個共用的測試建構器，勝過改二十個呼叫點：對方正在改的東西撞上你的機會
  跟著變小。
- **PR 內文寫明動了哪個目錄、為什麼必須同批。**

這條例外只管「編不過」。對方領域裡**行為**要跟著改的那一類（畫面、互動、文案），不在射程內
—— 那是一張自己的卡。
