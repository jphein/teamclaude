#!/usr/bin/env bash
# CHECK forge-keys: the forge gateway's (LiteLLM on ubox0) virtual keys, daily (docs/CHECKS.md).
#   warn: in the last 30 days a key spent on a model outside its allowlist; a key older than 30 days
#         has not been used in 30 days (prune candidate); or a key the gateway does not know (not
#         active, not deleted, not the master) spent in the last 7 days. "Spent" and "used" mean
#         status = success: LiteLLM also logs refused calls (a key denied a model) as failure rows.
#         A call the router served by fallback is not outside: the key asked for an allowed alias
#         (original_model_group) and the chain moved it on (attempted_fallbacks >= 1). Both are router-owned:
#         LiteLLM strips them from any client request body (litellm_pre_call_utils.py, the set
#         _ROUTER_RESERVED_METADATA_FIELDS, read in v1.110.4 on 2026-12-10). In case a later image stops
#         doing that, each excused call is still printed (info: alias, asked, served, count), never dropped.
#         Flow 5ca54580: dreamteam asked brief-summary, katana was down, b60-qwen36-coder served it.
#         Azure off (Flow bb66d6c8): a foundry/* model group whose newest call in the window is before AZURE_OFF
#         (the decision to turn Azure off, 2026-12-26 09:27 PST) is old history, not spend outside the allowlist:
#         the 01-01 warn listed forge-probe->foundry/* x36, all 12-02..12-26. It is printed as info (alias,
#         model, count), never dropped, and it ages out of the 30-day window by itself. A foundry call at or
#         after the moment warns as before; so does every other OUT row, however old. Each OUT row carries its
#         group's newest call (epoch seconds), so the count of a group with calls on both sides is its whole
#         30 days, and it warns.
#   info: refused calls in 7 days by keys that are not active, and how many by deleted keys (someone
#         trying a revoked key shows here); this alone does not warn. The status page's wrong-token probe
#         (status.realm.watch checks.json: Bearer wrong on /v1/models every 5 min, proving the edge
#         forwards Authorization) is counted apart: about 288 refused calls a day that are meant to be
#         refused (Flow 5ca54580). It is matched by sha256 of the literal token, computed in SQL, so it
#         names the token, not the caller: anyone sending that token lands there too, and a count over
#         PROBE_MAX (well above the probe rate) warns.
#   fail: the gateway's database cannot be read
# Read-only: one SELECT batch through psql inside forge-db-1. Key hashes are LiteLLM's sha256 of
# the key, never a key; the line names aliases only. Aliases and model names are reduced to
# [A-Za-z0-9._:/-] in SQL (anything else becomes ?), so a | or a newline in one cannot break the
# row protocol below.
# Inputs (tests): CHECK_FORGE_PSQL (a command that reads SQL on stdin and prints psql -At output).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=forge-keys
NEXT="next run tomorrow 07:20 · owner teamclaude lane (gateway: palace-nemotron)"
psql_cmd() {
  if [ -n "${CHECK_FORGE_PSQL:-}" ]; then $CHECK_FORGE_PSQL; return; fi
  timeout 90 ssh -o BatchMode=yes -o ConnectTimeout=8 ubox0 \
    "docker exec -i forge-db-1 sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U \"\$POSTGRES_USER\" -d \"\${POSTGRES_DB:-\$POSTGRES_USER}\" -At -F \"|\"'"
}
out=$(psql_cmd <<'SQL' 2>/dev/null
SELECT 'KEYS', count(*) FROM "LiteLLM_VerificationToken";
SELECT 'OUT', regexp_replace(coalesce(t.key_alias, ''), '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(s.model_group, '[^A-Za-z0-9._:/-]', '?', 'g'), count(*),
       extract(epoch FROM max(s."startTime"))::bigint       -- the group's newest call (AZURE_OFF above)
  FROM "LiteLLM_SpendLogs" s JOIN "LiteLLM_VerificationToken" t ON t.token = s.api_key
 WHERE s."startTime" > now() - interval '30 days' AND coalesce(s.model_group, '') <> '' AND s.status = 'success'
   AND coalesce(array_length(t.models, 1), 0) > 0           -- an empty list is unrestricted in LiteLLM
   AND NOT ('all-proxy-models' = ANY(array_remove(coalesce(t.models, '{}'), NULL)))   -- NULL elements dropped: x = ANY
   AND NOT (s.model_group = ANY(array_remove(coalesce(t.models, '{}'), NULL)))        -- of a list holding NULL is NULL
   AND NOT (coalesce(s.metadata::jsonb ->> 'attempted_fallbacks', '') ~ '^[1-9][0-9]*$'
            AND coalesce(s.metadata::jsonb ->> 'original_model_group', '') = ANY(array_remove(coalesce(t.models, '{}'), NULL)))
 GROUP BY 2, 3;
SELECT 'FALLBACK', regexp_replace(coalesce(t.key_alias, ''), '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(s.metadata::jsonb ->> 'original_model_group', '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(s.model_group, '[^A-Za-z0-9._:/-]', '?', 'g'), count(*)
  FROM "LiteLLM_SpendLogs" s JOIN "LiteLLM_VerificationToken" t ON t.token = s.api_key
 WHERE s."startTime" > now() - interval '30 days' AND coalesce(s.model_group, '') <> '' AND s.status = 'success'
   AND coalesce(array_length(t.models, 1), 0) > 0
   AND NOT ('all-proxy-models' = ANY(array_remove(coalesce(t.models, '{}'), NULL)))
   AND NOT (s.model_group = ANY(array_remove(coalesce(t.models, '{}'), NULL)))
   AND coalesce(s.metadata::jsonb ->> 'attempted_fallbacks', '') ~ '^[1-9][0-9]*$'
   AND coalesce(s.metadata::jsonb ->> 'original_model_group', '') = ANY(array_remove(coalesce(t.models, '{}'), NULL))
 GROUP BY 2, 3, 4;
SELECT 'IDLE', regexp_replace(coalesce(t.key_alias, ''), '[^A-Za-z0-9._:/-]', '?', 'g')
  FROM "LiteLLM_VerificationToken" t
 WHERE t.created_at < now() - interval '30 days'
   AND NOT EXISTS (SELECT 1 FROM "LiteLLM_SpendLogs" s WHERE s.api_key = t.token AND s.status = 'success' AND s."startTime" > now() - interval '30 days');
SELECT 'UNKNOWN', count(*), count(DISTINCT s.api_key)
  FROM "LiteLLM_SpendLogs" s
 WHERE s."startTime" > now() - interval '7 days' AND s.status = 'success' AND coalesce(s.api_key, '') NOT IN ('', 'litellm_proxy_master_key')
   AND NOT EXISTS (SELECT 1 FROM "LiteLLM_VerificationToken" t WHERE t.token = s.api_key)
   AND NOT EXISTS (SELECT 1 FROM "LiteLLM_DeletedVerificationToken" d WHERE d.token = s.api_key);
SELECT 'REFUSED', count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM "LiteLLM_VerificationToken" t WHERE t.token = s.api_key)),
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "LiteLLM_DeletedVerificationToken" d WHERE d.token = s.api_key))
  FROM "LiteLLM_SpendLogs" s
 WHERE s."startTime" > now() - interval '7 days' AND s.status <> 'success' AND coalesce(s.api_key, '') NOT IN ('', 'litellm_proxy_master_key')
   AND s.api_key <> encode(sha256(convert_to('wrong', 'UTF8')), 'hex');
SELECT 'PROBE', count(*)
  FROM "LiteLLM_SpendLogs" s
 WHERE s."startTime" > now() - interval '7 days' AND s.status <> 'success'
   AND s.api_key = encode(sha256(convert_to('wrong', 'UTF8')), 'hex');
SELECT 'END';
SQL
) || check_emit "$NAME" fail "cannot read the gateway database (forge-db-1 on ubox0) at $(check_now)" "$NEXT"
# a cut-off answer must not read as "nothing wrong": END exactly once and last; exactly one KEYS, UNKNOWN, REFUSED and
# PROBE row; every other row OUT|…|…|n|epoch, FALLBACK|…|…|…|n or IDLE|…; every count at most 18 digits, so bash compares
# it as a number (a 19-digit value overflows [ -gt ] and would leave status ok; xreview r1 of PR 129)
N='[0-9]{1,18}'
one() { [ "$(grep -cE "$1" <<<"$out")" = 1 ]; }
{ [ "$(tail -n 1 <<<"$out")" = END ] && [ "$(grep -cx 'END' <<<"$out")" = 1 ] \
  && one "^KEYS\|$N$" && one "^UNKNOWN\|$N\|$N$" && one "^REFUSED\|$N\|$N$" && one "^PROBE\|$N$" \
  && ! grep -vqE "^(END|KEYS\|$N|UNKNOWN\|$N\|$N|REFUSED\|$N\|$N|PROBE\|$N|OUT\|[^|]*\|[^|]*\|$N\|$N|FALLBACK\|[^|]*\|[^|]*\|[^|]*\|$N|IDLE\|[^|]*)$" <<<"$out"; } \
  || check_emit "$NAME" fail "gateway database answered incompletely or malformed at $(check_now)" "$NEXT"
keys=$(sed -n 's/^KEYS|//p' <<<"$out")
AZURE_OFF=1798306020   # 2026-12-26 09:27 PST, when Azure was turned off: foundry/* calls before it are history (see the header)
AZURE_OFF_TEXT="2026-12-26 09:27 PST"
azoff=$(awk -F'|' -v off="$AZURE_OFF" '$1=="OUT" && $3 ~ /^foundry\// && $5 + 0 < off {printf "%s%s→%s ×%s", (n++ ? ", " : ""), ($2 == "" ? "(no alias)" : $2), $3, $4}' <<<"$out")
out=$(awk -F'|' -v off="$AZURE_OFF" '!($1=="OUT" && $3 ~ /^foundry\// && $5 + 0 < off)' <<<"$out")
# rows are counted, not inferred from their text: an empty alias still counts, and gets a label
n_out=$(grep -c '^OUT|' <<<"$out"); n_idle=$(grep -c '^IDLE|' <<<"$out")
outside=$(awk -F'|' '$1=="OUT" {printf "%s%s→%s ×%s", (n++ ? ", " : ""), ($2 == "" ? "(no alias)" : $2), ($3 == "" ? "(no model)" : $3), $4}' <<<"$out")
fallback=$(awk -F'|' '$1=="FALLBACK" {printf "%s%s asked %s, served %s ×%s", (n++ ? ", " : ""), ($2 == "" ? "(no alias)" : $2), $3, $4, $5}' <<<"$out")
idle=$(awk -F'|' '$1=="IDLE" {printf "%s%s", (n++ ? " " : ""), ($2 == "" ? "(no alias)" : $2)}' <<<"$out")
IFS='|' read -r _ unk_rows unk_keys <<<"$(grep '^UNKNOWN|' <<<"$out")"
IFS='|' read -r _ ref_all ref_del <<<"$(grep '^REFUSED|' <<<"$out")"
probe=$(sed -n 's/^PROBE|//p' <<<"$out")
PROBE_MAX=2800   # the status page sends about 2016 a week (one per 5 min); far more is someone else using the token
status=ok; why=()
[ "$n_out" -gt 0 ] && { status=warn; why+=("spend outside allowlist: $outside"); }
[ "$n_idle" -gt 0 ] && { status=warn; why+=("unused 30 days (prune candidates): $idle"); }
[ "$unk_rows" -gt 0 ] && { status=warn; why+=("unknown keys spent: $unk_rows calls from $unk_keys keys in 7 days"); }
[ "$probe" -gt "$PROBE_MAX" ] && { status=warn; why+=("the known wrong token was refused $probe times in 7 days, over the $PROBE_MAX the status page probe accounts for"); }
fact="$keys active keys"
if [ ${#why[@]} -gt 0 ]; then fact+=", $(IFS=';'; echo "${why[*]}" | sed 's/;/; /g')"
else fact+=", none outside its allowlist, none idle 30 days, no unknown spenders"; fi
[ -n "$fallback" ] && fact+=", served by fallback in 30 days: $fallback"
[ -n "$azoff" ] && fact+=", foundry spend before Azure was turned off ($AZURE_OFF_TEXT), not counted: $azoff"
fact+=", refused calls by inactive keys in 7 days: ${ref_all:-?} (${ref_del:-?} by deleted keys), plus $probe using the known wrong token (the status page probe sends it)"
check_emit "$NAME" "$status" "$fact, at $(check_now)" "$NEXT"
