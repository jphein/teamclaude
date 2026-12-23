#!/usr/bin/env bash
# The remote half of CHECK gate-host-disk (docs/CHECKS.md): run on a gate host over ssh as
#   bash -s -- <warn KiB> <dir>...
# Prints "free_kb <n> size_kb <n>" for / (df -Pk: Available, 1024-blocks). Only when free is under <warn KiB> does it
# read the consumers, one "use <KiB> <label>" line each:
#   - docker images summed by compose project (the image's com.docker.compose.project label), else by repository
#     (shared layers count once per image, as docker image inspect reports them), and the build cache;
#   - each <dir> that exists (~/ is this host's home), du -xsk at idle I/O priority.
# A docker that is installed but cannot be read prints "note docker unreadable"; one not installed prints nothing. A
# host without ionice prints "note no idle io priority" and reads at nice 15 only. Every read here is bounded (timeout
# with a KILL after 5 s); the whole probe is bounded on the host by the check's remote command (timeout -k 10 240).
# Idle I/O priority applies to the docker CLIENT; the work the running docker daemon does for it (image ls, system
# df) runs at the daemon's own priority, which this probe cannot lower.
# The last line is always "end": an answer without it was cut off, and the check reads it as UNREAD.
# No whole, clean reading of / exits 3 with nothing printed: df must exit 0 and print exactly its header and one
# six-field record mounted on /. GATE_DISK_DOCKER and GATE_DISK_IONICE name those commands (the tests' fake hosts).
set -u
warn_kb=${1-}
shift || true
[[ "$warn_kb" =~ ^[0-9]{1,15}$ ]] || exit 3
dfo=$(LC_ALL=C timeout -k 5 30 df -Pk / 2>/dev/null) || exit 3
{ IFS= read -r hdr && IFS= read -r rec && ! IFS= read -r _; } <<<"$dfo" || exit 3
[[ "$hdr" =~ ^Filesystem\ +1024-blocks\ +Used\ +Available\ +Capacity\ +Mounted\ on$ ]] || exit 3
read -r -a f <<<"$rec"
[ ${#f[@]} = 6 ] && [ "${f[5]}" = / ] && [[ "${f[1]}" =~ ^[0-9]{1,15}$ && "${f[2]}" =~ ^[0-9]{1,15}$ && "${f[3]}" =~ ^[0-9]{1,15}$ ]] \
  || exit 3
size=${f[1]} avail=${f[3]}
echo "free_kb $avail size_kb $size"
[ "$avail" -lt "$warn_kb" ] || { echo end; exit 0; }

ion=${GATE_DISK_IONICE:-ionice}
if command -v "$ion" >/dev/null 2>&1; then
  low() { local t=$1; shift; timeout -k 5 "$t" nice -n 15 "$ion" -c3 "$@"; }   # <secs> cmd...: bounded, idle I/O
else
  echo "note no idle io priority"
  low() { local t=$1; shift; timeout -k 5 "$t" nice -n 15 "$@"; }
fi

dk=${GATE_DISK_DOCKER:-docker}
if command -v "$dk" >/dev/null 2>&1; then
  # Sizes come from `image ls` (unpacked, as docker system df counts them): under the containerd snapshotter
  # `image inspect`'s .Size is the compressed content (measured 2026-12-22: 222 MB against 885 MB). An image listed
  # under several tags counts once. `inspect` supplies only the compose project label.
  if low 30 "$dk" info >/dev/null 2>&1 && ls=$(low 30 "$dk" image ls --no-trunc --format '{{.ID}}|{{.Repository}}|{{.Size}}' 2>/dev/null); then
    ids=$(cut -d'|' -f1 <<<"$ls" | grep -E '^sha256:[0-9a-f]{64}$' | sort -u)
    labels=""
    # shellcheck disable=SC2086 # image ids are hex digests, one word each
    [ -z "$ids" ] || labels=$(low 60 "$dk" image inspect --format '{{.Id}}|{{index .Config.Labels "com.docker.compose.project"}}' $ids 2>/dev/null)
    sizes='function bytes(v,  n, u, m) {
      n = v; sub(/[A-Za-z]+$/, "", n); u = v; sub(/^[0-9.]+/, "", u)
      m = (u == "B") ? 1 : (u == "kB" || u == "KB") ? 1e3 : (u == "MB") ? 1e6 : (u == "GB") ? 1e9 : (u == "TB") ? 1e12 : 0
      return (n ~ /^[0-9]+(\.[0-9]+)?$/ && m > 0) ? n * m : -1
    }'
    { sed 's/^/L|/' <<<"$labels"; sed 's/^/I|/' <<<"$ls"; } | awk -F'|' "$sizes"'
      $1 == "L" { proj[$2] = ($3 == "<no value>") ? "" : $3; next }   # the template prints <no value> for no label
      $1 == "I" && $2 ~ /^sha256:[0-9a-f]+$/ && !seen[$2]++ {
        b = bytes($4); if (b < 0) next
        if (proj[$2] != "") key = "docker compose:" proj[$2]
        else if ($3 != "" && $3 != "<none>") key = "docker image:" $3
        else key = "docker image:untagged"
        kb[key] += b / 1024
      }
      END { for (k in kb) if (kb[k] >= 1) printf "use %d %s\n", kb[k], k }'
    low 30 "$dk" system df --format '{{.Type}}|{{.Size}}' 2>/dev/null | awk -F'|' "$sizes"'
      $1 == "Build Cache" { b = bytes($2); if (b >= 1024) printf "use %d docker build cache\n", b / 1024 }'
  else
    echo "note docker unreadable"
  fi
fi

for d in "$@"; do
  p=$d
  [[ "$p" == "~/"* ]] && p="$HOME/${p#\~/}"
  [ -d "$p" ] || continue
  kb=$(low 90 du -xsk "$p" 2>/dev/null | awk 'NR == 1 { print $1 }')
  [[ "$kb" =~ ^[0-9]{1,15}$ ]] && echo "use $kb $d"
done
echo end
exit 0
