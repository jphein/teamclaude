# shellcheck shell=bash
# Shared by the teamclaude CHECK scripts (docs/CHECKS.md). One line per run:
#   CHECK <name> <ok|warn|fail> · <fact, number, time> · <next/owner>
# printed to stdout (the journal) and kept as $CHECK_STATE_DIR/<name>.line, the fleet's canonical
# place (FOR-AGENTS rule 24: written as .tmp then renamed; Hearth › Checks and the 08:11 pass read
# it), with a short history in <name>.log. Exit 0 always: a check reports, it never gates.
check_emit() { # name status fact next
  # Every local is _ce_-prefixed: check_emit ends in `exit`, and bash runs the caller's EXIT trap in this function's
  # dynamic scope, so a local named like the caller's trap variable (tmp, dir ...) would be the one the trap sees.
  # A `local tmp` here made master-red.sh and security-scan.sh leak their temp dir on every run (2026-12-14).
  local _ce_name=$1 _ce_status=$2 _ce_fact=$3 _ce_next=$4 _ce_dir _ce_line _ce_tmp
  case $_ce_status in ok|warn|fail) ;; *) _ce_status=fail; _ce_fact="bad status from the check itself: $_ce_fact" ;; esac
  _ce_line="CHECK $_ce_name $_ce_status · $_ce_fact · $_ce_next"
  printf '%s\n' "$_ce_line"
  _ce_dir=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
  # Runs of one check can overlap (a lock loser emits while the holder finishes: xreview #134 r2), so the publish and
  # the log's append-and-rotate happen under a flock on the state directory itself, and the line file is written
  # through a temporary file of its own. A lock not had in 30 s skips the state files; the line above still went out.
  if mkdir -p "$_ce_dir" 2>/dev/null; then
    {
      if flock -w 30 8; then
        _ce_tmp=$(mktemp "$_ce_dir/$_ce_name.line.XXXXXX") \
          && { printf '%s\n' "$_ce_line" > "$_ce_tmp" && mv -f "$_ce_tmp" "$_ce_dir/$_ce_name.line" || rm -f "$_ce_tmp"; }
        printf '%s %s\n' "$(date -Iseconds)" "$_ce_line" >> "$_ce_dir/$_ce_name.log"
        # keep the history short: about 3 weeks at 15-minute runs
        if [ "$(wc -l < "$_ce_dir/$_ce_name.log")" -gt 2500 ]; then
          _ce_tmp=$(mktemp "$_ce_dir/$_ce_name.log.XXXXXX") \
            && { tail -n 2000 "$_ce_dir/$_ce_name.log" > "$_ce_tmp" && mv -f "$_ce_tmp" "$_ce_dir/$_ce_name.log" || rm -f "$_ce_tmp"; }
        fi
      else
        echo "check_emit: $_ce_dir stayed locked for 30 s; $_ce_name.line and $_ce_name.log not updated" >&2
      fi
    } 8<"$_ce_dir"
  fi
  exit 0
}
check_now() { date +%H:%M; }

# A Flow row's text: one line of printable ASCII, at most 300 bytes. Flow (plan.realm.watch flow.py LINE_MAX) refuses
# a line over 300 characters or with a control character, and a check that keeps offering such a row never files it
# (security-scan, 2026-12-15). Any byte outside printable ASCII becomes '?' first, a control character or part of a
# multibyte one, so bytes equal characters and no cut splits a character. Over 300: the first 205 and the last 90
# (where the instruction is), joined by " ... ". Flow collapses runs of spaces, which only shortens it.
check_flow_row() {
  local LC_ALL=C t
  t=$(printf '%s' "$1" | tr -c '\040-\176' '?')
  if [ "${#t}" -le 300 ]; then printf '%s' "$t"; else printf '%s ... %s' "${t:0:205}" "${t: -90}"; fi
}

# check_flow_reason <exit status> <stderr>: what a refused `flow order` may say on a published CHECK line. Flow's stderr
# is not published as it is (xreview teamclaude PR 174 r1: it could carry a URL, a token or the row's own text); only
# its known refusals are named, the rest by exit status.
check_flow_reason() {
  local l; l=$(head -n 1 <<<"$2")
  if [[ "$l" =~ ^flow:\ (what|lane)\ (is\ [0-9]{1,7}\ characters,\ over\ [0-9]{1,4}|has\ a\ control\ character|is\ empty) ]]; then
    printf '%s' "${BASH_REMATCH[0]}"
  elif [[ "$l" == "flow: cannot reach "* ]]; then printf 'flow: cannot reach the Flow server'
  elif [[ "$l" == "flow: no key"* ]]; then printf 'flow: no key'
  else printf 'flow exit %s' "${1//[!0-9]/}"; fi
}
