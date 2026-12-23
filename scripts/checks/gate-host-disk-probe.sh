#!/usr/bin/env bash
# The remote half of CHECK gate-host-disk (docs/CHECKS.md): run on a gate host over ssh as
#   bash -s -- <warn KiB> <dir>...
# Prints "free_kb <n> size_kb <n>" for / (df -Pk: Available, 1024-blocks). Only when free is under <warn KiB> does it
# read the consumers, one "use <KiB> <label>" line each:
#   - docker images summed by compose project (the image's com.docker.compose.project label), else by repository
#     (shared layers count once per image, as docker image inspect reports them), and the build cache;
#   - each <dir> that exists (~/ is this host's home), du -xsk at idle I/O priority.
# A docker that is installed but cannot be read prints "note docker unreadable"; one not installed prints nothing.
# No reading of / exits 3 with nothing printed. GATE_DISK_DOCKER names the docker command (the tests' fake hosts).
set -u
warn_kb=${1-}
shift || true
[[ "$warn_kb" =~ ^[0-9]{1,15}$ ]] || exit 3
read -r size avail < <(df -Pk / 2>/dev/null | awk 'NR == 2 { print $2, $4 }')
[[ "${size-}" =~ ^[0-9]{1,15}$ && "${avail-}" =~ ^[0-9]{1,15}$ ]] || exit 3
echo "free_kb $avail size_kb $size"
[ "$avail" -lt "$warn_kb" ] || exit 0

low() { # bounded, and at idle I/O priority where ionice exists
  if command -v ionice >/dev/null 2>&1; then timeout 90 nice -n 15 ionice -c3 "$@"; else timeout 90 nice -n 15 "$@"; fi
}

dk=${GATE_DISK_DOCKER:-docker}
if command -v "$dk" >/dev/null 2>&1; then
  # Sizes come from `image ls` (unpacked, as docker system df counts them): under the containerd snapshotter
  # `image inspect`'s .Size is the compressed content (measured 2026-12-22: 222 MB against 885 MB). An image listed
  # under several tags counts once. `inspect` supplies only the compose project label.
  if timeout 30 "$dk" info >/dev/null 2>&1 && ls=$(timeout 30 "$dk" image ls --no-trunc --format '{{.ID}}|{{.Repository}}|{{.Size}}' 2>/dev/null); then
    ids=$(cut -d'|' -f1 <<<"$ls" | grep -E '^sha256:[0-9a-f]{64}$' | sort -u)
    labels=""
    # shellcheck disable=SC2086 # image ids are hex digests, one word each
    [ -z "$ids" ] || labels=$(timeout 60 "$dk" image inspect --format '{{.Id}}|{{index .Config.Labels "com.docker.compose.project"}}' $ids 2>/dev/null)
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
    timeout 30 "$dk" system df --format '{{.Type}}|{{.Size}}' 2>/dev/null | awk -F'|' "$sizes"'
      $1 == "Build Cache" { b = bytes($2); if (b >= 1024) printf "use %d docker build cache\n", b / 1024 }'
  else
    echo "note docker unreadable"
  fi
fi

for d in "$@"; do
  p=$d
  [[ "$p" == "~/"* ]] && p="$HOME/${p#\~/}"
  [ -d "$p" ] || continue
  kb=$(low du -xsk "$p" 2>/dev/null | awk 'NR == 1 { print $1 }')
  [[ "$kb" =~ ^[0-9]{1,15}$ ]] && echo "use $kb $d"
done
exit 0
