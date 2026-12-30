# 備份與還原

這一頁給主機管理者。會話日誌、附件、每條對話的檔案、帳號和刪除紀錄要對得上，所以整個資料目錄一起備份，不要只挑 `sessions/`。

- `<日期>` 換成實際的值，例如 `20261228`。同一天備份第二次就用別的，例如 `20261228-2`。還原時填當初備份用的那個。
- 備份裡有密碼雜湊、API key 和對話內容，不要放到別人讀得到的地方。
- `turn-stats.sqlite` 是統計用的表，會跟著一起備份。它有對話內容的副本，最多跟 `sessions/` 差不多大。還原後會自己跟日誌對一次，少了也會重建。
- 工作區和 `--patch` 檔不在資料目錄，這一頁不處理，要自己備份。
- 用 systemd 部署而資料目錄不是 `/var/lib/nexus-agent` 的，指令裡 `serve.lock` 的路徑也要換成你的，不然看不出 serve 還在跑。

## 先準備指令

下面的步驟用 `nexus-files` 這個短指令。每次打開新的終端，先照你的部署貼一次。

1. 貼上你的部署那一段。

   用 systemd 部署：

   ```bash
   nexus-files() (
     test $# = 2 || { echo "停：只能填一個路徑。路徑裡有空白時，前後要加引號"; exit 1; }
     sudo sh -c "$1" sh "$2"
   )
   ```

   用 Docker 部署。它從 `nexus-agent` 這個容器讀映像和掛載，所以容器要停著，而且還沒移除：

   ```bash
   nexus-files() (
     stop() { echo "停：$1"; exit 1; }
     test $# = 2 || stop "只能填一個路徑。路徑裡有空白時，前後要加引號"
     i=$(docker container inspect --format '{{.Image}}' nexus-agent) || stop "沒有 nexus-agent 這個容器"
     test "$(docker container inspect --format '{{.State.Running}}' nexus-agent)" = false || stop "serve 還在跑"
     ! docker container inspect nexus-files >/dev/null 2>&1 || stop "上一次的指令還在跑，等它結束再做"
     p=${2%"${2##*[!/]}"} s='' t=''
     while IFS='|' read -r m v; do
       case "$p/" in "$m"/*) test ${#m} -gt ${#t} && t=$m s=$v ;; esac
       case "$m" in "$p"/*) echo "注意：$m 是另外掛的，這一次不包含它，要自己再做一次" ;; esac
     done < <(docker container inspect --format '{{range .Mounts}}{{.Destination}}|{{or .Name .Source}}{{println}}{{end}}' nexus-agent)
     test -n "$t" || stop "$2 沒有掛 volume 或主機目錄"
     docker run --rm --init --name nexus-files --user 0 --entrypoint sh \
       -v "$s:$t" -v /var/backups:/var/backups "$i" \
       -c 'test "$(stat -c %m "$(realpath "$2")")" != / || { echo "停：$2 沒有掛 volume 或主機目錄"; exit 1; }
         exec sh -c "$1" sh "$2"' sh "$1" "$2"
   )
   ```

   容器已經移除的，用原本的 `docker run` 指令再建一個，把 `docker run -d` 換成 `docker create`，它不會啟動。

2. 列出要備份的資料夾。資料目錄 `/var/lib/nexus-agent` 一定要。用設定把日誌、刪掉的對話或其他資料夾搬到別處的，那些也要，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。Docker 寫容器裡的路徑。

那張表裡的 `metrics-token` 和 `embed-credential-<id>` 是單一檔案，照[備份單一檔案](#備份單一檔案)做。

## 備份

1. 停掉 serve。

   systemd 部署，要印 `沒有 serve`：

   ```bash
   sudo systemctl stop nexus-agent
   sudo -u nexus-agent flock -n /var/lib/nexus-agent/serve.lock true && echo 沒有 serve
   ```

   Docker 部署：

   ```bash
   docker stop -t 45 nexus-agent
   ```

2. 打包，再跟原本的內容比一次。每個資料夾各做一次，只換最後一行引號裡的路徑。每次都要印 `備份好了 root 600`。

   ```bash
   nexus-files '
     stop() { echo "停：$1"; exit 1; }
     export LC_ALL=C; mkdir -p /var/backups; umask 077
     d=$(realpath -e "$1") && test -d "$d" || stop "沒有這個資料夾：$1"
     n=$(echo "$d" | tr / -); f="/var/backups/nexus-agent-<日期>$n.tar"
     test ! -e "$f" || stop "已經有 $f"
     m=$(while read -r _ _ _ _ x _; do case "$x" in "$(printf %s "$d" | sed "s/ /\\\\040/g")"/*) echo "$x" ;; esac; done < /proc/self/mountinfo)
     test -z "$m" || stop "$d 底下另外掛了 $(echo $m)，資料沒有動過"
     test -z "$(find "$d" -samefile /var/backups/.)" || stop "/var/backups 在 $d 裡面，要先搬到外面"
     l=/var/lib/nexus-agent/serve.lock; test ! -e "$l" || flock -n "$l" true || stop "serve 還在跑"
     c=$(find "$d" ! -type d ! -type s -printf x | wc -c); test "$c" -gt 0 || stop "$d 裡面沒有檔案"
     find "$d" -type l | while read -r l; do
       case "$(readlink -f "$l")" in "$d"/*) ;; *) echo "注意：$l 連到 $(readlink "$l")，那裡沒有備份到" ;; esac
     done
     tar -cpf "$f.part" -C / "${d#/}" && tar -df "$f.part" -C / || stop "$f.part 沒寫完，或寫的時候內容變了"
     mv "$f.part" "$f" && stat -c "備份好了 %U %a %n" "$f" && echo "$d 共 $c 個檔"
   ' "/var/lib/nexus-agent"
   ```

   最後一行是資料夾和檔案數。

   印 `注意` 的有兩種。`是另外掛的`，那個路徑也要當成一個資料夾備份，還原時一起還原；它是單一檔案的話，照[備份單一檔案](#備份單一檔案)做。`連到` 是資料夾裡有連結指到外面：那裡是日誌、附件這類資料的話，也要備份和還原；是對話裡的檔案自己帶的連結，就不用管。

   沒印 `備份好了` 就是沒有備份，不要往下做。原本的資料沒有動過。看 `停：` 後面寫什麼：

   | 看到什麼 | 怎麼做 |
   | --- | --- |
   | `已經有` | 換一個 `<日期>` 再做。那一份是以前的備份，不要刪 |
   | `沒有這個資料夾`、`沒有掛 volume` | 路徑寫錯了，改對再做 |
   | `裡面沒有檔案` | 路徑寫錯了，或磁碟沒掛上。本來就是空的，就不用備份，還原時也跳過它 |
   | `底下另外掛了` | 照[底下另外掛了磁碟](#底下另外掛了磁碟)做 |
   | `/var/backups 在 … 裡面` | 把 `/var/backups` 換到這個資料夾以外的地方，不然還原時會連備份一起清空 |
   | `serve 還在跑` | 照第 1 步停掉 |
   | `沒寫完` | 上面一行是原因，例如 `No space left on device`。處理好，用 `sudo rm` 刪掉那個 `.part`，再做一次 |

   現在處理不了的，刪掉 `.part`，照第 3 步啟動原本的版本，改天再做。

3. 啟動 serve。

   systemd 部署：

   ```bash
   sudo systemctl start nexus-agent
   ```

   Docker 部署：

   ```bash
   docker start nexus-agent
   ```

## 還原

**備份之後新寫的對話、帳號和設定都會換回舊的。** 只想救回刪掉的對話，照[復原刪掉的對話](session-log.md#復原刪掉的對話)。程式要跟備份時同一版，不同版的照[退回舊版](upgrade.md#退回舊版)。

1. 照[備份](#備份)第 1 步停掉 serve。
2. 看這個日期備份過哪些資料夾。每一行是備份檔和它的資料夾。

   ```bash
   sudo sh -c 'export LC_ALL=C; for f in /var/backups/nexus-agent-<日期>-*.tar; do
     test -e "$f" || { echo "停：沒有這個日期的備份"; exit 1; }
     echo "$f  /$(tar --quoting-style=literal -tf "$f" | head -n 1)"; done'
   ```

   同一天備份過好幾次的，會連別次的一起列出來。檔名在 `<日期>` 後面多了 `-2` 這類編號的是別次的，不用還原。

   檔名是 `nexus-agent-home-<日期>.tar` 的，是照舊手冊做的備份，格式不一樣。照 [v0.7.0 的手冊](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md#升級與回滾)還原，不要用下面的指令。

3. 還原。上一步列出的每一個都要做一次，只換最後一行引號裡的路徑，少一個就會有對話不見。它先把現在的內容另外打包留著，確認完整了才清空，再解開備份。每次都要印 `留好了` 和 `還原好了`。

   資料夾整個不見了的，先用 `sudo mkdir -p` 建一個空的。

   ```bash
   nexus-files '
     stop() { echo "停：$1"; exit 1; }
     export LC_ALL=C; umask 077
     d=$(realpath -e "$1") && test -d "$d" || stop "沒有這個資料夾：$1"
     n=$(echo "$d" | tr / -); f="/var/backups/nexus-agent-<日期>$n.tar"
     k="/var/backups/nexus-agent-before-restore-$(date +%Y%m%d-%H%M%S)$n.tar"
     test -e "$f" || stop "沒有 $f"
     tar -tRf "$f" | tail -n 1 | grep -q "Block of NULs" && tar -tf "$f" >/dev/null || stop "$f 不完整，不能拿來還原"
     test "$(tar --quoting-style=literal -tf "$f" | head -n 1)" = "${d#/}/" || stop "$f 備份的不是 $d"
     test ! -e "$k" || stop "已經有 $k，過一秒再做"
     m=$(while read -r _ _ _ _ x _; do case "$x" in "$(printf %s "$d" | sed "s/ /\\\\040/g")"/*) echo "$x" ;; esac; done < /proc/self/mountinfo)
     test -z "$m" || stop "$d 底下另外掛了 $(echo $m)，資料沒有動過"
     test -z "$(find "$d" -samefile /var/backups/.)" || stop "/var/backups 在 $d 裡面，要先搬到外面"
     l=/var/lib/nexus-agent/serve.lock; test ! -e "$l" || flock -n "$l" true || stop "serve 還在跑"
     c=$(find "$d" ! -type d ! -type s -printf x | wc -c)
     tar -cpf "$k.part" -C / "${d#/}" && tar -df "$k.part" -C / || stop "$k.part 沒寫完，$d 沒有動過"
     mv "$k.part" "$k" && echo "留好了 $k，共 $c 個檔" || stop "$d 沒有動過"
     find "$d" -mindepth 1 -delete && tar -xpf "$f" -C / && tar -df "$f" -C / || stop "$d 只還原了一部分"
     stat -c "還原好了 %U %a %n" "$d" && echo "$d 共 $(find "$d" ! -type d -printf x | wc -c) 個檔"
   ' "/var/lib/nexus-agent"
   ```

   資料目錄要印 `還原好了 nexus-agent 700`，檔案數要跟備份時一樣。沒印 `還原好了`，就先不要啟動：

   - 沒印 `留好了`：現在的資料沒有動過。照 `停：` 後面寫的處理好，有 `.part` 檔就用 `sudo rm` 刪掉，再做一次。印 `不完整` 的那一份壞了，換一份備份。
   - 印了 `留好了`，後來印 `只還原了一部分`，或中途被你按 Ctrl-C 停掉：處理好上面一行寫的原因，再做一次。原本的資料在第一次印的那個 `before-restore` 檔裡，不要刪。

4. 照[備份](#備份)第 3 步啟動 serve。打開一條備份之前的對話，內容要在，送一句話要有回覆。

想換回還原之前的樣子，就再還原一次，`<日期>` 填 `before-restore-<時間>`，`<時間>` 是 `留好了` 那一行檔名裡的，例如 `before-restore-20261228-093000`。每個資料夾的時間可能差幾秒，照各自的填。確定不用再換回來之後，才刪掉 `before-restore` 檔。

## 底下另外掛了磁碟

要備份的資料夾底下，有一部分是另一顆磁碟或另一個掛載時，掛載的那個路徑要自己當成一個資料夾，各做一次備份、各做一次還原。

用 Docker 部署的不用多做什麼：指令每次只碰一個掛載，照 `注意` 列出的路徑再做一次就好。印 `停：… 底下另外掛了` 的，是掛進容器的主機目錄底下還有別的磁碟，照下面在主機上卸載。訊息列的是容器裡的路徑，`<掛載點>` 要換成它在主機上的路徑。

用 systemd 部署的，備份和還原都照這個順序。`<掛載點>` 換成訊息列出的路徑：

1. 停掉 serve，先對 `<掛載點>` 做一次。
2. 卸載它，再對外面那個資料夾做一次。

   ```bash
   sudo umount <掛載點>
   ```

3. 掛回去，再啟動 serve。沒掛回去就啟動，會看不到那裡的資料。

   ```bash
   sudo mount <掛載點>
   ```

   不是寫在 `/etc/fstab` 的，用原本掛載它的方式掛回去。用 `findmnt <掛載點>` 確認有掛上。

## 備份單一檔案

只有把 `metrics-token` 或 `embed-credential-<id>` 放到別處，或另外掛了單一檔案進容器的要做。都在主機上做，`<檔>` 換成主機上的完整路徑。

1. 備份。要印 `備份好了`。印 `已經有` 的，換一個 `<日期>` 再做。

   ```bash
   sudo sh -c 'test ! -e "$2" || { echo "停：已經有 $2"; exit 1; }
     mkdir -p /var/backups; cp -p "$1" "$2.part" && cmp "$1" "$2.part" && mv "$2.part" "$2" && echo "備份好了 $2"' \
     sh "<檔>" "/var/backups/<檔名>-<日期>"
   ```

2. 要還原時，停掉 serve，先換一個 `<日期>` 照第 1 步把現在的也留一份，再複製回去。要印 `還原好了`。

   ```bash
   sudo cp -p "/var/backups/<檔名>-<日期>" "<檔>" && echo 還原好了
   ```
