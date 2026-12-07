#!/usr/bin/env bash
# 不用 mapfile，macOS 內建的 bash 3.2 也能跑。
set -uo pipefail
tsv="$1"
shift
rc=0
while IFS= read -r d; do
  files=()
  while IFS=$'\t' read -r dir f || [ -n "$dir" ]; do
    [ "$dir" = "$d" ] && files+=("$f")
  done < "$tsv"
  echo "--- ${d}：${files[*]}"
  (cd "$d" && pnpm exec "$@" "${files[@]}") || rc=1
done < <(cut -f1 "$tsv" | sort -u)
exit $rc
