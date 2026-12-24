#!/usr/bin/env bash
# The remote half of CHECK gate-host-disk (docs/CHECKS.md): run on a gate host over ssh as
#   bash -s -- <warn KiB> <dir>...
# Prints "free_kb <n> size_kb <n>" for / (df -Pk: Available, 1024-blocks). Only when free is under <warn KiB> does it
# read the consumers, one "use <KiB> <label>" line each:
#   - docker images summed by compose project (the image's com.docker.compose.project label), every other image
#     (no project, untagged) summed as "docker images (other)": the check's line is public, so no image repository,
#     registry or tag is ever read or printed (shared layers count once per image, as docker image inspect reports
#     them), and the build cache;
#   - each <dir> that exists (~/ is this host's home), du -xsk at idle I/O priority; a du that fails or times out
#     prints no size, and so does an answer that is not exactly one terminated record for that dir; either prints
#     "note dir unreadable" once.
# A docker that is installed but cannot be read prints "note docker unreadable", and so does one read only in part (a
# later read failing or answering outside its shape, xreview #212 r2): the use lines it did read still print. One not
# installed prints nothing. A
# host without ionice prints "note no idle io priority" and reads at nice 15 only. Every read here is bounded (timeout
# with a KILL after 5 s); the whole probe is bounded on the host by the check's remote command (timeout -k 10 240).
# Idle I/O priority applies to the docker CLIENT; the work the running docker daemon does for it (image ls, system
# df) runs at the daemon's own priority, which this probe cannot lower.
# The last line is always "end": an answer without it was cut off, and the check reads it as UNREAD.
# No whole, clean reading of / exits 3 with nothing printed: df must exit 0 and print exactly its header and one
# six-field record mounted on / that can be true (Capacity N%, a size, Used and Available within it). Every capture
# turns a NUL into a visible \001 before bash reads it (bash drops NULs, so 5<NUL>8720256 would read as 58720256) and
# keeps its trailing lines (a command substitution strips them). GATE_DISK_DOCKER and GATE_DISK_IONICE name those
# commands (the tests' fake hosts).
set -uo pipefail
warn_kb=${1-}
shift || true
[[ "$warn_kb" =~ ^[0-9]{1,15}$ ]] || exit 3
dfo=$(LC_ALL=C timeout -k 5 30 df -Pk / 2>/dev/null | tr '\000' '\001'; r=$?; printf x; exit "$r") || exit 3
dfo=${dfo%x}
# exactly two lines, each terminated, and no NUL anywhere (xreview #212 r3: a read's status alone let an unterminated
# third line through, and a NUL in the device field was never looked at)
{ IFS= read -r hdr && IFS= read -r rec; } < <(printf '%s' "$dfo") || exit 3
[ "$dfo" = "$hdr"$'\n'"$rec"$'\n' ] && [[ "$dfo" != *$'\001'* ]] || exit 3
[[ "$hdr" =~ ^Filesystem\ +1024-blocks\ +Used\ +Available\ +Capacity\ +Mounted\ on$ ]] || exit 3
read -r -a f <<<"$rec"
# Available may be negative: root's writes into the reserved blocks (xreview #212 r5); that disk has 0 free
[ ${#f[@]} = 6 ] && [ "${f[5]}" = / ] && [[ "${f[1]}" =~ ^[0-9]{1,15}$ && "${f[2]}" =~ ^[0-9]{1,15}$ && "${f[3]}" =~ ^-?[0-9]{1,15}$ ]] \
  && [[ "${f[4]}" =~ ^[0-9]{1,3}%$ ]] || exit 3
size=$((10#${f[1]})) used=$((10#${f[2]})) avail=$((10#${f[3]#-}))   # decimal, a leading zero too (r6)
[[ "${f[3]}" == -* ]] && avail=0
# Used and Available together fit the size (reserved blocks are the rest); a record overrunning it is not true
[ "$size" -gt 0 ] && [ "$((used + avail))" -le "$size" ] || exit 3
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
  # under several tags counts once. `inspect` supplies only the compose project label. The repository is not asked for
  # (its field is left empty): a private registry's name must never reach the public line.
  if low 30 "$dk" info >/dev/null 2>&1 \
     && ls=$(low 30 "$dk" image ls --no-trunc --format '{{.ID}}||{{.Size}}' 2>/dev/null | tr '\000' '\001'; r=$?; printf x; exit "$r"); then
    ls=${ls%x}   # every docker capture keeps its tail (the x guard), so a blank record anywhere is seen
    ids=$(cut -d'|' -f1 <<<"$ls" | grep -E '^sha256:[0-9a-f]{64}$' | sort -u)
    labels="" bad=0
    # shellcheck disable=SC2086 # image ids are hex digests, one word each
    # Labels through index, never .Config.Labels: docker 29 reads .Config as a map with missingkey=error, so that
    # fails for every image without labels (measured 12-23: 21 of 27 images on one gate host, exit 1). The label comes
    # as JSON, last on its line (nothing without Labels, null without the compose label, else a one-line string), so a
    # label holding the protocol's | or a newline cannot split the record (xreview #212 r10).
    [ -z "$ids" ] || labels=$(low 60 "$dk" image inspect --format '{{.Id}}|{{with index .Config "Labels"}}{{json (index . "com.docker.compose.project")}}{{end}}' $ids 2>/dev/null | tr '\000' '\001'; r=$?; printf x; exit "$r") || bad=1
    labels=${labels%x}
    sdf=$(low 30 "$dk" system df --format '{{.Type}}|{{.Size}}' 2>/dev/null | tr '\000' '\001'; r=$?; printf x; exit "$r") || bad=1
    sdf=${sdf%x}
    for c in "$ls" "$labels" "$sdf"; do [ -z "$c" ] || [[ "$c" == *$'\n' ]] || bad=1; done   # each answer terminated
    sizes='function bytes(v,  n, u, m) {
      n = v; sub(/[A-Za-z]+$/, "", n); u = v; sub(/^[0-9.]+/, "", u)
      m = (u == "B") ? 1 : (u == "kB" || u == "KB") ? 1e3 : (u == "MB") ? 1e6 : (u == "GB") ? 1e9 : (u == "TB") ? 1e12 : 0
      return (n ~ /^[0-9]+(\.[0-9]+)?$/ && m > 0) ? n * m : -1
    }'
    # Every line of every answer must parse: an image inspect did not answer for, a size that is not one, a system df
    # without its Build Cache row, a blank record, or any other line makes the read partial ("note docker unreadable").
    # An empty answer (no images) is fed as nothing. Labels are made safe here: characters outside the line protocol's
    # set become _, and a label is at most 100 characters, so docker metadata never unreads a valid free-space reading.
    { printf '%s' "$labels" | sed 's/^/L|/'; printf '%s' "$ls" | sed 's/^/I|/'; printf '%s' "$sdf" | sed 's/^/S|/'; } \
      | awk -F'|' -v bad="$bad" "$sizes"'
      function digest(s) { return s ~ /^sha256:[0-9a-f]+$/ && length(s) == 71 }
      function safe(s) { gsub(/[^A-Za-z0-9 ._\/~:@+-]/, "_", s); return substr(s, 1, 100) }
      $1 == "L" { if (NF < 3 || !digest($2)) { bad = 1; next }
                  v = $0; sub(/^L[|][^|]*[|]/, "", v)   # the label is the rest of the line: it may hold a |
                  if (v == "" || v == "null") { proj[$2] = ""; next }
                  # one whole JSON string: plain characters and the escapes JSON defines (r11: "a"junk", "a\qb")
                  if (v !~ /^"([^"\\[:cntrl:]]|\\["\\\/bfnrt]|\\u[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F])*"$/) { bad = 1; next }
                  v = substr(v, 2, length(v) - 2); gsub(/\\u[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]|\\./, "_", v)
                  proj[$2] = v; next }   # a JSON escape is one character outside the set: one _
      $1 == "I" { if (NF != 4 || !digest($2)) { bad = 1; next }
                  if (!($2 in proj)) bad = 1   # inspect did not answer for it: its project is unknown
                  if ($4 == "N/A") next         # docker knows no size for it
                  b = bytes($4); if (b < 0) { bad = 1; next }   # every row is checked, a repeated one too
                  if (seen[$2]++) next          # an image listed under several tags counts once
                  # a compose project by its name; anything else under one fixed label, never its repository
                  key = (proj[$2] != "") ? safe("docker compose:" proj[$2]) : "docker images (other)"
                  kb[key] += b / 1024; next }
      $1 == "S" && NF == 3 { b = bytes($3)   # every row: a known type with a size (xreview #212 r5)
                  if (b < 0 || b >= 1024e12 || $2 !~ /^(Images|Containers|Local Volumes|Build Cache)$/) { bad = 1; next }
                  if ($2 == "Build Cache") { cache = 1; kb["docker build cache"] += b / 1024 }
                  next }
      { bad = 1 }
      END { if (!cache) bad = 1
            for (k in kb) tot += kb[k]   # the bound is on the total (r6): 1 PB (1e12 KB), no disk here holds it
            if (tot >= 1e12) bad = 1; else for (k in kb) if (kb[k] >= 1) printf "use %.0f %s\n", kb[k], k   # %.0f: no int cap
            if (bad) print "note docker unreadable" }'
  else
    echo "note docker unreadable"
  fi
fi

du_rec=$'^([0-9]{1,15})\t([^\n\001]*)\n$'
# absent <path>: the path is confirmed not there: walking up, the first parent that is a dir we may enter does not
# hold the next part. A parent we may not enter (or a path that is there but no dir) is not confirmed absent.
absent() {
  local a=$1 up
  while [[ "$a" == */ && "$a" != / ]]; do a=${a%/}; done   # file/ is no test of file (xreview #212 r10)
  while [ "$a" != / ] && [ -n "$a" ]; do
    up=$(dirname -- "$a")
    if [ -d "$up" ] && [ -x "$up" ]; then [ ! -e "$a" ] && [ ! -L "$a" ]; return; fi
    a=$up
  done
  return 1
}
for d in "$@"; do
  p=$d
  # shellcheck disable=SC2088 # the dir entry is the literal text ~/ (the check sends it quoted), expanded here
  [[ "$p" == "~/"* ]] && p="$HOME/${p#\~/}"
  # [ -d ] is false for a dir that is not there and for one behind a parent we may not enter: only the first is
  # skipped, the second is unread (xreview #212 r9)
  if [ ! -d "$p" ]; then absent "$p" && continue; dirs_bad=1; continue; fi
  # du exits non-zero when it could not read a subtree or timed out after its first line: that total is partial, so it
  # is not printed (xreview #212 r7); pipefail carries du's status through the pipe. A size is one terminated
  # "<KiB><tab><dir>" record and nothing else, read with the df guards (a NUL made visible, the tail kept; r8)
  # -H: a configured dir that is a symlink is measured at its target, not as the link (xreview #212 r11)
  if duo=$(low 90 du -Hxsk "$p" 2>/dev/null | tr '\000' '\001'; r=$?; printf x; exit "$r"); then
    duo=${duo%x}
    if [[ "$duo" =~ $du_rec ]] && [ "${BASH_REMATCH[2]}" = "$p" ]; then
      echo "use $((10#${BASH_REMATCH[1]})) $d"; continue
    fi
  fi
  dirs_bad=1
done
[ -z "${dirs_bad-}" ] || echo "note dir unreadable"
echo end
exit 0
