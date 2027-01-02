# 底座測試盤點（#4827）

目標：名單上的每一條測試，都要有自己的證明——照它守的行為改壞產品，紅在它自己的斷言。

**「已證明」的意思是：它守的行為，至少有一個改壞時會紅在它自己的斷言。** 不是每個斷言、每一筆資料都證明過。一條測試裡有幾個、這次證明的是哪一個，寫在規格的 `asserts`、`rows`、`proved`，檢查會印出總數。

- 名單凍結在 `f801959a2`，一行一條在 `inventory.jsonl`；沒改壞時的結果在 `baseline.jsonl`。
- 要做的分成 `batches.json` 裡的批，一批一個人。**共用程式不用改**，你只新增兩個檔：`specs/<批>.toml` 與 `proofs/<批>.jsonl`。

## 做一批

需要：`pnpm install --frozen-lockfile`、`rust-toolchain.toml` 鎖定的 Rust、核心有 Landlock。都在 repo 根目錄跑。

```bash
B=ts-01   # 你的批
python3 -c "import json;[print(t) for b in json.load(open('tools/test-inventory/batches.json'))['batches'] if b['id']=='$B' for t in b['tests']]"

# TypeScript 的整合測試要用 Rust 的執行檔，先編一次
(cd harness/native/sandbox-spawner && cargo build --release --locked --workspace && cargo build --locked --workspace --features test-hooks)

# 1. 寫 specs/$B.toml（見〈一條測試怎麼寫〉），先讓檢查說沒有格式問題，再 commit
python3 tools/test-inventory/check.py tools/test-inventory/specs/$B.toml
git add tools/test-inventory/specs/$B.toml && git commit -m '…'

# 2. 跑。沒跑過的、規格改過的才跑；可以中斷再接。跑完把 proofs/$B.jsonl 也 commit
python3 tools/test-inventory/prove.py tools/test-inventory/specs/$B.toml --narrow

# 3. 沒成功的寫 [[note]]，改規格、commit、再跑；最後檢查要以 0 結束。改過規格的，舊的那次也算沒成功，一樣要 note
python3 tools/test-inventory/check.py tools/test-inventory/specs/$B.toml

# 4. 交件前逐條看出處那一行有沒有真的寫了這個行為；標 `!!` 的那一行沒有文字，一定要改
python3 tools/test-inventory/origins.py tools/test-inventory/specs/$B.toml
```

`--narrow` 只跑目標測試，加上同一個宣告展開的其他案例。不加就跑整個測試檔；有的整合測試檔一次要 5 分鐘（`seconds.json`），預設的 `--timeout 300` 也會不夠。

還沒跑之前，第 1 步的檢查會說「還沒照現在這份規格跑過」，那是正常的；其他的都要先修好。

### 一條測試怎麼寫

1. 讀測試與它守的產品程式，找到行為寫在哪（`origin`）。數斷言與資料筆數（`asserts`、`rows`）。
2. 想一個像真的程式錯誤的改壞，只弄壞這個行為，寫下預期紅在哪一行（`at`）。
3. 展開出來的案例（名單上 `param` 是 true）再做三件：
   - 寫 `feature`：名稱講的是哪個特徵，改壞就針對它。
   - 逐一想同一個宣告的其他案例會不會也紅。先找只有它自己紅的改法；真的做不到，才把會一起紅的列進 `also_red`，在 `also_red_why` 寫為什麼還是證明得到它自己的特徵。**跑之前就要寫**，少寫或多寫都不過。
   - 預期這個特徵改壞了也看不見（斷言比的是別的東西），走〈只有共同行為〉。
4. 跑。結果跟預期不同，先弄清楚原因，寫 `[[note]]`，再改規格、commit、重跑。

### 只有共同行為

名稱講的特徵改壞時看不見，但整組共同的行為改壞時它會紅：不是無效，是可能多餘，留給 operator 決定，不移除。這算完成，兩份證據都要有，全部標 `verdict = "common-only"`、寫一樣的 `features`（名稱講的全部特徵）：

- **(a) 每個特徵一份**：`feature` 是其中一個，各用各的改壞，預期綠；`probe` 證明產品行為變了。
- **(b) 共同的行為一份**：`scope = "common"`，改壞整組共同的行為，照樣寫 `at`，它要紅在自己的斷言，別的案例也要有紅的。

缺一份就是未證明。例子是示範的 `s01-3a`、`s01-3b`（a）與 `s01-3c`（b）。名稱講的特徵有的看得見、有的看不見，標不確定，例子是 `s01-2`。

## 規格檔

可以照抄的例子在 `specs/demo.toml`。改壞與證明分開寫，同一處改壞可以證明好幾條，但每條各寫自己的。

```toml
[[mutation]]
id = "group-read-enter-ignored"
how = "權限的遮罩對群組只留寫入那個位元，漏了讀與進入"
[[mutation.edits]]                       # 可以有好幾處
path = "harness/apps/harness/src/peer-socket-auth.ts"
old = "info.mode & 0o777;"               # 在檔裡要剛好一處
new = "info.mode & 0o727;"

[[proof]]
id = "ts-p4"
test = "ts:src/peer-socket-auth.test.ts > openPeerSocketAuth > 權限 488：起不來"   # inventory.jsonl 的 id
origin = "harness/apps/harness/src/peer-socket-auth.ts:9"   # 行為寫在哪
behavior = "socket 目錄的權限要恰好 0700，群組讀得到、進得去也不行"
feature = "488 是 0o750：只有群組多了讀與進入"                # 展開出來的案例才要
mutation = "group-read-enter-ignored"
why = "0o750 去掉群組的讀與進入就是 0o700，被放行；0o770 還留著群組寫入，其他三個也照樣拒絕"
at = "src/peer-socket-auth.test.ts:53"                       # 預期哪一行的斷言會紅
asserts = 1                                                  # 這條測試自己寫了幾個斷言
proved = "唯一的斷言"                                         # 這次證明的是哪一個、哪一筆

[[note]]                                 # 每一次沒成功的都要一則
run = "ts-01-0007"
why = "為什麼綠，或為什麼紅在別的地方"
```

| 欄位 | 什麼時候要 |
| --- | --- |
| `origin` | 必填。文件優先，其次是程式的檔頭。兩個都沒寫就填 `none`；只有測試檔寫的填測試檔的位置。這兩種都要在 `origin_note` 照實說 |
| `at` | 測試自己那幾行裡，斷言所在的行。多行的 `expect(…)\n.toEqual(` 是 `.toEqual` 那一行；Rust 是 `assert` 開頭那一行。TypeScript 的路徑從 `harness/apps/harness` 起算，Rust 從 `harness/native/sandbox-spawner` 起算 |
| `top` | 斷言寫在輔助函式、或產品直接拋錯時，最上面那個位置 |
| `at_note` | `at` 那一行不是斷言（例如 `throw`、`unwrap`）時，說明紅在那裡為什麼就是它要驗的 |
| `asserts` | 必填。測試自己那幾行裡有幾個斷言；迴圈裡的算一個，輔助函式裡的不算，用 `throw` 當斷言的算 |
| `rows` | 用迴圈或表格驗很多筆時必填：幾筆。`it.each` 展開的不算，每個案例本來就是一條 |
| `proved` | 必填。這次證明的是哪一個斷言、哪一筆；改壞後綠的寫「無：…」。這三欄只給人看，補寫不用重跑 |
| `also_red`、`also_red_why` | 同一個宣告還有別的案例會紅時。`also_red` 是那幾條的 id |
| `features` | `verdict = "common-only"` 時 |
| `literal_note` | 改壞多了測試裡也有的字面值時，說明為什麼不是只認這個案例 |
| `regenerate = true` | 寫在 `[[mutation]]`：改完要重生 `session-log-*.json` |

改壞要像真的程式錯誤：改條件、常數、順序，或漏一步。**不准寫「輸入等於這個案例就回錯值」**；只有這種寫法才會紅的，標不確定。

## 結果分六種

| 結果 | 條件 |
| --- | --- |
| 已證明 | 沒改壞時綠、改壞後紅在 `at`（與 `top`）；展開出來的案例，同一個宣告一起紅的跟 `also_red` 一模一樣，而且不是全部都紅 |
| 只有共同行為 | 見〈只有共同行為〉。算完成，另外列成名單給 operator |
| 只證明共同行為 | 同一個宣告展開的案例全部一起紅，或自己寫了 `scope = "common"`。**算沒完成** |
| 無效候選 | `verdict = "ineffective"`：照要守的行為改壞還是綠，而且 `probe`（在副本根目錄跑的 shell 指令）改壞前後印出來的不一樣。展開出來的先試共同的行為，會紅就是「只有共同行為」。只是候選，不在這裡移除 |
| 不確定 | `verdict = "uncertain"`：做不到像真的改壞，或名稱講的只證明得到一半，或對它要量的東西沒有斷言。`why` 寫清楚卡在哪。算完成，留給 operator |
| 未證明 | 其他全部，含基線跳過的 |

紅在準備資料、建立連線或前面別的斷言都不算，行號對不上就是沒成功。不要事後把 `at` 改成實際紅的那一行就算數：先弄清楚為什麼紅在那裡，寫進 `note`，確定那就是它要驗的才改。

## 執行程式替你做的

- 只改 `/var/tmp/nexus-inventory` 底下的副本，跑完逐位元組還原。上一次跑到一半被殺掉的，下一次開跑前先把進版控的檔換回來。用一般使用者跑測試，跟 CI 一樣：用 root 跑有幾條會紅或跳過。
- 先跑一次沒改壞的，再改壞；只跑目標測試所在的檔，`src/` 的單元測試只跑那個模組。
- TypeScript 的測試配 Rust 的改壞時，在副本裡重編執行檔。每份副本第一次約 2 分鐘。
- 每次都接在 `proofs/<批>.jsonl` 後面，綠的也留；同一個宣告裡紅的是哪幾條記在 `family.cases`。檢查會比對 git 歷史，改過、刪過或編號斷掉都不過。
- Rust 的 panic 在輔助函式或產品裡時，單獨再跑那一條、從回溯找出是測試的哪一行走進去的。`should_panic` 的測試沒 panic 時，`at` 是測試函式 `fn` 那一行。
- TypeScript 卡在輔助函式的 `vi.waitFor` 時，`at` 是測試呼叫那個輔助函式的那一行（`wait-site.setup.ts` 補的）。
- 跑過的不再跑；規格沒變、要用修好的工具重跑的，用 `--ids` 點名。舊的那一筆留著，寫 `[[note]]`。

Rust 一次只跑一份，TypeScript 預設兩份（`--jobs`）。

## 移除測試的時候

判成無效要移除的，移除前、後各跑一次同一份規格裡對到那個檔的全部改壞，比對印出來的有沒有少：

```bash
python3 tools/test-inventory/prove.py tools/test-inventory/specs/$B.toml --recheck harness/apps/harness/src/<檔>.test.ts
```

## 其他檔

| 檔 | 做什麼 |
| --- | --- |
| `lib.py`、`reporter.mjs`、`ts_tests.mjs` | 跑測試、讀名單、對回原始碼的行 |
| `baseline.py`、`freeze.py` | 產生基線與凍結名單，不用再跑；`seconds.json` 是每個測試檔的秒數 |
| `gaps.py`、`specs/gaps.toml` | 第一次基線沒跑到的 4 條：要另一種編法、參數、環境變數或平台。名單的 `run` 記著怎麼跑；`gap-4` 要在 macOS 做，步驟寫在規格檔裡 |
| `batches.py` | 產生 `batches.json`，示範與 `gaps.toml` 的不排進去 |
| `test_check.py` | 檢查腳本自己的壞樣本 |
| `unmatched.txt` | `freeze.py` 從原始碼找到、但那個平台與那組 feature 編不進來的測試；兩條都由 `gaps.py` 補進名單了 |
| `probes/` | `probe` 用到的小程式 |
| `mutants.py`、`analyze_ts.mjs`、`reach.py`、`pick.py`、`run.py`、`summarize.py`、`sample.py` | 前兩段用的機械改壞。「紅過」不等於有效，這一段不用它們；結果在 `results/`，指令看 `a366c1e86` 的這份說明 |
