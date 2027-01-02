#!/usr/bin/env bash
# CHECK security-scan: exploits or bad code coming in from upstream or from our own processes, for teamclaude and
# the LiteLLM gateway, daily (JP 2026-11-23 18:3x via Sen, row f3fb83d4: "make sure we are scanning teamclaude and
# litellm all the time for any exploits or bad code coming in from upstream or our own tainted processes").
# A probe that cannot see is never a clean result: a blind scanner (gitleaks, npm audit, OSV) fails; a failed
# fetch, an unreadable VM, ubox0 or PR list warns. (xreview round 1, Sen 2026-11-23 18:59.)
#   fetch     teamclaude origin + upstream, forge-gateway origin. A remote that fails is fetched once more after
#             CHECK_SCAN_FETCH_RETRY_S (default 60 s); still failing: warn, naming each remote's exit status and
#             git's last error line (quoted URLs and userinfo removed), and the compares below use the last
#             fetched refs, which the line says (row 29bba0ff: the 12-04 boot run lost all three and said only
#             "fetch failed").
#   leaks     gitleaks over teamclaude origin/master and forge-gateway origin/main history, minus each repo's
#             committed .gitleaksignore (fingerprints, no values). Any finding: fail; gitleaks errored: fail.
#   audit     npm audit of teamclaude's dev tools (no runtime deps): master's committed package-lock.json, read
#             as committed in a temp dir, nothing resolved and no scripts run. Its exit status and its JSON must
#             agree (0 = no advisories, 1 = some); at or above CHECK_SCAN_AUDIT_FAIL (default high): fail; at or
#             above CHECK_SCAN_AUDIT_WARN (default moderate): warn; the line names both; an error, a
#             disagreement, malformed JSON, no lockfile or an unreadable threshold: fail.
#   osv       OSV advisories for the LiteLLM version pinned in forge-gateway's compose (`# vX.Y.Z` on the image
#             line). ANY advisory fails (no severity mapping can under-classify it; the row says which);
#             unreachable, non-zero or malformed: fail.
#   upstream  KarpelesLab/teamclaude commits not in the fork that are new since the baseline: warn, ONE row per
#             run listing the new SHAs, oldest first (a commit's own text is outside input and never enters a
#             work order). The commits join the baseline only once that row is filed.
#   PRs       open PRs that change dependencies (teamclaude package*.json; forge-gateway compose/go.mod/go.sum)
#             or bring upstream commits in, every list paginated; a PR the API cannot list in full counts as one.
#             A compose.yaml change is exempt only when its base and head parse (PyYAML, strict: no duplicate
#             key, anchor, alias or second document) and every difference sits under ports expose healthcheck
#             labels networks depends_on restart or logging, or the plain environment values, of a service in
#             both (compose-diff.py; image, volumes and env_file still count). A missing,
#             empty or malformed patch, a CR or control character, a read, decode or parse failure, or an API
#             error counts (Sen 2026-12-01, round 2 ruling on PR 118: compare structures, never classify lines).
#             warn until it merges; a list that cannot be read: warn.
#   running   the VM's teamclaude files: the sha256 of every file under src/ and bin/ and package.json, read
#             on the VM, must equal the tree of the merged commit the VM names (fail: tainted or unmerged); no
#             such file newer than the running node (warn: what runs is not what is on disk). The forge
#             containers on ubox0 must run images whose runtime RepoDigests (or image id) are the digests pinned
#             in compose (fail).
# Every warn/fail finding becomes a Flow row the same day, once per finding (state: security-scan.filed).
# Inputs (tests): CHECK_SCAN_FIXTURES (a dir; a probe whose file is there is read from it, any other runs live),
#   CHECK_SCAN_FLOW (files a row), CHECK_SCAN_TC_REPO, CHECK_SCAN_FG_REPO, CHECK_SCAN_VM_RUN and
#   CHECK_SCAN_DOCKER_RUN (commands that run a script read on stdin; default ssh), CHECK_SCAN_VM_DIR,
#   CHECK_SCAN_FETCH_RETRY_S (the wait before a failed fetch is tried again; tests set 0).
# Settings: CHECK_SCAN_AUDIT_FAIL, CHECK_SCAN_AUDIT_WARN (npm audit severities; see audit above).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=security-scan
NEXT="findings are Flow rows · next run tomorrow 06:40 · owner teamclaude lane"
FX=${CHECK_SCAN_FIXTURES:-}
TC=${CHECK_SCAN_TC_REPO:-$HOME/Projects/teamclaude}
FG=${CHECK_SCAN_FG_REPO:-$HOME/Projects/forge-gateway}
VM_RUN=${CHECK_SCAN_VM_RUN:-timeout 90 ssh -o BatchMode=yes -o ConnectTimeout=8 jp@10.0.6.145 sh -s --}
VM_DIR=${CHECK_SCAN_VM_DIR:-teamclaude}
# the proxy's command line on the VM, as a regex: the node process itself, not supervise-daemon, whose own argv
# carries the same "... src/index.js server" after its options (tests: a unique stand-in)
VM_PROC=${CHECK_SCAN_VM_PROC:-^[^ ]*node [^ ]*src/index[.]js server}
DOCKER_RUN=${CHECK_SCAN_DOCKER_RUN:-timeout 60 ssh -o BatchMode=yes -o ConnectTimeout=8 ubox0 sh -s --}
# npm audit severity mapping (an operator setting; the CHECK line names it): an advisory at or above AUDIT_FAIL fails,
# one at or above AUDIT_WARN warns, lower ones are counted only. Order: low < moderate < high < critical. A value
# outside that list, or a warn above the fail, is a blind audit (fail), never a silent default.
AUDIT_FAIL=${CHECK_SCAN_AUDIT_FAIL:-high}
AUDIT_WARN=${CHECK_SCAN_AUDIT_WARN:-moderate}
DIR=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
mkdir -p "$DIR" 2>/dev/null
tmp=$(mktemp -d) || check_emit "$NAME" fail "cannot make a temp dir at $(check_now)" "$NEXT"
trap 'rm -rf -- "$tmp"' EXIT
noproxy() { env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY "$@"; }
# a probe's output: its fixture when one is recorded, else the live command
probe() { local name=$1; shift; if [ -n "$FX" ] && [ -e "$FX/$name" ]; then cat "$FX/$name"; else "$@"; fi; }
clean() { tr -c 'A-Za-z0-9._:/#@+=,() \n-' '?' | tr '\n' ' ' | sed 's/ *$//'; }   # nothing odd reaches the line
rc_of() { sed -n 's/^#RC //p' | tail -1; }    # probes end their output with "#RC <exit status>"
body_of() { grep -v '^#RC '; }

status=ok; facts=(); finds=()   # finds: "key<TAB>row text"
bump() { case $1 in fail) status=fail ;; warn) [ "$status" = fail ] || status=warn ;; esac; }
find_() { finds+=("$1"$'\t'"$2"); }
# A probe that could not see: its warn/fail AND a row, keyed per probe. The key is dropped from the filed list on
# a run where that probe sees again, so the next outage files a new row (xreview round 2, point 6).
blind=0
blind() { # warn|fail probe-key fact
  bump "$1"; facts+=("$3"); blind=1
  find_ "blind:$2" "security-scan could not see: $3. Fix the probe; until then that part of the scan is unknown, not clean"
}

# ---- fetch
FETCH_RETRY_S=${CHECK_SCAN_FETCH_RETRY_S:-60}
fetch_one() { # name dir remote -> "name 0", or "name <exit status> <git's last error line>"
  local rc
  noproxy timeout 120 git -C "$2" fetch -q "$3" >/dev/null 2>"$tmp/fetch.err"; rc=$?
  [ "$rc" = 0 ] && { echo "$1 0"; return; }
  # the reason is git's first fatal/error line (else its last line), never an address: quoted spans (git quotes
  # the URL or path it could not reach) and any scheme://... word (which may carry userinfo) are dropped before clean()
  echo "$1 $rc $({ grep -m1 -E '^(fatal|error):' "$tmp/fetch.err" || tail -n 1 "$tmp/fetch.err"; } \
    | sed -E "s/'[^']*'//g; s#[A-Za-z][A-Za-z0-9+.-]*://[^ ]*##g" | clean | tr -s ' ' | cut -c1-100)"
}
do_fetch() { # each remote once; the ones that failed once more after FETCH_RETRY_S (a boot-time miss is not a day blind)
  local spec line failed=()
  for spec in "teamclaude $TC origin" "upstream $TC upstream" "forge-gateway $FG origin"; do
    # shellcheck disable=SC2086
    set -- $spec
    line=$(fetch_one "$@")
    if [ "$line" = "$1 0" ]; then echo "$line"; else failed+=("$spec"); fi
  done
  [ ${#failed[@]} = 0 ] && return
  sleep "$FETCH_RETRY_S"
  for spec in "${failed[@]}"; do
    # shellcheck disable=SC2086
    set -- $spec
    fetch_one "$@"
  done
}
out=$(probe fetch.txt do_fetch)
stale=""; why=""
for r in teamclaude upstream forge-gateway; do
  l=$(grep -m1 "^$r " <<<"$out")
  [ "$l" = "$r 0" ] && continue
  stale+="$r "
  rest=${l#"$r "}; rc=${rest%% *}; reason=""; [ "$rest" = "$rc" ] || reason=$(clean <<<"${rest#* }")
  case $rc in
    '') why+=" | $r no result" ;;
    124) why+=" | $r timed out (120 s)" ;;
    *) why+=" | $r exit $(clean <<<"$rc")${reason:+: $reason}" ;;
  esac
done
stale=${stale% }; why=${why# | }   # " | " parts remotes: clean() turns any | in a reason into ?, and ; would split the line
[ -n "$stale" ] && blind warn fetch "fetch failed: $stale, tried twice $(clean <<<"$FETCH_RETRY_S") s apart ($why), compared against the last fetched refs"

# ---- leaks
leaks() { # repo ref -> the redacted gitleaks JSON report, then "#RC n"
  local ign="$tmp/ign.$RANDOM" rc
  git -C "$1" show "$2:.gitleaksignore" > "$ign" 2>/dev/null || : > "$ign"
  rm -f "$tmp/gl.json"
  noproxy timeout 600 ionice -c3 nice -n 15 gitleaks git --redact --no-banner --log-opts="$2" --gitleaks-ignore-path "$ign" \
    --report-format json --report-path "$tmp/gl.json" "$1" >/dev/null 2>&1
  rc=$?
  cat "$tmp/gl.json" 2>/dev/null; echo; echo "#RC $rc"
}
for pair in "teamclaude:$TC:origin/master" "forge-gateway:$FG:origin/main"; do
  repo=${pair%%:*}; rest=${pair#*:}; path=${rest%%:*}; ref=${rest#*:}
  out=$(probe "gitleaks-$repo.json" leaks "$path" "$ref"); rc=$(rc_of <<<"$out"); body=$(body_of <<<"$out")
  # gitleaks exits 0 with no leaks and 1 with leaks; anything else, or a report that is not an array, is blind
  if { [ "$rc" != 0 ] && [ "$rc" != 1 ]; } || ! n=$(jq -er 'if type == "array" then length else error end' <<<"$body" 2>/dev/null) \
     || { [ "$rc" = 0 ] && [ "$n" -gt 0 ]; } || { [ "$rc" = 1 ] && [ "$n" = 0 ]; }; then
    blind fail "gitleaks:$repo" "$repo gitleaks could not scan (exit ${rc:-?})"; continue
  fi
  if [ "$n" -gt 0 ]; then
    bump fail; facts+=("$repo gitleaks $n: $(jq -r '[.[] | "\(.RuleID) \(.File)"] | unique | join(", ")' <<<"$body" | clean)")
    while IFS=$'\t' read -r fp what; do find_ "leak:$repo:$fp" "security-scan: gitleaks found $what in $repo main history: rotate if real, else add its fingerprint to .gitleaksignore"; done \
      < <(jq -r '.[] | "\(.Fingerprint)\t\(.RuleID) at \(.File):\(.StartLine) (\(.Commit[0:7]))"' <<<"$body" | tr -c 'A-Za-z0-9._:/@()\t\n -' '?')
  else facts+=("$repo gitleaks 0"); fi
done

# ---- audit (teamclaude dev tools)
audit() { # -> npm audit JSON, then "#RC n" ("#RC show-1" / "#RC no-lockfile" when master's files cannot be read)
  # master commits package-lock.json and CI installs exactly it with `npm ci` (.github/workflows/ci.yml, row
  # 5bb792b5), so the graph audited is master's lockfile as committed: nothing is resolved here.
  local rc
  mkdir -p "$tmp/audit"
  git -C "$TC" show origin/master:package.json > "$tmp/audit/package.json" 2>/dev/null || { echo "#RC show-1"; return; }
  git -C "$TC" show origin/master:package-lock.json > "$tmp/audit/package-lock.json" 2>/dev/null || { echo "#RC no-lockfile"; return; }
  # A timeout (exit 124) is asked ONCE more, with the same 120 s: on 2026-12-19 06:43 the registry call hung past it
  # once and the CHECK read fail, while the same audit by hand a minute later answered in about 1 s (a 40 KB lockfile,
  # so the timeout is not short for the tree). Any other exit is not retried; a second timeout is still blind.
  (cd "$tmp/audit" && noproxy timeout 120 npm audit --package-lock-only --ignore-scripts --json 2>/dev/null) > "$tmp/audit/out.json"; rc=$?
  if [ "$rc" -eq 124 ]; then
    (cd "$tmp/audit" && noproxy timeout 120 npm audit --package-lock-only --ignore-scripts --json 2>/dev/null) > "$tmp/audit/out.json"; rc=$?
  fi
  cat "$tmp/audit/out.json"
  echo; echo "#RC $rc"
}
out=$(probe audit.json audit); rc=$(rc_of <<<"$out"); body=$(body_of <<<"$out")
v=$(jq -er '.metadata.vulnerabilities | [.critical, .high, .moderate, .low, .total] | if all(type == "number") then map(tostring) | join(" ") else error end' <<<"$body" 2>/dev/null)
read -r crit high mod low total <<<"${v:-x x x x x}"
sev_rank() { case $1 in low) echo 1 ;; moderate) echo 2 ;; high) echo 3 ;; critical) echo 4 ;; *) echo 0 ;; esac; }
at_or_above() { # rank -> how many advisories are at that severity or above
  local r=$1 n=0
  [ "$r" -le 4 ] && n=$((n + crit)); [ "$r" -le 3 ] && n=$((n + high)); [ "$r" -le 2 ] && n=$((n + mod)); [ "$r" -le 1 ] && n=$((n + low))
  echo "$n"
}
fr=$(sev_rank "$AUDIT_FAIL"); wr=$(sev_rank "$AUDIT_WARN")
if [ "$fr" = 0 ] || [ "$wr" = 0 ] || [ "$wr" -gt "$fr" ]; then
  blind fail audit "npm audit thresholds unreadable (CHECK_SCAN_AUDIT_FAIL=$(clean <<<"$AUDIT_FAIL") CHECK_SCAN_AUDIT_WARN=$(clean <<<"$AUDIT_WARN"): each one of low moderate high critical, warn at or below fail)"
elif [ -z "$v" ] || { [ "$rc" != 0 ] && [ "$rc" != 1 ]; } || { [ "$rc" = 0 ] && [ "$total" != 0 ]; } || { [ "$rc" = 1 ] && [ "$total" = 0 ]; }; then
  blind fail audit "npm audit could not be read (exit ${rc:-?}) (fail at $AUDIT_FAIL+, warn at $AUDIT_WARN+)"
else
  names=$(jq -r --argjson w "$wr" '[.vulnerabilities // {} | to_entries[] | select(({"low": 1, "moderate": 2, "high": 3, "critical": 4}[.value.severity] // 0) >= $w) | "\(.key)(\(.value.severity))"] | join(" ")' <<<"$body" | clean)
  nfail=$(at_or_above "$fr"); nwarn=$(at_or_above "$wr")
  if [ "$nfail" -gt 0 ]; then bump fail; elif [ "$nwarn" -gt 0 ]; then bump warn; fi
  facts+=("npm audit $crit critical $high high $mod moderate $low low${names:+ ($names)} (fail at $AUDIT_FAIL+, warn at $AUDIT_WARN+)")
  for p in $names; do find_ "audit:$p" "security-scan: npm audit flags $p in teamclaude's dev tools on master: bump or pin it"; done
  # counts with no named package still file a row: no warn or fail goes without one
  [ -z "$names" ] && [ "$nwarn" -gt 0 ] && find_ "audit:counts:$crit-$high-$mod$([ "$wr" = 1 ] && echo "-$low")" "security-scan: npm audit counts $crit critical $high high $mod moderate $low low in teamclaude's dev tools, packages unnamed: run npm audit by hand"
fi

# ---- osv (the LiteLLM version the compose pins)
compose=$(probe compose.yaml git -C "$FG" show origin/main:deploy/compose.yaml)
ver=$(grep -E 'image: *ghcr.io/berriai/litellm[^ ]*@sha256:' <<<"$compose" | grep -oE '# *v[0-9]+(\.[0-9]+)+' | head -1 | grep -oE '[0-9]+(\.[0-9]+)+')
osv() {
  local rc
  noproxy curl -q -s -f --max-time 30 -H 'Content-Type: application/json' \
    -d "{\"package\":{\"name\":\"litellm\",\"ecosystem\":\"PyPI\"},\"version\":\"$1\"}" https://api.osv.dev/v1/query; rc=$?
  echo; echo "#RC $rc"
}
if [ -z "$ver" ]; then blind fail osv-version "litellm version not found in compose: OSV not asked"
else
  out=$(probe osv.json osv "$ver"); rc=$(rc_of <<<"$out"); body=$(body_of <<<"$out")
  # OSV answers a version with no advisory as {} with NO vulns key (measured 2026-11-24: litellm 1.106.9 -> {};
  # 1.40.0 -> {"vulns":[60 items]}), so an absent key is zero. A vulns key that is present must be an array:
  # null or anything else is malformed, as is anything that is not an object.
  # Every advisory must be an object with a non-empty string id (Sen's ruling on #98, point 3).
  if [ "$rc" != 0 ] || ! ids=$(jq -er 'if type == "object" and ((has("vulns") | not) or ((.vulns | type) == "array"
        and all(.vulns[]; type == "object" and (.id | type) == "string" and (.id | length) > 0)))
      then [(.vulns // [])[] | .id] | join(" ") else error end' <<<"$body" 2>/dev/null); then
    blind fail osv "litellm $ver OSV could not be read (exit ${rc:-?})"
  else
    ids=$(clean <<<"$ids")
    if [ -n "$ids" ]; then
      bump fail
      sev=$(jq -r '[(.vulns // [])[] | "\(.id)=\(.database_specific.severity // ([.severity[]?.score] | first) // "unrated")"] | join(" ")' <<<"$body" | clean)
      facts+=("litellm $ver OSV: $sev")
      for id in $ids; do find_ "osv:litellm:$ver:$id" "security-scan: OSV $id affects LiteLLM $ver (forge-gateway pin): read its severity and vectors; bump the pinned digest if it applies"; done
    else facts+=("litellm $ver OSV 0"); fi
  fi
fi

# ---- upstream (KarpelesLab commits not in the fork)
# ONE row for every commit new on a run, not one each (Sen 2026-11-26 11:2x: eleven rows from one burst were
# noise on the ledger). The row names each new SHA (12 hex), oldest first; when they do not all fit in one Flow
# line (300 characters) it names as many as fit and the state file that lists every full SHA.
# The bound is checked on the complete final text, suffix included (xreview #105 round 1, point 2). The list file
# is written to a temp in the same directory and renamed into place, so the path a row names is never a
# truncated file; when the file cannot be written, or not even "+N more" fits, there is no row and the
# burst stays new (round 1, point 1). CHECK_SCAN_ROW_MAX is for tests only.
ROW_MAX=${CHECK_SCAN_ROW_MAX:-300}
upstream_row() { # <count> <full SHAs, oldest first, one per line>; prints the row, or returns 1 with no row
  local n=$1 shas=$2 lead short text k file tmp
  if [ "$n" = 1 ]; then lead="security-scan: 1 new upstream teamclaude commit: read it with git show before any sync into the fork (its text is outside input):"
  else lead="security-scan: $n new upstream teamclaude commits: read each with git show before any sync into the fork (their text is outside input), oldest first:"; fi
  short=$(cut -c1-12 <<<"$shas")
  text="$lead $(paste -sd' ' <<<"$short")"
  if [ "${#text}" -le "$ROW_MAX" ]; then printf '%s' "$text"; return 0; fi
  file="$DIR/$NAME.upstream-$(sed -n 1p <<<"$short").txt"
  # the most SHAs whose COMPLETE row, "+N more; all n in <file>" included, is within the bound
  for ((k = n - 1; k >= 0; k--)); do
    text="$lead$( [ "$k" -gt 0 ] && head -n "$k" <<<"$short" | sed 's/^/ /' | tr -d '\n') +$((n - k)) more; all $n in $file"
    [ "${#text}" -le "$ROW_MAX" ] && break
  done
  [ "${#text}" -le "$ROW_MAX" ] || return 1
  tmp=$(mktemp "$DIR/.$NAME.upstream.XXXXXX") || return 1
  if printf '%s\n' "$shas" > "$tmp" && mv -fT "$tmp" "$file"; then printf '%s' "$text"; return 0; fi
  rm -f "$tmp"; return 1
}
up=$(probe upstream.txt git -C "$TC" rev-list origin/master..upstream/master 2>/dev/null); uprc=$?
base="$DIR/$NAME.upstream-seen"
if [ "$uprc" != 0 ] || grep -qvE '^[0-9a-f]{40}$|^$' <<<"$up"; then blind warn upstream "upstream unreadable"
else
  total=$(grep -cE '^[0-9a-f]{40}$' <<<"$up")
  # the first baseline is written at the end, and only by a run where every probe saw and every row was filed
  if [ ! -e "$base" ]; then first_base=$(grep -E '^[0-9a-f]{40}$' <<<"$up"); facts+=("upstream $total commits not in the fork")
  else
    new=$(grep -E '^[0-9a-f]{40}$' <<<"$up" | grep -vxF -f "$base")
    if [ -n "$new" ]; then
      nnew=$(grep -c . <<<"$new")
      bump warn; facts+=("upstream $total not in the fork, $nnew new since the last run")
      # rev-list is newest first; the row lists them oldest first, the order to read them in
      oldest_first=$(tac <<<"$new")
      if row=$(upstream_row "$nnew" "$oldest_first"); then find_ "upstream:$(paste -sd, <<<"$oldest_first")" "$row"
      else facts+=("upstream: the row for the $nnew new commits could not be built (its SHA list was not written, or it does not fit a Flow line): no row, they stay new"); fi
    else facts+=("upstream $total not in the fork, 0 new"); fi
  fi
fi

# ---- open PRs that change dependencies or bring upstream code in
# Per file, from its patch first: "nopatch" when the patch is missing, empty, not an @@ hunk, carries CR, NEL, LS,
# PS or another control character (a YAML parser may break lines where a \n split does not), has a line no
# unified diff has, or changes no line; else "parse". A gated file flagged parse is then read whole at base and
# head and compared as YAML by compose-diff.py (Sen 2026-12-01, round 2 ruling: compare structures, never classify
# lines): "nodep" only when every difference sits under an allowlisted key of a service; any read, decode or
# parse failure is "dep". Only a gated file can be nodep.
PR_FILE_JQ='.[] | [.filename, (
    if (.patch | type) != "string" or (.patch | startswith("@@") | not) then "nopatch"
    elif (.patch | test("[\\r\\x{85}\\x{2028}\\x{2029}\\x00-\\x08\\x0b-\\x1f\\x7f]")) then "nopatch"
    else [.patch | splits("\n")] as $l
    | if any($l[]; test("^[^ +@\\\\-]")) then "nopatch"
      elif ([$l[] | select(test("^[-+]"))] | length) == 0 then "nopatch" else "parse" end end)] | @tsv'
COMPOSE_DIFF="$(dirname "$0")/compose-diff.py"
at() { # owner/repo path sha -> the file's bytes; non-zero when it cannot be read
  local b
  b=$(gh api "repos/$1/contents/$2?ref=$3" --jq '.content' 2>/dev/null) && [ -n "$b" ] && base64 -d <<<"$b" 2>/dev/null
}
yaml_flag() { # owner/repo path base-sha head-sha -> nodep|dep
  local d r=dep
  d=$(mktemp -d "$DIR/.$NAME.compose.XXXXXX") || { echo dep; return; }
  if [ -n "$3" ] && [ -n "$4" ] && at "$1" "$2" "$3" > "$d/base" && at "$1" "$2" "$4" > "$d/head"; then
    r=$(python3 -I "$COMPOSE_DIFF" "$d/base" "$d/head" 2>/dev/null) || r=dep
  fi
  rm -rf "$d"
  if [ "$r" = nodep ]; then echo nodep; else echo dep; fi
}
GH_TIMEOUT=${CHECK_SCAN_GH_TIMEOUT:-60}
gh_read() { # gh api args -> its output; without the proxy, under GH_TIMEOUT, tried twice. Fails with the reason in
  # $tmp/gh.why: gh's first error line (quoted spans and scheme://... words dropped, as in fetch_one) or the timeout.
  # A token shape (ghp_ gho_ ghu_ ghs_ ghr_ github_pat_) or the value after Authorization/Bearer never goes in it.
  # A URL stops at a ')' too, so "Bad Gateway (https://...)" leaves "()", which goes (else a lone "(" was left).
  # A failed try's output is never kept (row 6680d717: the 12-31 06:44 run said only "open PRs unreadable").
  local _ rc
  for _ in 1 2; do
    noproxy timeout "$GH_TIMEOUT" gh api "$@" >"$tmp/gh.out" 2>"$tmp/gh.err"; rc=$?
    [ "$rc" = 0 ] && { cat "$tmp/gh.out"; return 0; }
  done
  if [ "$rc" = 124 ]; then echo "timed out after $GH_TIMEOUT s"
  else { grep -m1 '[^[:space:]]' "$tmp/gh.err" || echo "exit $rc"; } \
    | sed -E "s/'[^']*'//g; s#[A-Za-z][A-Za-z0-9+.-]*://[^ )]*##g; s/[(] *[)]//g" \
    | sed -E 's/(gh[pousr]|github_pat)_[A-Za-z0-9_]+/[token]/g; s/(authorization|bearer)([:= ]+)(token +|bearer +)?[^ ;,]+/\1\2[redacted]/Ig' \
    | clean | tr -s ' ' | sed 's/ *$//' | cut -c1-100
  fi >"$tmp/gh.why"
  return 1
}
prs() { # owner/repo gated-regex -> "number<TAB>file<TAB>dep|nodep|nopatch" per file of every open PR; "number<TAB>(truncated)";
  # "ERR<TAB>list: reason", "ERR<TAB>#N: reason" or "ERR<TAB>#N files: reason" for a read that failed twice
  local n nums files meta want hsha bsha f flag
  nums=$(gh_read --paginate "repos/$1/pulls?state=open&per_page=100" --jq '.[].number') || { printf 'ERR\tlist: %s\n' "$(cat "$tmp/gh.why")"; return; }
  for n in $nums; do
    meta=$(gh_read "repos/$1/pulls/$n" --jq '[.changed_files, .head.sha, .base.sha] | @tsv') || { printf 'ERR\t#%s: %s\n' "$n" "$(cat "$tmp/gh.why")"; continue; }
    IFS=$'\t' read -r want hsha bsha <<<"$meta"
    files=$(gh_read --paginate "repos/$1/pulls/$n/files?per_page=100" --jq "$PR_FILE_JQ") || { printf 'ERR\t#%s files: %s\n' "$n" "$(cat "$tmp/gh.why")"; continue; }
    [ "$(grep -c . <<<"$files")" -lt "${want:-0}" ] && printf '%s\t(truncated)\n' "$n"
    while IFS=$'\t' read -r f flag; do
      [ -n "$f" ] || continue
      if [ "$flag" = parse ]; then
        if [ -n "$2" ] && [[ $f =~ $2 ]]; then flag=$(yaml_flag "$1" "$f" "$bsha" "$hsha"); else flag=dep; fi
      fi
      printf '%s\t%s\t%s\n' "$n" "$f" "$flag"
    done <<<"$files"
  done
}
# repo:slug:files that count:files that count unless compose-diff reads them nodep ("" = none)
for pair in "teamclaude:jphein/teamclaude:^(package[.]json|package-lock[.]json)$:" "forge-gateway:jphein/forge-gateway:^(deploy/compose[.]yaml|go[.]mod|go[.]sum)$:^deploy/compose[.]yaml$"; do
  repo=${pair%%:*}; rest=${pair#*:}; slug=${rest%%:*}; rest=${rest#*:}; pat=${rest%:*}; gated=${rest##*:}
  out=$(probe "prs-$repo.txt" prs "$slug" "$gated")
  # the first unreadable read is named: "open PRs unreadable (#N files: reason)"; a bare ERR (a fixture) names nothing
  err=$(grep -m1 -E $'^ERR($|\t)' <<<"$out"); err=${err#ERR}; err=${err#$'\t'}
  grep -qE $'^ERR($|\t)' <<<"$out" && blind warn "prs:$repo" "$repo open PRs unreadable${err:+ ($err)}"
  # a gated file counts unless its flag is exactly nodep: a missing or odd flag counts (fail toward a row)
  hits=$(awk -F'\t' -v p="$pat" -v g="$gated" '($2 ~ p && !(g != "" && $2 ~ g && $3 == "nodep")) || $2 == "(truncated)" {print $1}' <<<"$out" | grep -E '^[0-9]+$' | sort -un | tr '\n' ' ' | sed 's/ $//')
  if [ -n "$hits" ]; then
    bump warn; facts+=("$repo dependency PRs open: $(sed 's/[0-9]\+/#&/g' <<<"$hits")")
    for n in $hits; do find_ "pr:$repo:$n" "security-scan: $slug PR $n changes dependencies (or has more files than the API lists): read the upstream diff of each bump before it merges"; done
  fi
done
upstream_prs() { # PR numbers whose commits include an upstream commit (or cannot all be listed); "ERR<TAB>list: reason",
  # "ERR<TAB>#N: reason" or "ERR<TAB>#N commits: reason" for a read that failed twice (gh_read: retried once, no proxy,
  # under GH_TIMEOUT; 2027-01-01 06:43 one transient failure read as a blind check)
  local n nums shas want
  nums=$(gh_read --paginate "repos/jphein/teamclaude/pulls?state=open&per_page=100" --jq '.[].number') || { printf 'ERR\tlist: %s\n' "$(cat "$tmp/gh.why")"; return; }
  for n in $nums; do
    want=$(gh_read "repos/jphein/teamclaude/pulls/$n" --jq '.commits') || { printf 'ERR\t#%s: %s\n' "$n" "$(cat "$tmp/gh.why")"; continue; }
    shas=$(gh_read --paginate "repos/jphein/teamclaude/pulls/$n/commits?per_page=100" --jq '.[].sha') || { printf 'ERR\t#%s commits: %s\n' "$n" "$(cat "$tmp/gh.why")"; continue; }
    # the commits endpoint stops at 250: a longer PR counts as bringing upstream in until read by hand
    if [ "$(grep -c . <<<"$shas")" -lt "${want:-0}" ]; then echo "$n"; continue; fi
    while read -r s; do
      [ -n "$s" ] && git -C "$TC" merge-base --is-ancestor "$s" upstream/master 2>/dev/null && { echo "$n"; break; }
    done <<<"$shas"
  done
}
upr=$(probe upstream-prs.txt upstream_prs)
# the first unreadable read is named, as for the PR lists; a bare ERR (a fixture) names nothing
uerr=$(grep -m1 -E $'^ERR($|\t)' <<<"$upr"); uerr=${uerr#ERR}; uerr=${uerr#$'\t'}
grep -qE $'^ERR($|\t)' <<<"$upr" && blind warn upstream-prs "teamclaude upstream-PR check unreadable${uerr:+ ($uerr)}"
for n in $(grep -E '^[0-9]+$' <<<"$upr" | sort -un); do
  bump warn; facts+=("teamclaude PR #$n brings upstream commits")
  find_ "upr:$n" "security-scan: jphein/teamclaude PR $n brings upstream commits in (or has more than the API lists): read the whole upstream diff before it merges"
done

# ---- running vs repo: every file of the VM checkout, hashed where it runs, against the merged commit's tree
# The VM prints, for every file under its checkout except .git (dotfiles included), its git mode and blob id
# (git hash-object --no-filters: a hash of the bytes, not a read of the VM's index or HEAD); this side lists the same
# for the commit the VM names with git ls-tree -r. Any file added, removed, changed or re-moded is tainted.
vm() {
  # The node's start comes from /proc/<pid>/stat field 22 (ticks after boot) + btime: the /proc/<pid> directory's
  # own mtime is when procfs made the inode, which can be later than the start.
  # PAT, the proxy's command-line regex, arrives on stdin as the script's first line, never in argv: in argv, this
  # script's own shell would match it under pgrep -f. Every match is counted (the expected set is exactly one), and
  # the start time is the oldest match's, so an orphan from an earlier deploy (2026-11-15) is the one compared.
  case $VM_PROC in *"'"*) return 1 ;; esac
  { printf "PAT='%s'\n" "$VM_PROC"; cat <<'EOS'
cd "$1" 2>/dev/null || exit 1
echo "HEAD $(git rev-parse HEAD 2>/dev/null)"
echo "PROCS $(pgrep -f -- "$PAT" 2>/dev/null | grep -c .)"
pid=$(pgrep -o -f -- "$PAT" 2>/dev/null | head -1)
start=""
[ -n "$pid" ] && echo "PROC $pid"
if [ -n "$pid" ] && [ -r "/proc/$pid/stat" ]; then
  bt=$(awk '$1 == "btime" {print $2}' /proc/stat)
  st=$(sed 's/.*) //' "/proc/$pid/stat" | awk '{print $20}')
  start=$((bt + st / 100)); echo "START $start"
fi
find . -path ./.git -prune -o \( -type f -o -type l \) -print | sed 's|^\./||' | sort | while IFS= read -r p; do
  if [ -L "$p" ]; then m=120000; b=$(printf %s "$(readlink "$p")" | git hash-object --stdin)
  else if [ -x "$p" ]; then m=100755; else m=100644; fi; b=$(git hash-object --no-filters "$p"); fi
  echo "FILE $m $b $p"
  [ -n "$start" ] && [ ! -L "$p" ] && [ "$(stat -c %Y "$p")" -gt "$start" ] && echo "NEWER $p"
done
echo "NODE $( (/opt/node/bin/node --version || node --version) 2>/dev/null)"
EOS
  } | $VM_RUN "$VM_DIR"
}
expected_files() { # commit -> "FILE mode blob path" for every file of its tree
  git -C "$TC" ls-tree -r --full-tree "$1" 2>/dev/null | awk -F'\t' '{ split($1, a, " "); if (a[2] == "blob") print "FILE " a[1] " " a[3] " " $2 }'
}
out=$(probe vm.txt vm)
head_=$(awk '$1 == "HEAD" {print $2}' <<<"$out" | grep -E '^[0-9a-f]{40}$')
if [ -z "$head_" ] || ! grep -q '^FILE ' <<<"$out"; then blind warn vm "VM checkout unreadable"
else
  node=$(awk '$1 == "NODE" {print $2}' <<<"$out" | clean)
  f="VM ${head_:0:7}${node:+ $node}"; f0=$f
  # The expected set, named up front: one proxy process, `node src/index.js server`, with a readable start time.
  # Not running (or no start time) is a fail, never a clean inventory (Sen's ruling on #98, point 1).
  procs=$(awk '$1 == "PROCS" {print $2}' <<<"$out" | grep -E '^[0-9]+$')
  if ! grep -qE '^PROC [0-9]+$' <<<"$out" || ! grep -qE '^START [0-9]+$' <<<"$out"; then
    bump fail; f+=" proxy (node src/index.js server) NOT running"
    find_ "vm:noproc:$(date +%F)" "security-scan: on the VM the expected proxy process (node src/index.js server) is not running, or its start time is unreadable: check the teamclaude service"
  elif [ "${procs:-0}" != 1 ]; then
    bump fail; f+=" ${procs:-?} proxy processes (expected exactly 1)"
    find_ "vm:procs:$(date +%F)" "security-scan: on the VM ${procs:-?} processes match the proxy (expected exactly 1): an orphan from an earlier deploy may still hold old code (2026-11-15); find and stop the extra one with notice"
  fi
  if ! git -C "$TC" merge-base --is-ancestor "$head_" origin/master 2>/dev/null; then
    bump fail; f+=" NOT on master"
    find_ "vm:head:$head_" "security-scan: the VM proxy names commit $head_, which is not on origin/master: find who deployed it, then deploy a merged commit"
  elif ! want=$(expected_files "$head_") || [ -z "$want" ]; then
    blind fail vm-tree "VM ${head_:0:7}: its tree is unreadable here"; f+=" (tree unreadable)"
  else
    # path = everything after the third field, so a path with spaces stays whole
    diffs=$(diff <(grep '^FILE ' <<<"$out" | sort -k4) <(sort -k4 <<<"$want") \
      | awk '/^[<>] FILE / { $1 = $2 = $3 = $4 = ""; sub(/^ +/, ""); print }' | sort -u | head -20 | clean)
    if [ -n "$diffs" ]; then
      bump fail; f+=" tainted: $diffs"
      find_ "vm:files:$(md5sum <<<"$diffs" | cut -c1-12)" "security-scan: VM teamclaude files differ from merged commit ${head_:0:9} ($diffs): read the changes, then restore the merged tree"
    fi
  fi
  newer=$(awk '$1 == "NEWER" { $1 = ""; sub(/^ +/, ""); print }' <<<"$out" | head -20 | clean)
  if [ -n "$newer" ]; then bump warn; f+=" files newer than the running node: $newer"
    find_ "vm:newer:$(md5sum <<<"$newer" | cut -c1-12)" "security-scan: VM files changed after the proxy started ($newer): what runs is not what is on disk; restart it with notice"; fi
  [ "$f" = "$f0" ] && f+=" proxy running, files = merged tree ($(grep -c '^FILE ' <<<"$out") files)"
  facts+=("$f")
fi

# ---- forge containers: each one's runtime digests against ITS OWN service's pin in compose
docker_probe() {
  $DOCKER_RUN <<'EOS'
for c in $(docker ps -q --filter name=forge-); do
  n=$(docker inspect -f '{{.Name}}' "$c"); id=$(docker inspect -f '{{.Image}}' "$c")
  s=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$c")
  echo "$n ${s:--} $id $(docker image inspect -f '{{join .RepoDigests " "}}' "$id" 2>/dev/null)"
done
EOS
}
# "service image@sha256:..." for every service whose image is pinned by digest
# (a service line may carry a trailing comment: `  redis: # holds ...`; any other 2-space key starts a new service)
pins=$(awk '/^services:/ { s = 1; next } /^[^ #]/ { s = 0 } s && /^  [^ #]/ { svc = ""; if ($0 ~ /^  [A-Za-z0-9_.-]+: *(#.*)?$/) { svc = $1; sub(/:$/, "", svc) } }
            s && svc != "" && /^    image: *[^ ]+@sha256:[0-9a-f]{64}/ { print svc, $2 }' <<<"$compose")
# every service in compose, pinned or not: the expected set (Sen's ruling on #98, point 2)
svcs=$(awk '/^services:/ { s = 1; next } /^[^ #]/ { s = 0 } s && /^  [A-Za-z0-9_.-]+: *(#.*)?$/ { v = $1; sub(/:$/, "", v); print v }' <<<"$compose" | sort -u)
run=$(probe docker.txt docker_probe | grep '^/')
if [ -z "$svcs" ] || [ -z "$run" ]; then blind warn docker "forge containers or compose services unreadable"
else
  bad=""
  # a service that is unpinned or has no running container is a fail, never a smaller clean inventory
  for s in $svcs; do
    [ "$(awk -v s="$s" '$1 == s' <<<"$pins" | grep -c .)" = 1 ] || bad+="${s}=unpinned "
    awk -v s="$s" '$2 == s' <<<"$run" | grep -q . || bad+="${s}=not-running "
  done
  while read -r cname svc cid rds; do
    pin=$(awk -v s="$svc" '$1 == s {print $2}' <<<"$pins")
    ok=no
    if [ -n "$pin" ] && [ "$(grep -c . <<<"$pin")" = 1 ]; then   # no pin, or two for one service: not a match
      for d in $rds; do [ "$d" = "$pin" ] && ok=yes; done
      [ "${pin##*@}" = "$cid" ] && ok=yes   # an image store whose image id is the manifest digest
    fi
    [ "$ok" = yes ] || bad+="${cname#/}(${svc})=${cid#sha256:} "
  done <<<"$run"
  bad=$(cut -c1-200 <<<"$bad" | clean)
  covered=$(tr '\n' ' ' <<<"$svcs" | sed 's/ $//' | clean)
  if [ -n "$bad" ]; then bump fail; facts+=("forge services ($covered) NOT all on their pins: $bad")
    find_ "image:$(md5sum <<<"$bad" | cut -c1-12)" "security-scan: ubox0 forge services ($covered) are not each running their own pinned digest from forge-gateway compose ($bad): find who pulled or stopped them; redeploy the pinned digests"
  else facts+=("forge services ($covered): each running its pin"); fi
fi

# ---- findings become rows, once each
# An upstream commit joins the baseline only once its row is filed. A blind:* key leaves the filed list on a run
# where its probe saw again, so the next outage files a new row.
filed="$DIR/$NAME.filed"; touch "$filed" 2>/dev/null
# A Flow row is one line of at most 300 characters (lib.sh check_flow_row): a longer one was refused every run, and the
# finding never became a row (2026-12-15: the image-pin row, ~380 characters with four digests).
nf=0; failed_rows=0; keys=""; why=""
for item in "${finds[@]}"; do
  key=${item%%$'\t'*}; text=$(check_flow_row "${item#*$'\t'}"); keys+="$key"$'\n'
  if ! grep -qxF "$key" "$filed" 2>/dev/null; then
    # stdout is dropped; stderr is kept, so a refusal names its reason on the line (a known one only: check_flow_reason)
    err=$( { if [ -n "${CHECK_SCAN_FLOW:-}" ]; then $CHECK_SCAN_FLOW "$text"; else flow --who teamclaude order teamclaude "$text"; fi; } 2>&1 >/dev/null ); rc=$?
    if [ "$rc" = 0 ]; then
      printf '%s\n' "$key" >> "$filed"; nf=$((nf + 1))
    else
      failed_rows=$((failed_rows + 1)); [ -n "$why" ] || why=$(check_flow_reason "$rc" "$err"); continue
    fi
  fi
  case $key in upstream:*) tr ',' '\n' <<<"${key#upstream:}" >> "$base" ;; esac
done
grep -v '^blind:' "$filed" > "$filed.tmp" 2>/dev/null; grep '^blind:' "$filed" 2>/dev/null | grep -xF -f <(printf '%s' "$keys" | grep '^blind:') >> "$filed.tmp"
mv -f "$filed.tmp" "$filed"
[ "$failed_rows" -gt 0 ] && { bump warn; facts+=("$failed_rows rows could not be filed (${why:+$why; }retried next run; this one cannot be a row)"); }
# the first upstream baseline: only from a run where every probe saw and every row was filed
if [ -n "${first_base+x}" ]; then
  if [ "$blind" = 0 ] && [ "$failed_rows" = 0 ]; then printf '%s\n' "$first_base" > "$base"; facts+=("upstream baseline recorded")
  else facts+=("upstream baseline not recorded: the run was incomplete"); fi
fi
fact=$(IFS=';'; echo "${facts[*]}" | sed 's/;/; /g; s/;  /; /g')   # a fact's own '; ' stays single-spaced
check_emit "$NAME" "$status" "$fact; rows filed $nf, at $(check_now)" "$NEXT"
