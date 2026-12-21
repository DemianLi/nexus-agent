# 程式碼規範

程式碼該怎麼寫。提交規則（PR 標題、分支命名、PR 內文）見 [contributing.md](contributing.md)。需要哪些護欄（Rust 核心底座的部分）見 [guardrails.md](guardrails.md)；這份管護欄怎麼寫才可信，兩份互補。

這份文件只寫已經定案的條文。沒遇過的問題不先寫規範 — 憑空發明的條文與實際長出來的程式碼對不上，最後會變成沒人遵守、卻被 code review 拿來挑錯的死條文。

## 測試

**不設覆蓋率門檻。** 這個專案的風險在「plugin 契約有沒有被正確呼叫」，那是覆蓋率量不出來的東西；此刻設門檻只會逼出為了數字而寫的測試。

要測的是行為，不是行數：

- **plugin 契約的每個擴充點** — 註冊、呼叫時機、回傳值處理，各要有測試。
- **修 bug 先寫測試** — 測試要能在修好之前重現該 bug，否則無從證明它修好了。
- **沒有測試的套件不得進主線** — 套件的全套測試在完整一輪跑（`ci.yml` 的 `test-packages`：`develop → main` 的 PR 與合併後的完整一輪），vitest 找不到測試檔就是紅燈。功能分支 → `develop` 的 PR 走輕的模式，只跑異動的測試檔，所以沒有測試的套件要到合併後的完整一輪才紅；在 PR 上就擋的檢查是計畫中的護欄（[guardrails.md](guardrails.md) 的 FM-G1）。不要用 `passWithNoTests`，也不要改成 `--if-present` 把它繞過去。這個 gate 的價值就在於它會因為缺測試而失敗。

測試與護欄也會說謊：宣稱的比實際觀察的多、或期望值跟被測物是同一個來源，綠燈就什麼都沒證明。三條（照 dsh `docs/testing.md`「Verify the world, not the self-report」與「A guard only guards if the regression fails it」）：

- **期望值不取自被測物。** 驗證器或測試的「期望」要來自另一個來源 — 獨立重算、固定字面值、從外面重讀 — 不是被測函式自己吐出來再拿來比。沒動過的東西，斷言位元組相同。例：`attachment-store.test.ts` 的參照期望值用測試自己的 `createHash` 算，不拿 `save()` 回的 `attachmentId` 去比 `save()`。
- **護欄要證明會紅。** 新加或改動護欄（防回歸的測試、型別絆索、驗證器）時，PR 內文寫明「引入了什麼回歸、哪幾條測試紅、已還原」，而且真的做過，不是推論。紅的數量是 0 不算：那通常是指令沒跑起來，或測的不是那條路。例：[#214](https://github.com/DemianLi/nexus-agent/pull/214) 對兩條絆索各做突變，四個突變四個都紅，不然一條 `@ts-expect-error` 綠著，分不出「擋住了」與「那行根本沒被檢查」。
  - **engineer 貼判斷表。** 這張 PR 新加或改過的每個判斷，一列一個。判斷的每個分支、每種寫法（空格分開、黏著、`=`、合併旗標）各算一列，寫它的擋例（或紅例）與放行例（或綠例）各在哪個測試。表寫在 PR 內文 Evidence，太長就放 PR 留言、內文連過去；沒有 PR 的外層卡寫在卡上。格式：`| 判斷（path:line，哪個分支或寫法） | 擋例／紅例（測試名） | 放行例／綠例（測試名） |`。
  - **verifier 照表與 diff 判。** 兩種情況 FAIL：diff 裡有判斷沒列進表；表上有一列缺一個方向，或它寫的測試不存在。表以外找到的反例，屬使用者會碰到的錯（含邊界輸入、惡意或注入內容、併發與中斷）或測試假綠（斷言看不到它宣稱驗的東西，或護欄拿掉測試照綠，輸出就是那一輪綠的執行），且附重現步驟與失敗輸出的，判 FAIL；base 本來就有、這張 PR 沒複製也沒新踩到的只回報一行；其他（含沒附步驟或輸出的、設計債）寫進 NOTES，不擋。
  - **擋不可撤銷後果的護欄，壞樣本每次重跑。** 只在 PR 裡證明一次會紅，擋不住護欄後來被改壞或被跳過。這一類護欄另外要有一個在 CI 中每次重跑、必須讓它變紅的壞樣本；哪些算這一類、由誰檢查，見 [guardrails.md](guardrails.md) 第二節。
- **斷言要看得到被宣稱的東西。** 測試名或註解宣稱「攔下 X」時，斷言要能分辨「攔下了」與「X 本來就沒發生」；分不出，就是這條測試對那件事什麼都沒說。例：[#117](https://github.com/DemianLi/nexus-agent/pull/117) 的「記憶與指引共存」那條抓不到取代式的實作 — 計劃模式的 middleware 站在記憶外面，整個換掉 `systemMessage` 它照樣綠 — 量到之後把這個限制寫進註解，另外釘真正擋得住的那條。

錯誤路徑另有一條：

- **斷言呼叫端會分支的錯誤型別，不斷言錯誤訊息。** 錯誤路徑的測試斷言呼叫端拿來分支的東西：錯誤型別、錯誤碼、判別欄位；不斷言錯誤訊息的字串，改措辭不該讓測試紅。只有訊息本身是對使用者的契約時（例如固定顯示在畫面上、或寫進稽核紀錄的文字），才斷言訊息。例：`harness/packages/nexus-plugin-feedback/src/index.test.ts:457` 只斷言拋出 `FeedbackLogCorruptionError`，因為 `harness/apps/harness/src/wire-handler.ts:1695` 依這個型別決定回哪一種錯誤。

測試本身也要可信：

- **測試要確定、能重播。** 不用固定的 sleep 等事情發生，用可控的時鐘或等到條件成立；有隨機的地方用固定種子，失敗時印出種子，照種子能重跑出同一個結果。
- **不自動重試失敗的測試。** 時好時壞就是缺陷，照缺陷修；CI 設定中不加重試。

## 註解

**註解寫 HEAD 的現況：契約、不變量、理由、外部限制，以及程式碼表達不出來的事。** 變更的來龍去脈（原本怎樣、改成怎樣、審查時怎麼決定）寫在 PR 內文；squash 合併時 PR 內文會成為 develop 上的 commit 內文，那裡就是它的家。對照 dsh 的出處與取捨同理，寫在 PR 內文 Summary 的「對照 dsh」，符合條件的寫成 ADR（[contributing](contributing.md#adr)），不寫進程式碼與註解；註解只用 nexus 自己的話寫這段程式碼的契約與理由。拿不準的註解就刪，刪掉的每一條列進 PR 內文。

## 秘密與環境變數

GitHub 端已啟用 secret scanning 與 push protection，但它們只擋得住已知格式的憑證被 push，擋不住自己造的洞。三條規範：

1. **所有 secret 一律走環境變數。** 不寫進程式碼、不寫進設定檔、不寫進測試 fixture。**唯一的例外是使用者自己的受管憑證檔**（[#730](https://github.com/DemianLi/nexus-agent/issues/730)）：harness home 的 `.credentials.yaml`（預設 `~/.nexus-agent/`，`chmod 600`），它住在使用者家目錄、不在程式碼資料夾裡，也不進版控；值只在請求當下讀，不寫進行程的環境變數。serve 讀它而且**它優先於環境變數**（[#1540](https://github.com/DemianLi/nexus-agent/issues/1540)，照 dsh Web profile）；一次性入口（CLI、eval）不讀它。
2. **`.env.example` 列出每個必要的 key，但不放值。** 值填進 harness home 的 `.env`、受管憑證檔，或目前資料夾的 `.env`（見 [`operations.md`](operations.md) 的「金鑰放哪裡」）。`.gitignore` 已經預留 `!.env.example` 例外。
3. **不得有預設 key 或 fallback。** `process.env.API_KEY ?? 'sk-...'` 這種寫法一律不接受。缺少必要的環境變數時要直接失敗並說明缺哪一個，不要靜默降級。

## 會話日誌格式

**升 `SESSION_LOG_FORMAT_VERSION` 的步驟只寫在 [`session-format.ts`](../harness/packages/nexus-core/src/session-format.ts) 的檔頭〈升版時要做的〉**（[#1529](https://github.com/DemianLi/nexus-agent/issues/1529)）：每一步旁邊都有會紅的檢查（少一條邊模組載入就拋、`readerBranch` 規則測試、升版紀錄的驗證器、Rust 規格檔的同步測試），步驟和檢查放在一起，改一邊就看得到另一邊。

## home 底下的狀態檔

**改這幾份檔（`.credentials.yaml`、`plugin-journal.jsonl`、`browser-session.json`、`thread-organization.json`、`config-hash-key.json`、`thread-deletions.json`、`accounts.json`）的 schema 或版本，同一張 PR 要留著 `harness/apps/harness/src/fixtures/home-state/v1/` 的夾具，並在 `home-state-v1-fixtures.test.ts` 旁邊證明 v1 怎麼處置**（[#1507](https://github.com/DemianLi/nexus-agent/issues/1507)，照 dsh `session-projection-cache/README.zh.md:130`）：讀相容、照當前版本重寫，或 backup-and-skip；就算選擇直接丟掉舊記錄，也要證明不會讓啟動失敗。出貨新版本時另放 `v2/`，不動 `v1/`。backup-and-skip 只給可以重建的衍生資料，這幾份都是權威狀態，沒有理由用它（`docs/operations.md` 的〈home 底下的狀態檔壞了怎麼辦〉）。夾具裡的值一律是假的（見上面〈秘密與環境變數〉：夾具不放真的 secret）。

## 跨套件的型別收緊必須原子落地

`harness/packages/*` 的一次型別收緊會讓消費它的 `apps/*` **當場編不過**。拆成兩張 PR 的話，中間那段
時間樹是紅的，而 `develop` 要求 gate 綠燈 —— 兩張都合不進去。

收緊型別的那張 PR 原則上只改自己的套件。**先確認拆不開。** 很多收緊其實拆得開，而拆開是預設：加一個必填欄位就是 —— 對方那一刀
（把新欄位補進測試建構器之類）在**還沒有那個欄位的樹上**照樣編得過、照樣綠，先合它完全無害。
判準是實測，不是直覺：把對方那一刀單獨套在今天的 `develop` 上，typecheck 與測試跑一遍。

拆不開的長這樣：**聯集少一支、欄位改名、函式簽名換形狀** —— 對方的適配在舊樹上編不過，
你的改動在對方適配之前也編不過，**沒有一個順序是綠的**。這一節管的就是這一類。

那時候：**提出改動的那一方可以連同對方目錄裡那份最小機械適配一起送**，四個條件要全部成立：

- **真的拆不開**，而且是上面那段的實測判準說拆不開，不是覺得麻煩。
- **只做機械適配**，不做對方領域的設計判斷。分不出算不算「機械」的時候，它就不算 —— 停下來
  交回去問。
- **足跡取最小**。改一個共用的測試建構器，勝過改二十個呼叫點：對方正在改的東西撞上你的機會
  跟著變小。
- **PR 內文寫明動了哪個目錄、為什麼必須同批。**

這條例外只管「編不過」。對方領域裡**行為**要跟著改的那一類（畫面、互動、文案），不在射程內
—— 那是一張自己的卡。

## Rust

Rust 的規則寫在設定檔裡，不另寫一份文字版：依賴用 `=` 鎖精確版本（`harness/native/sandbox-spawner/Cargo.toml` 與 `host/Cargo.toml`）、release 用 `panic = "abort"`、`host/clippy.toml` 禁用的呼叫、CI 的 `clippy -D warnings`。每一條的理由寫在它旁邊；還沒寫的由 [guardrails.md](guardrails.md) 的 FM-G2 補上。
