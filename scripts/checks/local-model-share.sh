#!/usr/bin/env bash
# CHECK local-model-share: local-first on the forge gateway (LiteLLM), weekly (docs/CHECKS.md; Flow 208a8b03).
#   For every alias the gateway's routing marks `mechanical: true` (its chain must start on a local model), the share
#   of the last 7 days' successful calls that a local model served, and how many a paid provider served.
#   ok:   no mechanical call was served by a paid provider. A fallback to a credit provider (nebius, bedrock) lowers
#         the local share and is named on the line, but is not paid.
#   warn: a call was served by a deployment the routing cannot place (no provider/ prefix, not an alias it knows).
#   fail: a mechanical call was served by a paid provider (anthropic, foundry), directly or through an alias whose
#         chain starts on one; or the database cannot be read, answers cut off or malformed; or the routing names no
#         mechanical alias (an unreadable file reads the same); or no gateway host is configured.
# Which alias a call asked for: model_group, or, for a call the router moved on by fallback, original_model_group.
# Both are router-owned (LiteLLM strips them from a client's request body; see forge-keys.sh), and the origin is
# trusted only when attempted_fallbacks >= 1, as in forge-keys. What served it: model_group, a deployment named
# <provider>/<model> (the gateway renders every deployment that way), or an alias, whose first chain entry serves.
# Read-only: one SELECT batch through psql inside forge-db-1, over ssh to the gateway's docker host. No key, key hash
# or token is selected; names are reduced to [A-Za-z0-9._:/-] in SQL, so a | or a newline in one cannot break the
# protocol.
# The host is not in this public repo: FORGE_DB_HOST, else the one line of ~/.config/teamclaude-checks/forge-db-host.
# Only a host name is read from that file (letters, digits, . and -, not starting with -), never shell or environment,
# so it cannot set a test seam (the units take no variables from outside; test/checks-install.test.js).
# Inputs: CHECK_LMS_ROUTING (default: the gateway checkout's registry/routing.yaml, the seed of the live routing), and
#         for tests CHECK_LMS_PSQL (a command that reads SQL on stdin and prints psql -At -F '|' output).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=local-model-share
NEXT="next run Monday 05:20, after forge-models · owner: the gateway checks (docs/CHECKS.md)"
LOCAL_PROVIDERS=" local "
PAID_PROVIDERS=" anthropic foundry "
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
SELECT 'CALL',
       regexp_replace(CASE WHEN coalesce(s.metadata::jsonb ->> 'attempted_fallbacks', '') ~ '^[1-9][0-9]*$'
                            AND coalesce(s.metadata::jsonb ->> 'original_model_group', '') <> ''
                           THEN s.metadata::jsonb ->> 'original_model_group' ELSE s.model_group END,
                      '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(s.model_group, '[^A-Za-z0-9._:/-]', '?', 'g'), count(*)
  FROM "LiteLLM_SpendLogs" s
 WHERE s."startTime" > now() - interval '7 days' AND s.status = 'success' AND coalesce(s.model_group, '') <> ''
 GROUP BY 2, 3;
SELECT 'END';
SQL
) || check_emit "$NAME" fail "cannot read the gateway database (forge-db-1) at $(check_now)" "$NEXT"
# a cut-off answer must not read as "all local": END exactly once and last; every other row CALL|asked|served|n with
# n at most 18 digits (bash compares it as a number; see forge-keys.sh)
N='[0-9]{1,18}'
{ [ "$(tail -n 1 <<<"$out")" = END ] && [ "$(grep -cx 'END' <<<"$out")" = 1 ] \
  && ! grep -vqE "^(END|CALL\|[^|]+\|[^|]+\|$N)$" <<<"$out"; } \
  || check_emit "$NAME" fail "gateway database answered incompletely or malformed at $(check_now)" "$NEXT"

provider_of() { # served name -> its provider, or "" when the routing cannot place it
  local s=$1
  case $s in */*) printf '%s' "${s%%/*}"; return ;; esac
  [ -n "${first[$s]:-}" ] && case ${first[$s]} in */*) printf '%s' "${first[$s]%%/*}" ;; esac
}
declare -A total=() loc=() paid=()
unknown=(); paidnames=()
while IFS='|' read -r tag asked served n; do
  [ "$tag" = CALL ] && [ -n "${mech[$asked]:-}" ] || continue
  total[$asked]=$(( ${total[$asked]:-0} + n ))
  p=$(provider_of "$served")
  if [ -z "$p" ]; then unknown+=("$asked→$served ×$n")
  elif [[ "$LOCAL_PROVIDERS" == *" $p "* ]]; then loc[$asked]=$(( ${loc[$asked]:-0} + n ))
  elif [[ "$PAID_PROVIDERS" == *" $p "* ]]; then paid[$asked]=$(( ${paid[$asked]:-0} + n )); fi
done <<<"$out"

parts=()
for a in $aliases; do
  t=${total[$a]:-0}
  if [ "$t" -eq 0 ]; then parts+=("$a no calls"); continue; fi
  parts+=("$a local $(( ${loc[$a]:-0} * 100 / t ))% of $t (paid ${paid[$a]:-0})")
  [ "${paid[$a]:-0}" -gt 0 ] && paidnames+=("$a ×${paid[$a]}")
done
status=ok; why=()
[ ${#unknown[@]} -gt 0 ] && { status=warn; why+=("served by a deployment of unknown provider: $(IFS=,; echo "${unknown[*]}" | sed 's/,/, /g')"); }
[ ${#paidnames[@]} -gt 0 ] && { status=fail; why+=("paid calls on a mechanical alias: $(IFS=,; echo "${paidnames[*]}" | sed 's/,/, /g')"); }
fact="mechanical aliases, last 7 days: $(IFS=';'; echo "${parts[*]}" | sed 's/;/, /g')"
[ ${#why[@]} -gt 0 ] && fact="$(IFS=';'; echo "${why[*]}" | sed 's/;/; /g'); $fact"
check_emit "$NAME" "$status" "$fact, at $(check_now)" "$NEXT"
