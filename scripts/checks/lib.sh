# shellcheck shell=bash
# Shared by the teamclaude CHECK scripts (docs/CHECKS.md). One line per run:
#   CHECK <name> <ok|warn|fail> · <fact, number, time> · <next/owner>
# printed to stdout (the journal) and kept as $CHECK_STATE_DIR/<name>.line, the fleet's canonical
# place (FOR-AGENTS rule 24: written as .tmp then renamed; Hearth › Checks and the 08:11 pass read
# it), with a short history in <name>.log. Exit 0 always: a check reports, it never gates.
check_emit() { # name status fact next
  local name=$1 status=$2 fact=$3 next=$4 dir line
  case $status in ok|warn|fail) ;; *) status=fail; fact="bad status from the check itself: $fact" ;; esac
  line="CHECK $name $status · $fact · $next"
  printf '%s\n' "$line"
  dir=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
  # Runs of one check can overlap (a lock loser emits while the holder finishes: xreview #134 r2), so the publish and
  # the log's append-and-rotate happen under a flock on the state directory itself, and the line file is written
  # through a temporary file of its own. A lock not had in 30 s skips the state files; the line above still went out.
  if mkdir -p "$dir" 2>/dev/null; then
    {
      if flock -w 30 8; then
        local tmp
        tmp=$(mktemp "$dir/$name.line.XXXXXX") \
          && { printf '%s\n' "$line" > "$tmp" && mv -f "$tmp" "$dir/$name.line" || rm -f "$tmp"; }
        printf '%s %s\n' "$(date -Iseconds)" "$line" >> "$dir/$name.log"
        # keep the history short: about 3 weeks at 15-minute runs
        if [ "$(wc -l < "$dir/$name.log")" -gt 2500 ]; then
          tmp=$(mktemp "$dir/$name.log.XXXXXX") \
            && { tail -n 2000 "$dir/$name.log" > "$tmp" && mv -f "$tmp" "$dir/$name.log" || rm -f "$tmp"; }
        fi
      else
        echo "check_emit: $dir stayed locked for 30 s; $name.line and $name.log not updated" >&2
      fi
    } 8<"$dir"
  fi
  exit 0
}
check_now() { date +%H:%M; }
