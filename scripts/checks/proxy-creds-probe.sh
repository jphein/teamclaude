#!/bin/sh
# Run on ONE host (locally, or as `ssh host sh -s < this`) by proxy-creds.sh. POSIX sh (BusyBox ash on the Alpine VMs
# has no bash). Prints only paths, counts, modes and process names, never a value:
#   FILE <path relative to $HOME>     a config file that sets a proxy URL carrying userinfo (a key)
#   REMOTE <path>                     cc's teamclaude-remote.env exists (`cc teams` would write its key into env.sh)
#   PROC <count> <comm×n,…>           processes of this user whose environment holds such a proxy URL
#   SYSENV                            the systemd user manager's environment holds such a proxy URL
#                                     (`systemctl --user set-environment`, which no file shows)
#   FWDKEY <path> <mode>              the forwarder's key file is readable by others (mode not 600/400) or not this user's
#   FWDLEAK <where>                   the forwarder's key appears outside its key file (a unit, a drop-in, a config
#                                     file, the systemd user environment)
#   UNREAD <count> <comm×n,…>         processes of this user whose environment the kernel will not show (not dumpable:
#                                     ssh, sandboxed services): named, never counted clean (proxy-creds warns)
#   ERR <reason>                      something that must be readable could not be: a config file, the process table,
#                                     the user manager, or a claude/node session process (dumpable by design, so an
#                                     unreadable one is itself a finding): the host is NOT clean (proxy-creds fails)
#   END                               the probe finished (no END = the host could not be read)
# Inputs (tests): HOME, CHECK_PROC_DIR (default /proc), CHECK_PROXY_CREDS_SYSTEMCTL (a systemctl stand-in, or "none").
set -u
uid=$(id -u)
err() { printf 'ERR %s\n' "$*" | LC_ALL=C tr -c 'A-Za-z0-9._,:/ ()\n\303\227-' '?'; }
rel() { printf '%s' "${1#"$HOME"/}"; }
tally() { sort | uniq -c | awk '{printf "%s%s×%s", (NR>1?",":""), $2, $1}'; }
# a proxy variable set to scheme://<userinfo>@… in shell, JSON or systemd syntax
re='(HTTPS?_PROXY|https?_proxy|ALL_PROXY|all_proxy)["'"'"']?[[:space:]]*[=:][[:space:]]*["'"'"']?[A-Za-z][A-Za-z0-9+.-]*://[^@/[:space:]"'"'"']+@'
envre='^(HTTPS?_PROXY|https?_proxy|ALL_PROXY|all_proxy)=[A-Za-z][A-Za-z0-9+.-]*://[^@/]+@'
cfglist() {   # the config files that exist, one per line (globs that match nothing are dropped)
  for f in "$HOME/.config/claude-code/env.sh" "$HOME/.claude/settings.json" "$HOME/.claude/settings.local.json" \
           "$HOME/.bashrc" "$HOME/.profile" "$HOME/.bash_profile" "$HOME/.config/environment.d/"*.conf \
           "$HOME/.config/systemd/user/"*.service "$HOME/.config/systemd/user/"*.d/*.conf; do
    [ -e "$f" ] && printf '%s\n' "$f"
  done
}

# --- config files: a match, no match, or could not be read (never a silent pass)
cfglist | while IFS= read -r f; do
  if [ ! -r "$f" ]; then err "unreadable $(rel "$f")"; continue; fi
  grep -qE "$re" "$f" 2>/dev/null; rc=$?
  if [ "$rc" = 0 ]; then printf 'FILE %s\n' "$(rel "$f")"; elif [ "$rc" != 1 ]; then err "could not read $(rel "$f")"; fi
done
[ -e "$HOME/.config/claude-code/teamclaude-remote.env" ] && printf 'REMOTE %s\n' ".config/claude-code/teamclaude-remote.env"

# --- process environments: vanished mid-read is skipped; unreadable is UNREAD (warn), or ERR for a claude/node session
proc=${CHECK_PROC_DIR:-/proc}
if [ ! -d "$proc" ]; then err "no process table at $proc"; else
  hits=$(mktemp); unr=$(mktemp); sess=$(mktemp)
  for p in "$proc"/[0-9]*; do
    [ -e "$p/environ" ] || continue
    [ -n "${CHECK_PROC_DIR:-}" ] || [ "$(stat -c %u "$p" 2>/dev/null)" = "$uid" ] || continue
    # a kernel thread (empty cmdline) has no environment at all: there is nothing to read (a root probe owns them all)
    [ -n "${CHECK_PROC_DIR:-}" ] || [ "$(head -c 1 "$p/cmdline" 2>/dev/null | wc -c)" -gt 0 ] || continue
    c=$(tr -d '\n' < "$p/comm" 2>/dev/null | tr -c 'A-Za-z0-9._-' '?' | cut -c1-20); c=${c:-?}
    if ! envs=$(tr '\0' '\n' < "$p/environ" 2>/dev/null); then
      [ -e "$p" ] || continue
      # claude names its process by its version (2.1.319); node runs the proxy, the forwarder and the CLIs
      case $c in claude|node|[0-9]*.[0-9]*.[0-9]*) echo "$c" >> "$sess" ;; *) echo "$c" >> "$unr" ;; esac
      continue
    fi
    printf '%s\n' "$envs" | grep -qE "$envre" && echo "$c" >> "$hits"
  done
  n=$(wc -l < "$hits"); [ "$n" -gt 0 ] && printf 'PROC %s %s\n' "$n" "$(tally < "$hits")"
  n=$(wc -l < "$unr"); [ "$n" -gt 0 ] && printf 'UNREAD %s %s\n' "$n" "$(tally < "$unr")"
  n=$(wc -l < "$sess"); [ "$n" -gt 0 ] && err "$n claude/node session process environment(s) could not be read: $(tally < "$sess")"
  rm -f "$hits" "$unr" "$sess"
fi

# --- the systemd user manager's environment (only where a user manager runs: none on Alpine VMs or without lingering)
sysenv=; have_sysenv=0
sc=${CHECK_PROXY_CREDS_SYSTEMCTL:-}
rt=${XDG_RUNTIME_DIR:-/run/user/$uid}   # an ssh `sh -s` may not have it set; systemctl --user needs it
if [ "$sc" = none ]; then sc=
elif [ -z "$sc" ] && command -v systemctl >/dev/null 2>&1 && [ -S "$rt/systemd/private" ]; then sc=systemctl; fi
if [ -n "$sc" ]; then
  if sysenv=$(XDG_RUNTIME_DIR=$rt "$sc" --user show-environment 2>/dev/null); then
    have_sysenv=1
    printf '%s\n' "$sysenv" | grep -qE "$envre" && echo SYSENV
  else
    err "the systemd user manager runs but its environment could not be read"
  fi
fi

# --- the forwarder: its key file is 0600 and this user's, and the key appears nowhere else
# has KEY [FILE]: whether FILE (or stdin) contains KEY. The key reaches awk in its environment (readable only by this
# user, like the key file itself), never on a command line (which every user can read) and never in a temp file.
has() { K=$1 awk 'BEGIN { k = ENVIRON["K"] } index($0, k) { f = 1; exit } END { exit !f }' ${2:+"$2"} 2>/dev/null; }
keyfiles=$(
  for u in "$HOME/.config/systemd/user/"*forwarder*.service; do
    [ -r "$u" ] || continue   # an unreadable unit was reported above
    kf=$(sed -n 's/^Environment=TC_KEY_FILE=//p' "$u" | tail -n 1)
    case $kf in %h/*) kf=$HOME/${kf#%h/} ;; esac
    printf '%s\n' "${kf:-$HOME/.config/teamclaude-forwarder.key}"
  done
  [ -e "$HOME/.config/teamclaude-forwarder.key" ] && printf '%s\n' "$HOME/.config/teamclaude-forwarder.key"
)
printf '%s\n' "$keyfiles" | sort -u | while IFS= read -r kf; do
  [ -n "$kf" ] && [ -e "$kf" ] || continue
  if [ ! -r "$kf" ]; then err "forwarder key file unreadable: $(rel "$kf")"; continue; fi
  mode=$(stat -c %a "$kf" 2>/dev/null) || { err "forwarder key file mode unreadable: $(rel "$kf")"; continue; }
  owner=$(stat -c %u "$kf" 2>/dev/null)
  if { [ "$mode" != 600 ] && [ "$mode" != 400 ]; } || [ "$owner" != "$uid" ]; then printf 'FWDKEY %s %s\n' "$(rel "$kf")" "$mode"; fi
  key=$(tr -d '\n' < "$kf" 2>/dev/null)
  [ -n "$key" ] || continue
  { for f in "$HOME/.config/systemd/user/"*forwarder*.service "$HOME/.config/systemd/user/"*forwarder*.service.d/*.conf; do
      [ -e "$f" ] && printf '%s\n' "$f"
    done; cfglist; } | sort -u | while IFS= read -r f; do
    [ -r "$f" ] && has "$key" "$f" && printf 'FWDLEAK %s\n' "$(rel "$f")"
  done
  if [ "$have_sysenv" = 1 ] && printf '%s\n' "$sysenv" | has "$key"; then echo 'FWDLEAK systemd-user-environment'; fi
done
echo END
