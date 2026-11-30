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
# --redact: no probe at all; stdin is redacted of this host's current forwarder keys and printed (proxy-creds.sh passes
# every line it prints or saves through this). Nothing else is printed in that mode.
REDACT_ONLY=; [ "${1:-}" = --redact ] && REDACT_ONLY=1
# The test inputs are held in this shell and taken out of the environment before any child runs, so a key-bearing one
# never reaches a child's environment (a key-bearing CHECK_PROC_DIR is refused below, once the keys are known).
proc=${CHECK_PROC_DIR:-/proc}; procset=${CHECK_PROC_DIR:+1}; sc=${CHECK_PROXY_CREDS_SYSTEMCTL:-}
unset CHECK_PROC_DIR CHECK_PROXY_CREDS_SYSTEMCTL
uid=$(id -u)
# The keys reach awk on a PIPE, never in its environment or on its command line (the lead's round 6 ruling: the CHECK's
# own rule holds for the probe itself): keyfeed prints them with printf, a shell builtin, then a separator line that
# starts with \001, which no printable-ASCII key holds, so nothing after it can pose as a key.
SEP=$(printf '\001TC-KEYS-END\001')
keyfeed() { printf '%s\n' "${KEYS:-}"; printf '%s\n' "$SEP"; }
# redact: every current forwarder key in the text replaced by "KEY-REDACTED" (a literal match). Every path and message
# this probe prints goes through it (xreview round 5: a constructed path can BE a key).
redact() { if [ -n "${KEYS:-}" ]; then { keyfeed; cat; } | awk -v sep="$SEP" 'p == 0 { if ($0 == sep) { p = 1; next } if ($0 != "") k[++n] = $0; next } { s = $0; for (i = 1; i <= n; i++) while ((q = index(s, k[i])) > 0) s = substr(s, 1, q - 1) "KEY-REDACTED" substr(s, q + length(k[i])); print s }'; else cat; fi; }
err() { [ -z "$REDACT_ONLY" ] || return 0; printf 'ERR %s\n' "$*" | redact | LC_ALL=C tr -c 'A-Za-z0-9._,:/ ()\n\303\227-' '?'; }
rel() { printf '%s\n' "${1#"$HOME"/}" | redact | tr -d '\n'; }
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


# --- the forwarder's key files, resolved first: the process and user-manager scans below look for its key too.
# A key file is DECLARED by TC_KEY_FILE in a forwarder unit, any of its drop-ins (systemd quoting: Environment=X=Y,
# Environment="X=Y" "Z=W"), an EnvironmentFile= it names, or an OpenRC forwarder's init script or conf.d (the Alpine
# hosts). A declared file that is missing or unreadable is an ERR: the forwarder's credential could not be inspected.
# With a forwarder unit and no declaration, the forwarder's default path is the declaration. With no forwarder at all,
# a key file at the default path is still checked; its absence is not a finding.
fwdfiles=$(
  for u in "$HOME/.config/systemd/user/"*forwarder*.service "$HOME/.config/systemd/user/"*forwarder*.service.d/*.conf \
           /etc/init.d/*forwarder* /etc/conf.d/*forwarder*; do
    [ -e "$u" ] && printf '%s\n' "$u"
  done)
# What systemd constructs, never raw text (the lead's rulings on rounds 4 and 5). Two parsers, POSIX awk, never
# evaluating, each matching what systemd 259 builds (scratch/lane/sd-env-probe.sh ran real units through `env`):
#   sdenv_unit FILE  a unit's or drop-in's Environment= words: split on whitespace, "…" and '…' quoting (pieces
#                    concatenate), and C escapes decoded INSIDE BOTH quote kinds and outside them: \a \b \f \n \r \t
#                    \v \\ \" \' \s \xNN \NNN (octal) \uNNNN \UNNNNNNNN; comment lines (# or ;) ignored
#   sdenv_file FILE  an EnvironmentFile's (or OpenRC conf.d / init script's) assignments: blank and comment lines
#                    ignored, a trailing backslash joins the next line, an optional "export ". Its value, by context:
#                    unquoted, a backslash drops and keeps the next character (a\x61 is ax61) and trailing blanks go;
#                    in "…" only \" \\ \` \$ are escapes and any other backslash stays (a\qb is a\qb); '…' is literal;
#                    quoted pieces concatenate
# A newline inside a value is printed as a space, so every assignment stays one line. A decoded code point outside
# printable ASCII prints as "?": a forwarder key is printable ASCII, so it can never be part of a key.
SDAWK='
function hexv(s,   i, n, d) { n = 0; for (i = 1; i <= length(s); i++) { d = index("0123456789abcdef", tolower(substr(s, i, 1))); if (!d) return -1; n = n * 16 + d - 1 } return n }
function chr(n) { return (n >= 32 && n < 127) ? sprintf("%c", n) : (n == 9 ? "\t" : (n == 10 ? " " : "?")) }
# cesc(s, i): systemd C unescape of the escape at s[i] (the character after the backslash); sets ESC_LEN to its length
function cesc(s, i,   c, h, k) { c = substr(s, i, 1); ESC_LEN = 1
  if (c == "a") return chr(7);  if (c == "b") return chr(8);  if (c == "f") return chr(12); if (c == "n") return " "
  if (c == "r") return chr(13); if (c == "t") return "\t";    if (c == "v") return chr(11); if (c == "s") return " "
  if (c == "x") { h = hexv(substr(s, i + 1, 2)); if (h >= 0) { ESC_LEN = 3; return chr(h) } return c }
  if (c == "u") { h = hexv(substr(s, i + 1, 4)); if (h >= 0) { ESC_LEN = 5; return chr(h) } return c }
  if (c == "U") { h = hexv(substr(s, i + 1, 8)); if (h >= 0) { ESC_LEN = 9; return chr(h) } return c }
  if (c ~ /[0-7]/ && substr(s, i, 3) ~ /^[0-7][0-7][0-7]$/) { k = substr(s, i, 3); ESC_LEN = 3
    return chr((substr(k, 1, 1) + 0) * 64 + (substr(k, 2, 1) + 0) * 8 + (substr(k, 3, 1) + 0)) }
  return c }
function unq(v,   out, i, c, q, rest, n) { out = ""; q = ""; sub(/^[ \t]+/, "", v); n = length(v)
  for (i = 1; i <= n; i++) { c = substr(v, i, 1)
    if (q == "\047") { if (c == "\047") q = ""; else out = out c; continue }
    if (q == "\"") {
      if (c == "\"") { q = ""; continue }
      if (c == "\\" && i < n && index("\"\\`$", substr(v, i + 1, 1))) { i++; out = out substr(v, i, 1); continue }
      out = out c; continue }
    if (c == "\"" || c == "\047") { q = c; continue }
    if (c == "\\" && i < n) { i++; out = out substr(v, i, 1); continue }
    if (c == " " || c == "\t") { rest = substr(v, i); if (rest ~ /^[ \t]*$/) break }
    out = out c }
  gsub(/\n/, " ", out); return out }
function words(s, arr,   n, i, c, q, w, have) { n = 0; w = ""; q = ""; have = 0
  for (i = 1; i <= length(s); i++) { c = substr(s, i, 1)
    if (q == "" && (c == " " || c == "\t")) { if (have) { arr[++n] = w; w = ""; have = 0 } continue }
    if (q == "" && (c == "\"" || c == "\047")) { q = c; have = 1; continue }
    if (q != "" && c == q) { q = ""; continue }
    if (c == "\\" && i < length(s)) { c = cesc(s, i + 1); i += ESC_LEN }
    w = w c; have = 1 }
  if (have) arr[++n] = w; return n }'
sdenv_unit() { awk "$SDAWK"'
  { line = $0
    # a trailing backslash continues a unit line, as systemd reads it
    while (line ~ /\\$/ && (getline nxt) > 0) line = substr(line, 1, length(line) - 1) " " nxt
    if (line ~ /^[ \t]*[#;]/) next
    if (line !~ /^[ \t]*Environment[ \t]*=/) next
    v = line; sub(/^[ \t]*Environment[ \t]*=/, "", v); n = words(v, a)
    for (i = 1; i <= n; i++) if (index(a[i], "=") > 1) { gsub(/\n/, " ", a[i]); print a[i] } }' < "$1" 2>/dev/null; }
sdenv_file() { awk "$SDAWK"'
  { line = $0
    while (line ~ /\\$/ && (getline nxt) > 0) line = substr(line, 1, length(line) - 1) nxt
    if (line ~ /^[ \t]*([#;]|$)/) next
    sub(/^[ \t]*export[ \t]+/, "", line)
    n = index(line, "="); if (n < 2) next
    name = substr(line, 1, n - 1); gsub(/^[ \t]+|[ \t]+$/, "", name)
    if (name !~ /^[A-Za-z_][A-Za-z0-9_]*$/) next
    print name "=" unq(substr(line, n + 1)) }' < "$1" 2>/dev/null; }
# sdenv FILE: a forwarder file's constructed assignments, by its kind (a unit or drop-in, else shell-style)
sdenv() { case $1 in *.service|*.conf) case $1 in /etc/conf.d/*) sdenv_file "$1" ;; *) sdenv_unit "$1" ;; esac ;; *) sdenv_file "$1" ;; esac; }
expand() { case $1 in %h/*) printf '%s\n' "$HOME/${1#%h/}" ;; '~'/*) printf '%s\n' "$HOME/${1#'~'/}" ;; *) printf '%s\n' "$1" ;; esac; }
# envfiles: every EnvironmentFile= a forwarder unit or drop-in names (comment lines ignored), one "OPT PATH" per line.
# As systemd reads it: the value's quotes come off first ("…" or '…'), THEN a leading "-" marks it optional (OPT 1:
# systemd lets it be missing); %h/~ expanded. They are read for TC_KEY_FILE and their constructed values are scanned.
envfiles=$(printf '%s\n' "$fwdfiles" | while IFS= read -r f; do
  [ -n "$f" ] && [ -r "$f" ] || continue
  grep -v '^[[:space:]]*[#;]' < "$f" 2>/dev/null | sed -n 's/^[[:space:]]*EnvironmentFile[[:space:]]*=[[:space:]]*//p' | while IFS= read -r ef; do
    case $ef in \"*\") ef=${ef#\"}; ef=${ef%\"} ;; \'*\') ef=${ef#\'}; ef=${ef%\'} ;; esac
    opt=0; case $ef in -*) opt=1; ef=${ef#-} ;; esac
    [ -n "$ef" ] && printf '%s %s\n' "$opt" "$(expand "$ef")"
  done
done)
declared=$(
  printf '%s\n' "$fwdfiles" | while IFS= read -r f; do
    [ -n "$f" ] && [ -r "$f" ] || continue
    sdenv "$f" | sed -n 's/^TC_KEY_FILE=//p'
    # TC_KEY_FILE on ANY non-comment line this probe does not parse as a declaration (an ExecStart= argument, a shell
    # line), whether or not other declarations were parsed: that key file could not be resolved, so it is not inspected.
    # Lines are joined at a trailing backslash first, as systemd and the shell join them.
    case $f in *.service|*.conf) case $f in /etc/conf.d/*) decl='^[[:space:]]*(export[[:space:]]+)?TC_KEY_FILE=' ;; *) decl='^[[:space:]]*Environment[[:space:]]*=' ;; esac ;;
               *) decl='^[[:space:]]*(export[[:space:]]+)?TC_KEY_FILE=' ;; esac
    if awk '{ l = $0; while (l ~ /\\$/ && (getline n) > 0) l = substr(l, 1, length(l) - 1) " " n; print l }' < "$f" 2>/dev/null \
         | grep -v '^[[:space:]]*[#;]' | grep -vE "$decl" | grep -q 'TC_KEY_FILE'; then
      printf 'UNPARSED-DECL %s\n' "$f"
    fi
  done
  printf '%s\n' "$envfiles" | while read -r opt ef; do
    [ -n "$ef" ] || continue
    if [ -r "$ef" ]; then sdenv_file "$ef" | sed -n 's/^TC_KEY_FILE=//p'; elif [ "$opt" = 0 ]; then printf 'MISSING-ENVFILE %s\n' "$ef"; fi
  done)
units=$(printf '%s\n' "$fwdfiles" | grep -E '\.service$|/etc/init\.d/' || true)
if [ -z "$(printf '%s\n' "$declared" | grep -vE '^(MISSING-ENVFILE|UNPARSED-DECL) ' | grep -v '^$')" ] && [ -n "$units" ]; then
  declared=$(printf '%s\n%s\n' "$declared" '%h/.config/teamclaude-forwarder.key')   # the forwarder's own default
fi
keyfiles=$(
  printf '%s\n' "$declared" | grep -vE '^(MISSING-ENVFILE|UNPARSED-DECL) ' | grep -v '^$' | while IFS= read -r kf; do expand "$kf"; done
  [ -e "$HOME/.config/teamclaude-forwarder.key" ] && printf '%s\n' "$HOME/.config/teamclaude-forwarder.key"
)
keyfiles=$(printf '%s\n' "$keyfiles" | grep -v '^$' | sort -u)
# the keys themselves, held in this shell only (never argv, never a file); one per line
KEYS=$(printf '%s\n' "$keyfiles" | while IFS= read -r kf; do
  [ -n "$kf" ] && [ -r "$kf" ] || continue
  tr -d '\n' < "$kf" 2>/dev/null; echo
done | grep -v '^$')
if [ -n "$REDACT_ONLY" ]; then redact; exit 0; fi
# the declaration errors, now that the keys are known (they are redacted from every message)
printf '%s\n' "$declared" | sed -n 's/^MISSING-ENVFILE //p' | while IFS= read -r ef; do err "forwarder EnvironmentFile missing: $(rel "$ef")"; done
printf '%s\n' "$declared" | sed -n 's/^UNPARSED-DECL //p' | while IFS= read -r f; do err "forwarder TC_KEY_FILE outside a parsed declaration: $(rel "$f")"; done
# haskey: whether stdin contains any current forwarder key (a file is given by redirection, never by name). The keys reach awk on the pipe (keyfeed),
# ahead of the text; never in an environment, on a command line or in a temp file.
haskey() { [ -n "$KEYS" ] || return 1
  { keyfeed; cat; } | awk -v sep="$SEP" 'p == 0 { if ($0 == sep) { p = 1; next } if ($0 != "") k[++n] = $0; next } { for (i = 1; i <= n; i++) if (index($0, k[i])) { f = 1; exit } } END { exit !f }'; }

# (the config-file scan runs here, after the keys are loaded, so every path it prints is redacted)
# --- config files: a match, no match, or could not be read (never a silent pass)
cfglist | while IFS= read -r f; do
  if [ ! -r "$f" ]; then err "unreadable $(rel "$f")"; continue; fi
  grep -qE "$re" < "$f" 2>/dev/null; rc=$?
  if [ "$rc" = 0 ]; then printf 'FILE %s\n' "$(rel "$f")"; elif [ "$rc" != 1 ]; then err "could not read $(rel "$f")"; fi
done
[ -e "$HOME/.config/claude-code/teamclaude-remote.env" ] && printf 'REMOTE %s\n' ".config/claude-code/teamclaude-remote.env"

# --- process environments: a keyed proxy URL, or a current forwarder key under any name (TC_KEY=…), in any process.
# Vanished mid-read is skipped. Unreadable is UNREAD (warn) unless the process is a claude/node session (ERR): its
# comm, its argv[0], its /proc/PID/exe where that can be read, or a JS program among its arguments says so. One whose
# command line cannot be read either cannot be classified, and is an ERR. Each UNREAD entry names the nearest session
# above it in the parent chain ("ssh(under:claude)"), so a not-dumpable child of a session is visible as one.
issess() { case $1 in claude|node|nodejs|bun|deno|[0-9]*.[0-9]*.[0-9]*) return 0 ;; esac; return 1; }
# /proc/PID paths carry no key; a stand-in process table whose path carries one is refused (its paths would reach
# stat, readlink and awk command lines).
if [ -n "$procset" ] && printf '%s\n' "$proc" | haskey; then err "CHECK_PROC_DIR carries a forwarder key: refused"
elif [ ! -d "$proc" ]; then err "no process table at $proc"; else
  hits=$(mktemp); keyhits=$(mktemp); unr=$(mktemp); sess=$(mktemp)
  for p in "$proc"/[0-9]*; do
    [ -e "$p/environ" ] || continue
    [ -n "$procset" ] || [ "$(stat -c %u "$p" 2>/dev/null)" = "$uid" ] || continue
    pid=${p##*/}
    c=$(tr -d '\n' < "$p/comm" 2>/dev/null | tr -c 'A-Za-z0-9._-' '?' | cut -c1-20); c=${c:-?}
    # The command line first. Unreadable is unclassifiable: an ERR naming pid and comm, never a skip. READABLE and empty
    # is a kernel thread, which has no environment at all (a root probe owns them all).
    if ! args=$(tr '\0' '\n' < "$p/cmdline" 2>/dev/null); then
      [ -e "$p" ] && echo "$c(unclassifiable:pid$pid)" >> "$sess"
      continue
    fi
    [ -n "$args" ] || [ -n "$procset" ] || continue
    if ! envs=$(tr '\0' '\n' < "$p/environ" 2>/dev/null); then
      [ -e "$p" ] || continue
      a0=$(printf '%s\n' "$args" | head -n 1); a0=${a0##*/}
      ex=$(readlink "$p/exe" 2>/dev/null); ex=${ex##*/}; ex=${ex% (deleted)}
      if issess "$c" || issess "$a0" || { [ -n "$ex" ] && issess "$ex"; } || printf '%s\n' "$args" | sed 1d | grep -qE '\.(c|m)?js$'; then
        echo "$c" >> "$sess"; continue
      fi
      # the parent chain: the nearest session above it, named in the warn
      up=; q=$(awk '/^PPid:/ { print $2 }' "$p/status" 2>/dev/null); hops=0
      while [ -n "$q" ] && [ "$q" -gt 1 ] 2>/dev/null && [ "$hops" -lt 12 ]; do
        qc=$(tr -d '\n' < "$proc/$q/comm" 2>/dev/null | tr -c 'A-Za-z0-9._-' '?' | cut -c1-20)
        if issess "$qc"; then up="(under:$qc)"; break; fi
        q=$(awk '/^PPid:/ { print $2 }' "$proc/$q/status" 2>/dev/null); hops=$((hops + 1))
      done
      echo "$c$up" >> "$unr"; continue
    fi
    printf '%s\n' "$envs" | grep -qE "$envre" && echo "$c" >> "$hits"
    printf '%s\n' "$envs" | haskey && echo "$c" >> "$keyhits"
  done
  n=$(wc -l < "$hits"); [ "$n" -gt 0 ] && printf 'PROC %s %s\n' "$n" "$(tally < "$hits")"
  n=$(wc -l < "$keyhits"); [ "$n" -gt 0 ] && printf 'FWDLEAK process-environment:%s\n' "$(tally < "$keyhits")"
  n=$(wc -l < "$unr"); [ "$n" -gt 0 ] && printf 'UNREAD %s %s\n' "$n" "$(tally < "$unr")"
  n=$(wc -l < "$sess"); [ "$n" -gt 0 ] && err "$n claude/node session process environment(s) could not be read: $(tally < "$sess")"
  rm -f "$hits" "$keyhits" "$unr" "$sess"
fi

# --- the systemd user manager's environment (only where a user manager runs: none on Alpine VMs or without lingering).
# `systemctl --user show-environment` shell-quotes a value that needs it (NAME='v' or NAME=$'v'): the quotes are
# removed (never evaluated) before matching, so a quoted keyed URL is still seen.
sysenv=; have_sysenv=0
rt=${XDG_RUNTIME_DIR:-/run/user/$uid}   # an ssh `sh -s` may not have it set; systemctl --user needs it
if [ "$sc" = none ]; then sc=
elif [ -z "$sc" ] && command -v systemctl >/dev/null 2>&1 && [ -S "$rt/systemd/private" ]; then sc=systemctl; fi
# The stand-in is run as a child's executable path (argv[0]), so one that carries a current key is refused, never run.
if [ -n "$sc" ] && printf '%s\n' "$sc" | haskey; then err "CHECK_PROXY_CREDS_SYSTEMCTL carries a forwarder key: refused"
elif [ -n "$sc" ]; then
  if raw=$(XDG_RUNTIME_DIR=$rt "$sc" --user show-environment 2>/dev/null); then
    have_sysenv=1
    sysenv=$(printf '%s\n' "$raw" | awk '{
      n = index($0, "=")
      if (n > 1) { v = substr($0, n + 1)
        if (v ~ /^\$'"'"'.*'"'"'$/) v = substr(v, 3, length(v) - 3)
        else if (v ~ /^'"'"'.*'"'"'$/) v = substr(v, 2, length(v) - 2)
        print substr($0, 1, n) v } else print }')
    printf '%s\n' "$sysenv" | grep -qE "$envre" && echo SYSENV
  else
    err "the systemd user manager runs but its environment could not be read"
  fi
fi

# --- the forwarder's key files: each declared one readable, 0600 and this user's; its key nowhere else
printf '%s\n' "$keyfiles" | while IFS= read -r kf; do
  [ -n "$kf" ] || continue
  if [ ! -e "$kf" ]; then
    # declared by a forwarder (a unit, a drop-in, an EnvironmentFile, OpenRC) but not there: not inspectable
    printf '%s\n' "$declared" | while IFS= read -r d; do [ "$(expand "$d")" = "$kf" ] && echo x; done | grep -q x \
      && err "forwarder key file declared but missing: $(rel "$kf")"
    continue
  fi
  if [ ! -r "$kf" ]; then err "forwarder key file unreadable: $(rel "$kf")"; continue; fi
  mode=$(stat -L -c %a /dev/stdin < "$kf" 2>/dev/null) || { err "forwarder key file mode unreadable: $(rel "$kf")"; continue; }
  owner=$(stat -L -c %u /dev/stdin < "$kf" 2>/dev/null)
  if { [ "$mode" != 600 ] && [ "$mode" != 400 ]; } || [ "$owner" != "$uid" ]; then printf 'FWDKEY %s %s\n' "$(rel "$kf")" "$mode"; fi
done
if [ -n "$KEYS" ]; then
  # a forwarder unit, drop-in or OpenRC file: its non-comment lines as written (a key in ExecStart= is a leak) and
  # the values systemd constructs from it (a key split by quoting or escapes is still the key)
  printf '%s\n' "$fwdfiles" | grep -v '^$' | while IFS= read -r f; do
    [ -r "$f" ] || continue
    { cat < "$f" 2>/dev/null; sdenv "$f"; } | haskey && printf 'FWDLEAK %s\n' "$(rel "$f")"   # raw text, comments included, OR constructed values
  done
  # an EnvironmentFile: the values systemd constructs (comments and blank lines are not part of the environment)
  printf '%s\n' "$envfiles" | while read -r opt ef; do
    [ -n "$ef" ] && [ -r "$ef" ] || continue
    # raw text OR constructed values: a key in a comment is still a key on disk; a key split by quoting is still the key
    { cat < "$ef" 2>/dev/null; sdenv_file "$ef"; } | haskey && printf 'FWDLEAK %s\n' "$(rel "$ef")"
  done
  # every other config file, as written
  cfglist | while IFS= read -r f; do
    case "
$fwdfiles
" in *"
$f
"*) continue ;; esac   # the forwarder files were scanned above (a shell match: no path in any argv)
    [ -r "$f" ] && haskey < "$f" && printf 'FWDLEAK %s\n' "$(rel "$f")"
  done
  if [ "$have_sysenv" = 1 ] && printf '%s\n' "$sysenv" | haskey; then echo 'FWDLEAK systemd-user-environment'; fi
fi
echo END
