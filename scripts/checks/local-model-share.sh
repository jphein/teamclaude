#!/usr/bin/env bash
# CHECK local-model-share: local-first on the forge gateway (LiteLLM), weekly (docs/CHECKS.md; Flow 50167443).
#   Over the last 7 days' successful calls on every alias the gateway's routing marks `mechanical: true` (its chain
#   must start on a local model): per key (its key alias; "(unknown)" when a call has none) the calls and tokens a
#   local model served and those a paid provider served, and the local share of each; then the fleet total.
#   ok:   a producer of the failed-local record (below) is listed; a local model served some of the mechanical calls;
#         and every paid call carried the record: those show as "paid after a failed local check". A fallback to a
#         credit provider (nebius, bedrock) lowers the local shares; it is neither local nor paid. No producer is
#         listed yet, so no week reads ok today.
#   warn: no producer is listed: the line says "no caller sends local-failed:<check> yet", and a paid call without the
#         record is named as below but is not red, since it could not have had one. Or no local model served any call.
#         Or nothing was measured: no successful call at all, or none on a mechanical alias. No calls is never "ok".
#   fail: a producer is listed and a mechanical call was served by a paid provider (anthropic, foundry, vertex_ai)
#         without the record, directly or through an alias whose chain starts on one; the line names each key (its key
#         alias) as "key→alias ×n calls, t tokens paid". Or, producer and record or not, a call was served by a
#         deployment of unknown provider: a provider in none of the three lists below, or a name with no provider/
#         prefix that is not an alias the routing knows. Also fail: the database cannot be read, answers cut off or
#         malformed; the routing names no mechanical alias (an unreadable file reads the same); or no gateway host is
#         configured.
# Which alias a call asked for: model_group, or, for a call the router moved on by fallback, original_model_group.
# Both are router-owned (LiteLLM strips them from a client's request body; see forge-keys.sh), and the origin is
# trusted only when attempted_fallbacks >= 1, as in forge-keys. What served it: model_group, a deployment named
# <provider>/<model> (the gateway renders every deployment that way), or an alias, whose first chain entry serves.
# The failed-local record (the rule: a paid model only after the local answer failed the task's check): the request tag
# local-failed:<check> on the paid call itself, set by the caller as metadata.tags in the request body and kept by
# LiteLLM in request_tags. It is the caller's claim: this check reads that it was made, not whether it is true.
# Which key: the key alias LiteLLM records in the call's metadata (user_api_key_alias), a name; tokens: total_tokens,
# a count. Read-only: one SELECT batch through psql inside forge-db-1, over ssh to the gateway's docker host. No key,
# key hash or token value is selected (no join to the key table); names are reduced to [A-Za-z0-9._:/-] in SQL, so a
# | or a newline in one cannot break the protocol.
# The line is held to 300 bytes (lib.sh check_flow_row's limit): the paid key→alias pairs first, then unknown
# deployments, then the keys and the fleet total, which always shows; keys that pay come first, by paid tokens. A
# list that does not fit names what fits and counts the rest ("+N more").
# The host is not in this public repo: FORGE_DB_HOST, else the one line of ~/.config/teamclaude-checks/forge-db-host.
# Only a host name is read from that file (letters, digits, . and -, not starting with -), never shell or environment,
# so it cannot set a test seam (the units take no variables from outside; test/checks-install.test.js).
# forge-models (the daily CHECK of what the gateway can reach) is named beside the counts, for its verdict only, when its
# line is there and under 2 days old. Its timer is off while Azure is off (2026-12-26, until 2027-03): the line then
# says "forge-models: absent (Azure off)". It never changes this check's counts or verdict, and a line that
# names paid or unplaced calls leaves it out: the 300 bytes are for whose calls they are.
# Inputs: CHECK_LMS_ROUTING (default: the gateway checkout's registry/routing.yaml, the seed of the live routing), and
#         for tests CHECK_LMS_PSQL (a command that reads SQL on stdin and prints psql -At -F '|' output).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=local-model-share
NEXT="next Mon 05:20 · owner: gateway checks"
LOCAL_PROVIDERS=" local "
PAID_PROVIDERS=" anthropic foundry vertex_ai "   # vertex_ai: the gateway has no credit on record for it, so it bills
CREDIT_PROVIDERS=" nebius bedrock "
# The callers that send the failed-local record, by script name. Empty: nothing sends it yet (2026-12-29). Expected first:
# local-jobs.sh, the job runner that calls these aliases through local-model.sh. Add a name here in the change that makes
# that caller send the tag, not before: from then on a paid call without it is red. (CHECK_LMS_PRODUCERS: tests only.)
PRODUCERS=""
producers=${CHECK_LMS_PRODUCERS-$PRODUCERS}
LINE_MAX=300
routing=${CHECK_LMS_ROUTING:-${FORGE_GATEWAY_DIR:-$HOME/Projects/forge-gateway}/registry/routing.yaml}

# routing.yaml is flow style, one alias a line:  <alias>: {mechanical: true|false, chain: [p/m, p/m, ...]}
# -> "<alias> <true|false> <first chain entry>" per alias
declare -A mech=() first=()
while read -r a m f; do
  [ -n "$a" ] || continue
  first[$a]=$f
  [ "$m" = true ] && mech[$a]=1
done < <(sed -nE 's/^[[:space:]]+([A-Za-z0-9._-]+):[[:space:]]*\{[[:space:]]*mechanical:[[:space:]]*(true|false)[[:space:]]*,[[:space:]]*chain:[[:space:]]*\[[[:space:]]*([A-Za-z0-9._:\/-]+).*$/\1 \2 \3/p' "$routing" 2>/dev/null)
aliases=$(printf '%s\n' "${!mech[@]}" | sort)
[ -n "$aliases" ] || check_emit "$NAME" fail "the routing names no mechanical alias ($(basename "$routing") unreadable or empty) at $(check_now)" "$NEXT"

host_file=${XDG_CONFIG_HOME:-$HOME/.config}/teamclaude-checks/forge-db-host
if [ -z "${FORGE_DB_HOST:-}" ] && [ -f "$host_file" ]; then
  IFS= read -r FORGE_DB_HOST < <(head -c 256 "$host_file"); FORGE_DB_HOST=${FORGE_DB_HOST%$'\r'}   # the first line, as it is
  [ -n "$FORGE_DB_HOST" ] || FORGE_DB_HOST=.   # an empty file is a wrong value, not "not configured"
fi
if [ -n "${FORGE_DB_HOST:-}" ] && ! [[ "$FORGE_DB_HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$ ]]; then
  check_emit "$NAME" fail "the configured gateway host is not a host name (FORGE_DB_HOST or ~/.config/teamclaude-checks/forge-db-host) at $(check_now)" "$NEXT"
fi
psql_cmd() {
  if [ -n "${CHECK_LMS_PSQL:-}" ]; then $CHECK_LMS_PSQL; return; fi
  [ -n "${FORGE_DB_HOST:-}" ] || return 64
  timeout 90 ssh -o BatchMode=yes -o ConnectTimeout=8 -- "$FORGE_DB_HOST" \
    "docker exec -i forge-db-1 sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U \"\$POSTGRES_USER\" -d \"\${POSTGRES_DB:-\$POSTGRES_USER}\" -At -F \"|\"'"
}
[ -n "${CHECK_LMS_PSQL:-}" ] || [ -n "${FORGE_DB_HOST:-}" ] \
  || check_emit "$NAME" fail "no gateway host configured (FORGE_DB_HOST): put its name in ~/.config/teamclaude-checks/forge-db-host; at $(check_now)" "$NEXT"
out=$(psql_cmd <<'SQL' 2>/dev/null
SELECT CASE WHEN EXISTS (SELECT 1
                           FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(s.request_tags::jsonb) = 'array'
                                                               THEN s.request_tags::jsonb ELSE '[]'::jsonb END) AS g(v)
                          WHERE g.v ~ '^local-failed:[a-z0-9][a-z0-9-]{0,39}$') THEN 'FAILED' ELSE 'CALL' END,
       regexp_replace(CASE WHEN coalesce(s.metadata::jsonb ->> 'attempted_fallbacks', '') ~ '^[1-9][0-9]*$'
                            AND coalesce(s.metadata::jsonb ->> 'original_model_group', '') <> ''
                           THEN s.metadata::jsonb ->> 'original_model_group' ELSE s.model_group END,
                      '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(s.model_group, '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(coalesce(s.metadata::jsonb ->> 'user_api_key_alias', ''), '[^A-Za-z0-9._:/-]', '?', 'g'),
       count(*), coalesce(sum(s.total_tokens), 0)
  FROM "LiteLLM_SpendLogs" s
 WHERE s."startTime" > now() - interval '7 days' AND s.status = 'success' AND coalesce(s.model_group, '') <> ''
 GROUP BY 1, 2, 3, 4;
SELECT 'END';
SQL
) || check_emit "$NAME" fail "cannot read the gateway database (forge-db-1) at $(check_now)" "$NEXT"
# a cut-off answer must not read as "all local": END exactly once and last; every other row
# CALL|asked|served|key alias (may be empty)|calls|tokens, or FAILED|... for the calls with a failed-local record; each
# number at most 15 digits (bash multiplies a sum by 100 for a share, and that must stay inside 64 bits)
N='[0-9]{1,15}'
{ [ "$(tail -n 1 <<<"$out")" = END ] && [ "$(grep -cx 'END' <<<"$out")" = 1 ] \
  && ! grep -vqE "^(END|(CALL|FAILED)\|[^|]+\|[^|]+\|[^|]*\|$N\|$N)$" <<<"$out"; } \
  || check_emit "$NAME" fail "gateway database answered incompletely or malformed at $(check_now)" "$NEXT"

provider_of() { # served name -> its provider, or "" when the routing cannot place it (the caller judges the provider)
  local s=$1
  case $s in */*) printf '%s' "${s%%/*}"; return ;; esac
  [ -n "${first[$s]:-}" ] && case ${first[$s]} in */*) printf '%s' "${first[$s]%%/*}" ;; esac
}
declare -A kc=() kt=() klc=() klt=() kpc=() kpt=() pcalls=() ptoks=() ucalls=() rcalls=() rtoks=()
keys=(); paidpairs=(); recpairs=(); unknownpairs=()   # first-seen; sorted below
fc=0; ft=0; flc=0; flt=0; fpc=0; fpt=0; seen=0   # seen: every successful call, on any alias
while IFS='|' read -r tag asked served key n t; do
  [ "$tag" != END ] || continue
  n=$((10#$n)); t=$((10#$t)); seen=$(( seen + n ))
  [ -n "${mech[$asked]:-}" ] || continue
  key=${key:-(unknown)}
  if [ -z "${kc[$key]+x}" ]; then keys+=("$key"); kc[$key]=0; kt[$key]=0; klc[$key]=0; klt[$key]=0; kpc[$key]=0; kpt[$key]=0; fi
  kc[$key]=$(( ${kc[$key]} + n )); kt[$key]=$(( ${kt[$key]} + t )); fc=$(( fc + n )); ft=$(( ft + t ))
  p=$(provider_of "$served")
  if [[ "$LOCAL_PROVIDERS" == *" $p "* ]]; then
    klc[$key]=$(( ${klc[$key]} + n )); klt[$key]=$(( ${klt[$key]} + t )); flc=$(( flc + n )); flt=$(( flt + t ))
  elif [[ "$PAID_PROVIDERS" == *" $p "* ]]; then
    kpc[$key]=$(( ${kpc[$key]} + n )); kpt[$key]=$(( ${kpt[$key]} + t )); fpc=$(( fpc + n )); fpt=$(( fpt + t ))
    k="$key→$asked"
    if [ "$tag" = FAILED ]; then
      [ -n "${rcalls[$k]:-}" ] || recpairs+=("$k"); rcalls[$k]=$(( ${rcalls[$k]:-0} + n )); rtoks[$k]=$(( ${rtoks[$k]:-0} + t ))
    else
      [ -n "${pcalls[$k]:-}" ] || paidpairs+=("$k"); pcalls[$k]=$(( ${pcalls[$k]:-0} + n )); ptoks[$k]=$(( ${ptoks[$k]:-0} + t ))
    fi
  elif [ -z "$p" ] || [[ "$CREDIT_PROVIDERS" != *" $p "* ]]; then   # a provider nobody classed is said, never skipped
    k="$asked→$served"; [ -n "${ucalls[$k]:-}" ] || unknownpairs+=("$k"); ucalls[$k]=$(( ${ucalls[$k]:-0} + n ))
  fi
done <<<"$out"

# forge-models' verdict, or absent: a missing, malformed or old line (its timer is off) is no reading
fm="absent (Azure off)"
fm_file=${CHECK_STATE_DIR:-$HOME/.local/state/checks}/forge-models.line
if [ -f "$fm_file" ] && [ -n "$(find "$fm_file" -mmin -2880 2>/dev/null)" ] \
  && [[ "$(head -c 400 "$fm_file" 2>/dev/null | head -n 1)" =~ ^CHECK\ forge-models\ (ok|warn|fail)\ ·\  ]]; then fm=${BASH_REMATCH[1]}; fi
at=", at $(check_now), forge-models: $fm"

note=""
[ -n "$producers" ] || note="no caller sends local-failed:<check> yet"

# no call to judge: say so. A share of nothing is not a zero and not an ok
if [ "$fc" -eq 0 ]; then
  if [ "$seen" -eq 0 ]; then why="the gateway's spend log has no successful call in 7 days"
  else why="none of the $seen successful calls in 7 days was on a mechanical alias"; fi
  check_emit "$NAME" warn "nothing measured: $why${note:+; $note}$at" "$NEXT"
fi

short() { # a number, shortened: exact below 100000, then k, then M (rounded down)
  local v=$1
  if [ "$v" -lt 100000 ]; then printf '%s' "$v"
  elif [ "$v" -lt 10000000 ]; then printf '%sk' $(( v / 1000 ))
  else printf '%sM' $(( v / 1000000 )); fi
}
pct() { [ "$2" -gt 0 ] && printf '%s%%' $(( $1 * 100 / $2 )) || printf -- '-'; }

# order: most paid tokens first, then most tokens, then the name (names hold no tab: they are reduced in SQL)
paid=(); recorded=(); unknown=(); kitems=()
while IFS=$'\t' read -r _ k; do [ -n "$k" ] && paid+=("$k ×${pcalls[$k]} calls, ${ptoks[$k]} tokens paid")
done < <(for k in "${paidpairs[@]}"; do printf '%s\t%s\n' "${ptoks[$k]}" "$k"; done | sort -t $'\t' -k1,1nr -k2,2)
while IFS=$'\t' read -r _ k; do [ -n "$k" ] && recorded+=("$k ×${rcalls[$k]} calls, ${rtoks[$k]} tokens")
done < <(for k in "${recpairs[@]}"; do printf '%s\t%s\n' "${rtoks[$k]}" "$k"; done | sort -t $'\t' -k1,1nr -k2,2)
for k in "${unknownpairs[@]}"; do unknown+=("$k ×${ucalls[$k]}"); done
while IFS=$'\t' read -r _ _ k; do
  [ -n "$k" ] || continue
  kitems+=("$k $(short "${klc[$k]}")/$(short "${kpc[$k]}") $(short "${klt[$k]}")/$(short "${kpt[$k]}") $(pct "${klc[$k]}" "${kc[$k]}")/$(pct "${klt[$k]}" "${kt[$k]}")")
done < <(for k in "${keys[@]}"; do printf '%s\t%s\t%s\n' "${kpt[$k]}" "${kt[$k]}" "$k"; done | sort -t $'\t' -k1,1nr -k2,2nr -k3,3)
FLEET="fleet total $(short "$flc")/$(short "$fpc") $(short "$flt")/$(short "$fpt") $(pct "$flc" "$fc")/$(pct "$flt" "$ft")"
KHEAD="by key, local/paid calls tokens, local %: "
status=ok
nolocal=()
[ "$flc" -eq 0 ] && { status=warn; nolocal=("no call was served by a local model"); }
named=$(( ${#paid[@]} + ${#unknown[@]} ))
[ "$named" -gt 0 ] && { status=fail; nolocal=(); at=${at%%, forge-models:*}; }
if [ -n "$note" ]; then   # nobody can have sent the record: say so, and do not blame a caller for its absence
  [ ${#unknown[@]} -gt 0 ] || status=warn
  [ ${#recorded[@]} -gt 0 ] && note="an unlisted caller sends local-failed:<check>"
  at="; $note$at"   # part of the line's fixed end, so it always shows
fi

# the fact, within the line's byte budget. Each section is "<head><item><sep><item>..."; one that runs out of room
# ends in " +N more" (N = the items not named), and one with no room at all is left out. The by-key section and its
# fleet total always show, with at least its first key: the sections before it keep room for them.
nbytes() { local LC_ALL=C s=$1; printf '%s' "${#s}"; }
room=$(( LINE_MAX - $(nbytes "CHECK $NAME $status · ") - $(nbytes "$at · $NEXT") ))
fact=""; ADDED=0
section() { # head sep reserve items...
  local head=$1 sep=$2 lim=$(( room - $3 )) cur try tail it i=0 n; shift 3; n=$#; ADDED=0
  [ "$n" -gt 0 ] || return 0
  cur="${fact:+$fact; }$head"
  for it in "$@"; do
    try=$cur; [ "$i" -gt 0 ] && try+=$sep; try+=$it
    tail=""; [ $(( n - i - 1 )) -gt 0 ] && tail=" +$(( n - i - 1 )) more"
    [ "$(nbytes "$try$tail")" -le "$lim" ] || break
    cur=$try; i=$(( i + 1 ))
  done
  if [ "$i" -eq 0 ]; then
    try="$cur+$n more"; [ "$(nbytes "$try")" -le "$lim" ] || return 0; cur=$try
  elif [ "$i" -lt "$n" ]; then cur+=" +$(( n - i )) more"; fi
  fact=$cur; ADDED=1
}
keep="; $KHEAD"   # room kept for the by-key section: its first (most paid) key, a count of the rest, the total
if [ ${#kitems[@]} -gt 0 ]; then keep+=${kitems[0]}; [ ${#kitems[@]} -gt 1 ] && keep+=" +$(( ${#kitems[@]} - 1 )) more"; keep+="; "; fi
# with the note, a line that names calls has no room for the keys too: only the fleet total follows
[ -n "$note" ] && [ $(( named + ${#recorded[@]} )) -gt 0 ] && { kitems=(); KHEAD=""; keep="; "; }
keep=$(nbytes "$keep$FLEET")
section "paid calls on a mechanical alias: " "; " "$keep" "${paid[@]}"
section "served by a deployment of unknown provider: " ", " "$keep" "${unknown[@]}"
section "paid after a failed local check: " "; " "$keep" "${recorded[@]}"
section "" "" "$keep" "${nolocal[@]}"
section "$KHEAD" "; " "$(nbytes "; $FLEET")" "${kitems[@]}"
if [ "$ADDED" = 1 ]; then fact+="; $FLEET"; else fact="${fact:+$fact; }$KHEAD$FLEET"; fi
check_emit "$NAME" "$status" "$fact$at" "$NEXT"
