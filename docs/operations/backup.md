# 備份與還原

這一頁給主機管理者。會話日誌、附件、每條對話的檔案、帳號和刪除紀錄要對得上，所以整個資料目錄一起備份，不要只挑 `sessions/`。

- `<日期>` 換成實際的值，例如 `20261228`。同一天備份第二次就用別的，例如 `20261228-2`。還原時填當初備份用的那個。
- 備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。
- 工作區和 `--patch` 檔不在資料目錄，這一頁不處理，要自己備份。

## 先準備指令

下面的步驟用 `nexus-files` 這個短指令。每次打開新的終端，先照你的部署貼一次。

1. 貼上你的部署那一段。

   用 systemd 部署：

   ```bash
   nexus-files() { sudo sh -c "$1" sh "$2"; }
   ```

   用 Docker 部署。它沿用 `nexus-agent` 這個容器的映像和掛載，所以容器可以停著，但要還在：

   ```bash
   nexus-files() {
     docker run --rm --user 0 --entrypoint sh --volumes-from nexus-agent -v /var/backups:/var/backups \
       "$(docker inspect --format '{{.Image}}' nexus-agent)" \
       -c 'test "$(stat -c %m "$2")" != / || { echo "停：$2 沒有掛 volume 或主機目錄"; exit 1; }
         sh -c "$1" sh "$2"' sh "$@"
   }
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

2. 打包，再跟原本的內容比一次。每個資料夾各做一次，只換最後一行的路徑。每次都要印 `備份好了 root 600`。

   ```bash
   nexus-files '
     stop() { echo "停：$1"; exit 1; }
     mkdir -p /var/backups; umask 077
     d=$(realpath -e "$1") && test -d "$d" || stop "沒有這個資料夾：$1"
     n=$(echo "$d" | tr / -); f="/var/backups/nexus-agent-<日期>$n.tar"
     test ! -e "$f" || stop "已經有 $f"
     find "$d" -type l | while read -r l; do
       case "$(readlink -f "$l")" in "$d"/*) ;; *) echo "注意：$l 連到 $(readlink "$l")，那裡沒有備份到" ;; esac
     done
     tar -cpf "$f.part" -C / "${d#/}" && tar -df "$f.part" -C / || stop "$f.part 沒寫完，或寫的時候內容變了"
     mv "$f.part" "$f" && stat -c "備份好了 %U %a %n" "$f" && echo "$d 共 $(tar -tf "$f" | grep -vc "/$") 個檔"
   ' /var/lib/nexus-agent
   ```

   最後一行是資料夾和檔案數。數字是 0 或少得不合理，就是路徑寫錯了。

   印 `注意` 的，是資料夾裡有連結指到外面。那裡是日誌、附件這類資料的話，也要當成一個資料夾備份，還原時一起還原。是對話裡的檔案自己帶的連結，就不用管。

   沒印 `備份好了` 就是沒有備份，不要往下做。原本的資料沒有動過。看 `停：` 後面寫什麼：

   | 看到什麼 | 怎麼做 |
   | --- | --- |
   | `已經有` | 換一個 `<日期>` 再做。那一份是以前的備份，不要刪 |
   | `沒有這個資料夾`、`沒有掛 volume` | 路徑寫錯了，改對再做 |
   | `沒寫完` | 上面一行是原因，例如 `No space left on device`，或 serve 還沒停。處理好，用 `sudo rm` 刪掉那個 `.part`，再做一次 |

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
2. 看這個日期備份過哪些資料夾。檔名裡的路徑把 `/` 寫成 `-`，例如 `-var-lib-nexus-agent` 是 `/var/lib/nexus-agent`。

   ```bash
   sudo sh -c 'ls -l /var/backups/nexus-agent-<日期>-[!0-9]*.tar'
   ```

   檔名是 `nexus-agent-home-<日期>.tar` 的，是照舊手冊做的備份，格式不一樣。照 [v0.7.0 的手冊](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md#升級與回滾)還原，不要用下面的指令。

3. 還原。上一步列出的每一個都要做一次，只換最後一行的路徑，少一個就會有對話不見。它先把現在的內容另外打包留著，確認完整了才清空，再解開備份。每次都要印 `留好了` 和 `還原好了`。

   資料夾整個不見了的，先用 `sudo mkdir -p` 建一個空的。

   ```bash
   nexus-files '
     stop() { echo "停：$1"; exit 1; }
     umask 077
     d=$(realpath -e "$1") && test -d "$d" || stop "沒有這個資料夾：$1"
     n=$(echo "$d" | tr / -); f="/var/backups/nexus-agent-<日期>$n.tar"
     k="/var/backups/nexus-agent-before-restore-$(date +%Y%m%d-%H%M%S)$n.tar"
     test -e "$f" || stop "沒有 $f"
     tar -tf "$f" >/dev/null || stop "$f 讀不完整"
     test "$(tar -tf "$f" | head -n 1)" = "${d#/}/" || stop "$f 備份的不是 $d"
     test ! -e "$k" || stop "已經有 $k，過一秒再做"
     test ! -e "$d/serve.lock" || flock -n "$d/serve.lock" true || stop "serve 還在跑"
     tar -cpf "$k.part" -C / "${d#/}" && tar -df "$k.part" -C / || stop "$k.part 沒寫完，$d 沒有動過"
     mv "$k.part" "$k" && echo "留好了 $k，共 $(tar -tf "$k" | grep -vc "/$") 個檔" || stop "$d 沒有動過"
     find "$d" -mindepth 1 -delete && tar -xpf "$f" -C / && tar -df "$f" -C / || stop "$d 只還原了一部分"
     stat -c "還原好了 %U %a %n" "$d" && echo "$d 共 $(find "$d" ! -type d | wc -l) 個檔"
   ' /var/lib/nexus-agent
   ```

   資料目錄要印 `還原好了 nexus-agent 700`，檔案數要跟備份時一樣。沒印 `還原好了`，就先不要啟動：

   - 沒印 `留好了`：現在的資料沒有動過。照 `停：` 後面寫的處理好，有 `.part` 檔就用 `sudo rm` 刪掉，再做一次。
   - 印 `只還原了一部分`：處理好上面一行寫的原因，再做一次。`No space left on device` 是空間不夠，`Device or resource busy` 是資料夾底下另外掛了磁碟，要先卸載。原本的資料在第一次印的那個 `before-restore` 檔裡，不要刪。

4. 照[備份](#備份)第 3 步啟動 serve。打開一條備份之前的對話，內容要在，送一句話要有回覆。

想換回還原之前的樣子，就再還原一次，`<日期>` 填 `before-restore-<時間>`，`<時間>` 是 `留好了` 那一行檔名裡的，例如 `before-restore-20261228-093000`。每個資料夾的時間可能差幾秒，照各自的填。確定不用再換回來之後，才刪掉 `before-restore` 檔。

## 備份單一檔案

只有把 `metrics-token` 或 `embed-credential-<id>` 放到別處的要做。都在主機上做，`<檔>` 換成完整路徑。

1. 備份。要印 `備份好了`。

   ```bash
   sudo cp -p <檔> /var/backups/<檔名>-<日期> && echo 備份好了
   ```

2. 要還原時，停掉 serve 再複製回去。要印 `還原好了`。

   ```bash
   sudo cp -p /var/backups/<檔名>-<日期> <檔> && echo 還原好了
   ```
