#!/usr/bin/env bash
# CHECK proxy-creds: no teamclaude client key in a proxy URL, or the forwarder's key out of its file, on any fleet host
# (docs/CHECKS.md). Hourly.
# Design (Flow 0d1ee709, 2026-11-17): each client host runs a loopback forwarder that holds its key in one 0600 file;
# HTTPS_PROXY is http://127.0.0.1:3456 with no userinfo, so no tool's error text can print the key. katana's env.sh had
# https://<key>@VM and a git error printed it into a transcript (21:14, rotated under Flow 438265ac). This check keeps
# the design true on EVERY host of the fleet registry, the one fleetwatch reads (hostos.json targets plus
# agentcreds.json "extra", in ${REALM_FLEETWATCH_DIR:-~/.realmwatch/fleetwatch}): a newly registered host is covered
# without editing this file.
#   fail: a host's config sets a proxy URL with userinfo (env.sh, ~/.claude/settings*.json, shell rc, environment.d,
#         user units), a process or the systemd user manager there still carries one in its environment, cc's
#         teamclaude-remote.env exists (`cc teams` would write its key back into env.sh), the forwarder's key file is
#         not 0600 and the user's, or its key appears outside that file; or something there could NOT be inspected
#         (an unreadable file or process environment, a user manager whose environment cannot be read); or the
#         registry itself cannot be read or holds an entry that is not a host
#   warn: a registered host could not be reached (off, asleep or ssh refused): it is named, never counted as clean
# Prints host names, paths, counts, modes and process names only, never a value.
# Inputs (tests): CHECK_PROXY_CREDS_REGISTRY (the registry dir; an entry whose ssh is "local" is probed here without
#                 ssh), HOME, CHECK_PROC_DIR and CHECK_PROXY_CREDS_SYSTEMCTL (passed to a local probe).
set -uo pipefail
# No key-bearing path or key reaches any child's argv or environment: files go to children by redirection, names are
# cut with parameter expansions (never dirname/basename), and a registry ssh or via that carries a key is never run.
# The test inputs are held in this shell and taken out of the environment before any child runs; the local probe is
# handed its two only after they are checked for a key (below).
pd=${CHECK_PROC_DIR-}; sctl=${CHECK_PROXY_CREDS_SYSTEMCTL-}
export -n CHECK_PROXY_CREDS_REGISTRY REALM_FLEETWATCH_DIR CHECK_PROC_DIR CHECK_PROXY_CREDS_SYSTEMCTL
case $0 in */*) here=${0%/*} ;; *) here=. ;; esac
. "$here/lib.sh"
NAME=proxy-creds
NEXT="next run in 1 h · owner teamclaude lane"
probe="$here/proxy-creds-probe.sh"
reg=${CHECK_PROXY_CREDS_REGISTRY:-${REALM_FLEETWATCH_DIR:-$HOME/.realmwatch/fleetwatch}}
safe() { printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9._,;:()/ ?\n\303\227-' '?'; }

# --- the registry: every entry a host, or the check fails (a host it cannot see is never a pass)
regerr=(); targets=()
read_reg() {   # read_reg FILE JQ-PATH REQUIRED
  local f=$1 path=$2 req=$3 rows tag name ssh via
  if [ ! -e "$f" ]; then [ "$req" = 1 ] && regerr+=("${f##*/} missing"); return; fi
  # each entry: OK name ssh via, or BAD name. An entry is an object whose ssh is a string and whose via is a string or
  # absent; anything else (a number, a missing ssh, a via without an ssh) is BAD, never coerced.
  if ! rows=$(jq -r "($path) | if type != \"object\" then error(\"not an object\") else to_entries[]
      | if (.value | type) == \"object\" and (.value.ssh | type) == \"string\"
           and ((.value.via | type) == \"string\" or (.value | has(\"via\") | not))
        then [\"OK\", .key, .value.ssh, (.value.via // \"\")] else [\"BAD\", .key] end
      | map(tostring | gsub(\"[\\u0000-\\u001f]\"; \"?\")) | join(\"\\u001f\") end" < "$f" 2>/dev/null); then
    regerr+=("${f##*/} unreadable or not an object"); return
  fi
  while IFS=$'\x1f' read -r tag name ssh via; do
    [ -n "$tag$name" ] || continue
    if [ "$tag" != OK ] || [[ ! $name =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$ ]] || [[ ! $ssh =~ ^[A-Za-z0-9._@-]{1,100}$ ]] || { [ -n "$via" ] && [[ ! $via =~ ^[A-Za-z0-9._@-]{1,100}$ ]]; }; then
      regerr+=("${f##*/} entry $(safe "${name:0:30}") is not a host"); continue
    fi
    targets+=("$name"$'\x1f'"$ssh"$'\x1f'"$via")
  done <<<"$rows"
}
read_reg "$reg/hostos.json" '.' 1
# "extra" absent is no hosts; "extra" present must be an object (false, a list or a string is a bad registry)
read_reg "$reg/agentcreds.json" 'if type == "object" and has("extra") then .extra elif type == "object" then {} else error("x") end' 0
# An entry's ssh or via goes into ssh's argv, so one that carries a current forwarder key of this host is a registry
# error and is never reached (the probe's --redact mode reads the keys; they never enter this shell). One redact pass
# over every hop; per entry only when that pass changed something.
hops() { local t n s v; for t in "$@"; do IFS=$'\x1f' read -r n s v <<<"$t"; printf '%s\n%s\n' "$s" "$v"; done; }
if [ ${#targets[@]} -gt 0 ] && [ "$(hops "${targets[@]}" | sh "$probe" --redact)" != "$(hops "${targets[@]}")" ]; then
  kept=()
  for t in "${targets[@]}"; do
    if [ "$(hops "$t" | sh "$probe" --redact)" != "$(hops "$t")" ]; then
      IFS=$'\x1f' read -r name _ <<<"$t"
      regerr+=("entry $(safe "$name") carries a forwarder key in its ssh or via (not reached)")
    else kept+=("$t"); fi
  done
  targets=(${kept[@]+"${kept[@]}"})
fi
[ ${#targets[@]} -gt 0 ] || [ ${#regerr[@]} -gt 0 ] || regerr+=("no hosts in the registry")

bad=(); errs=(); unread=(); clean=(); partial=()
me=$(hostname -s 2>/dev/null)
for t in "${targets[@]}"; do
  IFS=$'\x1f' read -r name ssh via <<<"$t"
  if [ "$ssh" = local ] || [ "$ssh" = localhost ] || [ "$name" = "$me" ]; then
    if [ -n "$pd$sctl" ] && [ "$(printf '%s\n%s\n' "$pd" "$sctl" | sh "$probe" --redact)" != "$(printf '%s\n%s\n' "$pd" "$sctl")" ]; then
      out=$(printf 'ERR CHECK_PROC_DIR or CHECK_PROXY_CREDS_SYSTEMCTL carries a forwarder key: refused\nEND\n')
    else
      out=$(CHECK_PROC_DIR=$pd CHECK_PROXY_CREDS_SYSTEMCTL=$sctl sh "$probe" 2>/dev/null)
    fi
  else
    # a guest is reached the way fleetwatch reaches it: through its hop, whose own known_hosts decides the second leg
    if [ -n "$via" ]; then
      out=$(timeout 40 ssh -T -o BatchMode=yes -o ConnectTimeout=8 -- "$via" "ssh -T -o BatchMode=yes -o ConnectTimeout=8 -- $ssh sh -s" < "$probe" 2>/dev/null)
    else
      out=$(timeout 30 ssh -T -o BatchMode=yes -o ConnectTimeout=8 -- "$ssh" 'sh -s' < "$probe" 2>/dev/null)
    fi
  fi
  label=$(safe "$name")
  if [ "$(printf '%s\n' "$out" | tail -n 1)" != END ]; then unread+=("$label"); continue; fi
  e=$(printf '%s\n' "$out" | sed -n 's/^ERR //p' | sort -u | paste -sd ';' -)
  [ -n "$e" ] && errs+=("$label: $(safe "$e")")
  found=$(printf '%s\n' "$out" | sort -u | awk '
    $1 == "FILE"    { f = f (f ? ", " : "") $2 }
    $1 == "REMOTE"  { r = "cc remote.env present" }
    $1 == "PROC"    { p = $2 " process(es) (" $3 ")" }
    $1 == "SYSENV"  { s = "systemd user environment" }
    $1 == "FWDKEY"  { k = "forwarder key file " $2 " mode " $3 }
    $1 == "FWDLEAK" { l = l (l ? ", " : "") $2 }
    END { o = f; if (r) o = o (o ? "; " : "") r; if (p) o = o (o ? "; " : "") p; if (s) o = o (o ? "; " : "") s;
          if (k) o = o (o ? "; " : "") k; if (l) o = o (o ? "; " : "") "forwarder key outside its file: " l; print o }')
  u=$(printf '%s\n' "$out" | awk '$1 == "UNREAD" { print $2 " (" $3 ")" }')
  [ -n "$u" ] && partial+=("$label: $(safe "$u")")
  if [ -n "$found" ]; then bad+=("$label: $(safe "$found")"); elif [ -z "$e" ] && [ -z "$u" ]; then clean+=("$label"); fi
done

j() { local IFS='|'; printf '%s' "$*" | sed 's/|/ | /g'; }
# Every line this check prints or saves is redacted of this host's current forwarder keys (the probe's --redact mode
# reads them as the probe does: never into an argv or an environment). safe() cleans characters, not secrets.
emit() { check_emit "$NAME" "$1" "$(printf '%s\n' "$2" | sh "$probe" --redact)" "$3"; }
if [ ${#bad[@]} -gt 0 ] || [ ${#errs[@]} -gt 0 ] || [ ${#regerr[@]} -gt 0 ]; then
  fact=
  [ ${#bad[@]} -gt 0 ] && fact="key in a proxy URL or out of its file on ${#bad[@]} host(s): $(j "${bad[@]}")"
  [ ${#errs[@]} -gt 0 ] && fact="${fact:+$fact; }could not inspect ${#errs[@]} host(s): $(j "${errs[@]}")"
  [ ${#regerr[@]} -gt 0 ] && fact="${fact:+$fact; }fleet registry ($(safe "$reg")): $(j "${regerr[@]}")"
  [ ${#unread[@]} -gt 0 ] && fact="$fact; unread: ${unread[*]}"
  [ ${#partial[@]} -gt 0 ] && fact="$fact; environments not readable: $(j "${partial[@]}")"
  emit fail "$fact, at $(check_now)" "point the proxy at http://127.0.0.1:3456 (the host's forwarder), chmod 600 the key file, restart those processes, rotate the key if it was printed; fix what could not be read · owner teamclaude lane"
elif [ ${#unread[@]} -gt 0 ] || [ ${#partial[@]} -gt 0 ]; then
  w="no key in a proxy URL on ${#clean[@]} host(s) (${clean[*]:-none})"
  [ ${#unread[@]} -gt 0 ] && w="$w; could not read ${unread[*]}"
  [ ${#partial[@]} -gt 0 ] && w="$w; process environments the kernel will not show (not dumpable), never counted clean: $(j "${partial[@]}")"
  emit warn "$w, at $(check_now)" "$NEXT"
else
  emit ok "no key in a proxy URL on ${#clean[@]} hosts (${clean[*]}), at $(check_now)" "$NEXT"
fi
