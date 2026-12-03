#!/usr/bin/env bash
# Gerbang promosi semanggi/develop -> semanggi/staging -> semanggi/master untuk fork T3
# (docs/GIT_WORKFLOW.md bagian 4; adaptasi dari SemanggiHub templates/child-repo/scripts/promotion-gate.sh).
# Pakai: scripts/promotion-gate.sh <cabang-sumber> <cabang-target>   (dijalankan CI pada PR)
#   target semanggi/develop : sumber harus bernama semanggi/(feature|fix|hotfix)-dev/<slug>
#   target semanggi/staging : sumber semanggi/(feature|fix|hotfix)-stg/<slug>, dan tiap commit-nya sudah ada di semanggi/develop
#   target produksi         : sumber semanggi/(feature|fix|hotfix)/<slug>, dan tiap commit-nya sudah ada di semanggi/staging
# "Sudah ada" = SHA asal (baris "(cherry picked from commit X)" dari `git cherry-pick -x`) ada di cabang
# tahap sebelumnya, atau patch-nya setara (git cherry). Merge commit diabaikan. Butuh riwayat penuh dan origin/*.
# Mencetak EXIT=<n> di baris terakhir.
set -uo pipefail
src="${1:?usage: promotion-gate.sh <sumber> <target>}"; tgt="${2:?usage: promotion-gate.sh <sumber> <target>}"
PROD="${PROD_BRANCH:-semanggi/master}"; rc=0
fail() { echo "GAGAL: $*" >&2; rc=1; }

case "$tgt" in
  semanggi/develop)  pat='^semanggi/(feature|fix|hotfix)-dev/.+'; prev="" ;;
  semanggi/staging)  pat='^semanggi/(feature|fix|hotfix)-stg/.+'; prev="semanggi/develop" ;;
  "$PROD")           pat='^semanggi/(feature|fix|hotfix)/.+';     prev="semanggi/staging" ;;
  *) echo "target '$tgt' bukan cabang environment; tidak ada gerbang."; echo "EXIT=0"; exit 0 ;;
esac
[[ "$src" =~ $pat ]] || fail "sumber '$src' tidak sesuai penamaan untuk target '$tgt' (pola: $pat)"

if [ -n "$prev" ] && [ "$rc" -eq 0 ]; then
  git rev-parse -q --verify "origin/$prev" >/dev/null || { fail "origin/$prev tidak ada; fetch dulu"; prev=""; }
fi
if [ -n "$prev" ] && [ "$rc" -eq 0 ]; then
  # commit di sumber yang belum ada di target, yang patch-nya setara dengan commit di cabang sebelumnya
  eq="$(git cherry "origin/$prev" HEAD "origin/$tgt" 2>/dev/null | sed -n 's/^- //p')"
  for c in $(git rev-list --no-merges --reverse "origin/$tgt..HEAD"); do
    grep -qx "$c" <<<"$eq" && continue
    ok=0
    for x in $c $(git log -1 --format=%B "$c" | sed -nE 's/^\(cherry picked from commit ([0-9a-f]{7,40})\)$/\1/p'); do
      if git cat-file -e "$x^{commit}" 2>/dev/null && git merge-base --is-ancestor "$x" "origin/$prev" 2>/dev/null; then ok=1; break; fi
      if [ -n "$(git log "origin/$prev" -1 --format=%H -F --grep="(cherry picked from commit $x" 2>/dev/null)" ]; then ok=1; break; fi
    done
    [ "$ok" -eq 1 ] || fail "commit $(git log -1 --format='%h %s' "$c") belum ada di $prev (promosikan ke $prev dulu; cherry-pick pakai -x)"
  done
fi
[ "$rc" -eq 0 ] && echo "gerbang promosi lulus: $src -> $tgt"
echo "EXIT=$rc"; exit "$rc"
