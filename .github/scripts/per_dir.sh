#!/usr/bin/env bash
# 用法：per_dir.sh <清單> <指令…>。清單一行是「目錄<TAB>檔」（plan_ci.py light 寫的 lint.tsv、tests.tsv）：
# 每個目錄各 `pnpm exec <指令…> <檔…>` 一次，任一目錄失敗就以 1 結束，其餘目錄照跑。不用 mapfile，macOS 內建的 bash 3.2 也能跑。
set -uo pipefail
tsv="$1"
shift
rc=0
while IFS= read -r d; do
  files=()
  while IFS=$'\t' read -r dir f; do
    [ "$dir" = "$d" ] && files+=("$f")
  done < "$tsv"
  echo "--- ${d}：${files[*]}"
  (cd "$d" && pnpm exec "$@" "${files[@]}") || rc=1
done < <(cut -f1 "$tsv" | sort -u)
exit $rc
