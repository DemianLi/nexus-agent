## TypeScript

- 測試 225 條：紅過 219，沒紅過 6。
- 改壞清單 2889 處，跑過 157 處（含試跑與抽樣）：green 67、load 20、red 69、timeout 1。
- 第一次紅的那 24 處重跑一次：跑了 24 處，沒有重現的測試 0 條。

### 可能無效

「跑得到」＝它呼叫到的函式裡的改壞，加上函式外的 10 處（算每一條都跑得到）。「沒結果可看」是跑了但載不起來、編不過、逾時或 unhandled，對這條測試什麼都沒證明。

| 測試 | 跑得到 | 改了 | 其中綠 | 沒結果可看 | 還沒改 | 註記 |
| --- | --: | --: | --: | --: | --: | --- |
| session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 展開表每一種事件、每一個欄位都還在（縮表後重生也要紅） | 48 | 48 | 29 | 19 | 0 | 讀的是已提交的展開表與事件目錄，這兩樣不在改壞範圍 |
| session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 展開表裡沒有省略不掉的缺欄位記號 | 48 | 48 | 29 | 19 | 0 | 讀的是已提交的展開表與事件目錄，這兩樣不在改壞範圍 |
| session-log-durability.test.ts › --session-log 沒給 › 預設值指到 --workspace 底下時當場拒絕，訊息講得出路徑從哪來、怎麼繞 | 48 | 48 | 29 | 19 | 0 | 守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍） |
| session-log-durability.test.ts › 日誌不落在 agent 的工作區裡 › 工作區本身也算在底下 | 48 | 48 | 29 | 19 | 0 | 守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍） |
| session-log-durability.test.ts › 日誌不落在 agent 的工作區裡 › 沒有 --workspace 時不擋——沒有圍籬就沒有「在裡面」 | 48 | 48 | 29 | 19 | 0 | 守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍） |
| session-log-durability.test.ts › 清單把落盤關掉 › --session-log 當場拒絕，那個目錄沒被建出來 | 48 | 48 | 29 | 19 | 0 | 守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍） |

### 只靠「整批亂掉」紅過（第二段抽驗優先看）

一處紅超過 56 條算整批亂掉，這種有 9 處。這樣的測試 115 條。

- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'U+D000 到 U+D7FF 的字原樣寫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'contentBlocks 是單一物件'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'contentBlocks 的 tool_call 也算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'end-seed 不重設'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 巢狀剛好在寫入上限'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是 -0：寫成 0，和 0 是同一個'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是 null'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是布林與 null，重複的併成一個'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是整數與浮點'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是極大極小的數字'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是物件：每次出現各算一個，結果配不掉'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是物件：鍵序、重複鍵、巢狀值'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 是陣列與空容器'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'id 的最短寫法平手時取偶數'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'interrupt 後的 resume 輪開著'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'model/end 不帶 modelCall：收最後一顆'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'model/end 帶 modelCall：收指到的那一顆'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'model/end 指到不存在的：兩顆都還開著'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'model/end 的 modelCall 不是數字'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'modelCall 是 null'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'output_version 不是 v1 而 content 有 tool…'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'tool_calls 在時不讀舊格式'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'tool_calls 是 null 又有舊格式'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'tool_calls 是 null、非物件的一格'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'tool_calls 是物件不是陣列'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'turn/failed 收掉的不補'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'v1 沒有 content、有 contentBlocks'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'v1 的 content 區塊補在 tool_calls 後面、不重複'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'v1 的 content 是 null、有 contentBlocks'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › 'v1 的 content 是字串：不讀 contentBlocks'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '三輪之後停在待結呼叫：正常一輪、失敗一輪、續接，各接下一輪'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '不是 UTF-8 的位元組照解碼後的字補'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '不是 ai 的訊息不算呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '不是 tool_call 的區塊不算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '不認得的 callId 的結果與沒有 callId 的結果'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '兩行同長、都有壞位元組、同一個物件 id：是兩個'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '區塊 n、m、n：只和 tool_calls 比，後面的重複照樣蓋'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '區塊同 id 不同名'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '區塊和 tool_calls 裡任何一顆相同就不補'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '原始位元組寫的代理對不接成一個字'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '只開了一輪'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '呼叫 id 是兩個連續的低位代理'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '呼叫 id 是物件，裡面有 false、小數、true、null'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '字串尾端是代理字元的前兩個原始位元組'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '巢狀很深的參數'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '工具名是數字、布林、null'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '工具名是物件與陣列'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：aborted'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：aborted＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：completed'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：completed＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：crash-repaired-before-seed'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：crash-repaired-before-seed＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：failed'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：failed＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：fork-inherited-prefix'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：fork-inherited-prefix＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：legacy-open-seed-then-repair'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：legacy-open-seed-then-repair＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：no-turns'：補完再算一次是空的（ts2078, ts2167, ts0444, ts0442, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：no-turns＋待結呼叫'：補完再算一次是空的（ts2078, ts2167, ts0444, ts0442, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：open-seed-new-turn'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：open-seed-new-turn＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：parked-then-resume'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：parked-then-resume＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：unclosed-then-start'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '形狀：unclosed-then-start＋待結呼叫'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '待結的是配掉之後才寫不出的值'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '控制字元 1f、兩個高位、兩個低位代理'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '撕裂尾巴之前的部分才算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '收了的輪之後、data 是數字的 tool/result'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '收了的輪之後、數字 callId 的 tool/result'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '收了的輪之後的事件不算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '數字 id 的 tool/call 與 tool/result 配對'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '數字與字串的 id 不相等'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '新的 model/start 之後重要同一個 id 算沒開始'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '新的 model/start 清掉上一批待結'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '正常一輪、失敗一輪、續接之後的那一輪失敗收掉'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '正常一輪、失敗一輪、續接之後的那一輪正常收掉'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '沒有 id 的不算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '沒有任何輪'：補完再算一次是空的（ts2078, ts2167, ts0444, ts0442, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '物件 id 裡的代理對字串'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '真實毫秒時間戳'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '空本文'：補完再算一次是空的（ts2078, ts2167, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '結掉再要：排到最後'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '結掉的呼叫再要一次算沒開始'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式參數是 null 與溢位數字'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式只有 tool/call'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的 additional_kwargs.tool_calls'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的 tool_calls 不是陣列'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的一格是 null：整批不算'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的名字是 null 或 false：空字串'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的名字是非字串'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '舊格式的怪項目：非物件略過、function 是字串或 0 略過、參數是數…'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '訊息沒有 type'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '記過與沒記過 tool/call 的各一句，照回覆要的順序'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '跳脫的代理對和原文是同一個 id、落單代理與控制字元、time 寫成指數'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '部分已有結果'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '重列已開始的呼叫仍算開始'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '重複的鍵取最後一個'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '重複要同一個 id：名稱換新、順序不動'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '開著的輪裡有 interrupt/raised'：補完再算一次是空的（ts1831, ts2078, ts2167, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › 'data 是 null'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › 'data 裡的超大數'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › 'seq 寫成 0.0、time 寫成指數'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › 'seq 是 -0'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '兩顆'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '單獨的代理對'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '字串裡的非法 UTF-8'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '沒有換行的尾巴'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '空本文'（ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '行尾帶 CR'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '認不得但可忽略'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '跳脫寫成的鍵與種類'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）
- session-log-vectors.test.ts › 讀盤判定向量 › '重複鍵取後面的'（ts1831, ts0456, ts0444, ts0454, ts0442, ts0459, ts0466）

### 缺口（不完整）

跑過而第 1 批沒有任何測試紅的改壞，67 處。只有碰到的這些，沒跑的不在內；裡面可能有行為沒變的等價改壞，沒逐一看。

<details><summary>清單</summary>

| 改壞 | 位置 | 改法 |
| --- | --- | --- |
| ts0020 | jsonl-session-store.ts:368 | 拿掉呼叫「this.#entries.delete(id)」 |
| ts0038 | jsonl-session-store.ts:402 | 拿掉呼叫「context.unavailable(outcome)」 |
| ts0113 | jsonl-session-store.ts:651 | 拿掉呼叫「this.#context.written(this.#header.id)」 |
| ts0165 | jsonl-session-store.ts:749 | 拿掉呼叫「failures.push(error)」 |
| ts0399 | jsonl-session-store.ts:1245 | 子條件「1」→ 恆真 |
| ts0404 | jsonl-session-store.ts:1261 | 子條件「problem === undefined」→ 恆真 |
| ts0406 | jsonl-session-store.ts:1261 | 子條件「isRecord(value)」→ 恆真 |
| ts0408 | jsonl-session-store.ts:1261 | 子條件「typeof value['type'] === 'string'」→ 恆真 |
| ts0417 | jsonl-session-store.ts:1265 | 子條件「!(options.acceptUnknownEvents === true …」→ 恆真 |
| ts0419 | jsonl-session-store.ts:1273 | 子條件「problem === undefined」→ 恆真 |
| ts0423 | jsonl-session-store.ts:1273 | 子條件「!eventLike」→ 恆假 |
| ts0424 | jsonl-session-store.ts:1273 | 子條件「!eventLike」→ 恆真 |
| ts0429 | jsonl-session-store.ts:1278 | 拿掉守衛「problem !== undefined」 |
| ts0431 | jsonl-session-store.ts:1278 | 拿掉「throw new SessionCorruptionError(id, problem)」 |
| ts0509 | jsonl-session-store.ts:1418 | 條件「attempt === 1」→ 恆真 |
| ts0518 | jsonl-session-store.ts:1452 | 條件「vanished !== undefined」→ 恆真 |
| ts0964 | jsonl-session-store.ts:2612 | 子條件「char === ':'」→ 恆假 |
| ts1060 | jsonl-session-store.ts:2798 | regex「/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\…」拿掉 ^ |
| ts1061 | jsonl-session-store.ts:2798 | regex「/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\…」拿掉 $ |
| ts1062 | jsonl-session-store.ts:2800 | regex「/^--.+--$/u」拿掉 ^ |
| ts1063 | jsonl-session-store.ts:2800 | regex「/^--.+--$/u」拿掉 $ |
| ts1094 | pair-leaf.ts:97 | 條件「call」→ 恆假 |
| ts1095 | pair-leaf.ts:97 | 條件「call」→ 恆真 |
| ts1115 | pair-leaf.ts:107 | 子條件「client.call !== undefined」→ 恆真 |
| ts1118 | pair-leaf.ts:107 | 子條件「client.writable !== undefined」→ 恆真 |
| ts1148 | pair-leaf.ts:172 | 條件「error instanceof PairConnectError」取反 |
| ts1150 | pair-leaf.ts:172 | 條件「error instanceof PairConnectError」→ 恆真 |
| ts1153 | pair-leaf.ts:174 | 條件「error instanceof Error」→ 恆真 |
| ts1156 | pair-leaf.ts:180 | 拿掉呼叫「clientReady(client)」 |
| ts1227 | session-log-budget.ts:82 | 子條件「constrained > 0」→ 恆假 |
| ts1490 | session-log-validation.ts:145 | regex「/^[0-9a-f]{64}$/u」拿掉 ^ |
| ts1491 | session-log-validation.ts:145 | regex「/^[0-9a-f]{64}$/u」拿掉 $ |
| ts1560 | session-log-validation.ts:219 | 子條件「header.isSeeded !== true」→ 恆假 |
| ts1604 | session-log-validation.ts:284 | 拿掉守衛「children.has(childId)」 |
| ts1675 | session-log-validation.ts:377 | 拿掉「throw new SessionCorruptionError(id, errorMessage(error))」 |
| ts1713 | session-filename.ts:133 | regex「/^session(?:\.v([1-9][0-9]*))?\.jsonl$/u」拿掉 ^ |
| ts1714 | session-filename.ts:133 | regex「/^session(?:\.v([1-9][0-9]*))?\.jsonl$/u」拿掉 $ |
| ts1741 | session-format.ts:92 | 子條件「!Number.isSafeInteger(current)」→ 恆假 |
| ts1744 | session-format.ts:92 | 拿掉守衛「!Number.isSafeInteger(current) \\|\\| cur…」 |
| ts1746 | session-format.ts:92 | 子條件「current < 1」→ 恆假 |
| ts1748 | session-format.ts:93 | 拿掉「throw new Error(`會話格式目錄：目前版本 ${String(current)} 不是正整數。`)」 |
| ts1749 | session-format.ts:97 | 子條件「!Number.isSafeInteger(edge.from)」→ 恆假 |
| ts1752 | session-format.ts:97 | 拿掉守衛「!Number.isSafeInteger(edge.from) \\|\\| e…」 |
| ts1754 | session-format.ts:97 | 子條件「edge.from < 1」→ 恆假 |
| ts1756 | session-format.ts:97 | 子條件「edge.to !== edge.from + 1」→ 恆假 |
| ts1759 | session-format.ts:98 | 拿掉「throw new Error( `會話格式目錄：邊 ${String(edge.from)}→${String(ed…」 |
| ts1761 | session-format.ts:102 | 拿掉守衛「byFrom.has(edge.from)」 |
| ts1763 | session-format.ts:103 | 拿掉「throw new Error(`會話格式目錄：邊 ${String(edge.from)}→${String(edg…」 |
| ts1767 | session-format.ts:108 | 拿掉守衛「!byFrom.has(from)」 |
| ts1769 | session-format.ts:109 | 拿掉「throw new Error( `會話格式目錄：缺 ${String(from)}→${String(from + …」 |
| ts1770 | session-format.ts:110 | 算術「'會話格式目錄：缺 ${String(from)}→${String(from…」：+ 換成 - |
| ts1772 | session-format.ts:115 | 條件「byFrom.size !== current - 1」→ 恆假 |
| ts1775 | session-format.ts:116 | 算術「a - b」：- 換成 + |
| ts1776 | session-format.ts:117 | 拿掉「throw new Error( `會話格式目錄：有比目前版本 ${String(current)} 新的邊（from…」 |
| ts1777 | session-format.ts:121 | 算術「a.from - b.from」：- 換成 + |
| ts1866 | session-log.ts:1747 | 拿掉「throw new TypeError(`${subject} 帶了 data.error，data.isError …」 |
| ts2027 | session-log.ts:1904 | 子條件「typeof time !== 'number'」→ 恆假 |
| ts2215 | session-log.ts:2347 | 拿掉呼叫「pending.push({ kind: 'visit', node: task.source[task.key] })」 |
| ts2263 | session-log.ts:2431 | 算術「depth + 1」：+ 換成 - |
| ts2342 | session-log.ts:2689 | 條件「!active」取反 |
| ts2416 | session-persistence.ts:163 | 拿掉呼叫「await this.#deliver()」 |
| ts2453 | session-persistence.ts:233 | 拿掉守衛「this.#timer !== undefined \\|\\| this.#pe…」 |
| ts2454 | session-persistence.ts:233 | 條件「this.#timer !== undefined \\|\\| this.#pe…」→ 恆真 |
| ts2667 | session-relationships.ts:180 | 拿掉呼叫「pendingCalls.clear()」 |
| ts2714 | session-relationships.ts:240 | 拿掉呼叫「report('request-outside-turn', `${event.type}（seq ${seq}）落在…」 |
| ts2729 | session-relationships.ts:251 | 條件「typeof modelCall === 'number' && startS…」取反 |
| ts2871 | session-relationships.ts:367 | 子條件「!synthetic」→ 恆假 |

</details>

## Rust

- 測試 101 條：紅過 95，沒紅過 6。
- 改壞清單 742 處，跑過 93 處（含試跑與抽樣）：compile 2、green 10、red 76、timeout 5。
- 第一次紅的那 13 處重跑一次：跑了 13 處，沒有重現的測試 0 條。

### 可能無效

「跑得到」＝它呼叫到的函式裡的改壞，加上函式外的 3 處（算每一條都跑得到）。「沒結果可看」是跑了但載不起來、編不過、逾時或 unhandled，對這條測試什麼都沒證明。

| 測試 | 跑得到 | 改了 | 其中綠 | 沒結果可看 | 還沒改 | 註記 |
| --- | --: | --: | --: | --: | --: | --- |
| lib.rs › pair_protocol::tests::an_integer_written_as_a_decimal_is_not_an_id | 18 | 18 | 17 | 1 | 0 |  |
| lib.rs › pair_protocol::tests::duplicate_keys_decode_to_the_last_one | 24 | 24 | 23 | 1 | 0 |  |
| lib.rs › pair_protocol::tests::invalid_frames_are_errors_or_wait_for_more | 3 | 3 | 3 | 0 | 0 |  |
| lib.rs › pair_protocol::tests::limits_and_version_match_the_vector_file | 3 | 3 | 3 | 0 | 0 |  |
| lib.rs › pair_protocol::tests::reject_codes_match_the_vector_file | 3 | 3 | 3 | 0 | 0 |  |
| pair_leaf.rs › 拒絕探針的第三個參數打錯就以_2_退出 | 4 | 4 | 3 | 1 | 0 |  |

### 只靠「整批亂掉」紅過（第二段抽驗優先看）

一處紅超過 25 條算整批亂掉，這種有 10 處。這樣的測試 11 條。

- pair.rs › a_connection_ahead_of_the_leaf_pid_waits_for_it（rs0047, rs0183, rs0228, rs0170, rs0181, rs0232, rs0155）
- pair.rs › a_frame_exactly_at_the_limit_is_taken（rs0047, rs0183, rs0228, rs0170, rs0181, rs0322, rs0232, rs0155, rs0323, rs0321）
- pair.rs › a_refused_connection_is_read_at_most_one_budget_per_step（rs0047, rs0155）
- pair.rs › refused_connections_beyond_the_cap_push_out_the_oldest（rs0047, rs0183, rs0228, rs0170, rs0181, rs0232, rs0155）
- pair.rs › register_replaces_the_whole_list（rs0047, rs0183, rs0228, rs0170, rs0181, rs0232, rs0155）
- pair.rs › the_leaf_pid_with_the_right_version_is_accepted（rs0047, rs0183, rs0228, rs0170, rs0181, rs0232, rs0155）
- pair.rs › the_same_leaf_pid_given_again_also_drops_the_connection（rs0047, rs0183, rs0228, rs0170, rs0181, rs0232, rs0155）
- pair_fds.rs › a_connection_that_cannot_be_duplicated_is_closed_and_reported（rs0155）
- pair_leaf.rs › 收下就拒絕_葉子不讀就寫_hello_每一條都讀得到_rejected（rs0047, rs0155）
- pair_leaf.rs › 組合行程沒讀_hello_就回_rejected_並關_葉子照_retry_later_判（rs0047, rs0183, rs0170, rs0155）
- pair_leaf.rs › 驗過之後組合行程關連線_葉子的呼叫收成對方不在_不重連（rs0047, rs0183, rs0228, rs0170, rs0155）

### 缺口（不完整）

跑過而第 1 批沒有任何測試紅的改壞，10 處。只有碰到的這些，沒跑的不在內；裡面可能有行為沒變的等價改壞，沒逐一看。

<details><summary>清單</summary>

| 改壞 | 位置 | 改法 |
| --- | --- | --- |
| rs0064 | pair.rs:383 | 拿掉呼叫「fds.push(pollfd(write, libc::POLLOUT))」 |
| rs0074 | pair.rs:434 | 拿掉呼叫「self.step_pending(now)」 |
| rs0096 | pair.rs:506 | 拿掉「return Err(SendError::NotRunning)」 |
| rs0137 | pair.rs:631 | 拿掉呼叫「closing.flush()」 |
| rs0171 | pair.rs:689 | 條件「self.leaf.is_some_and(\|leaf\| leaf != pid)」→ 恆假 |
| rs0298 | pair_protocol.rs:122 | 比較「const _: () = assert!(PID_WAIT.as_millis() < HELLO_TIMEOUT.…」：< 換成 <= |
| rs0302 | pair_protocol.rs:154 | 比較「const _: () = assert!(MAX_CHUNK_BYTES * 6 + ENVELOPE_BYTES …」：<= 換成 < |
| rs0303 | pair_protocol.rs:156 | 比較「const _: () = assert!(OUTBOX_PAUSE + MAX_FRAME + 4 <= OUTBO…」：<= 換成 < |
| rs0611 | session_log/scan.rs:149 | 拿掉呼叫「self.ws()」 |
| rs0659 | session_log/writer.rs:102 | 條件「!body.contains(&b'\n')」→ 恆真 |

</details>
