#!/usr/bin/env bash
# Collect per-ticket delivery facts from GitHub and the plan vault.
#
#   gather.sh TICKETS.json > facts.json
#
# TICKETS.json: a JSON array of objects that each have a "key" (e.g. "PROJ-123").
# Output: a JSON object keyed by ticket key:
#   { "PROJ-123": { "prs": [...], "plan": {...} | null } }
#
# Read-only. Needs gh (authenticated), jq, and optionally a plan vault.
#
# Configuration: ~/.config/workbench/config (override the path with WORKBENCH_CONFIG), plain
# shell KEY=value lines; see config.example next to this skill. Environment variables win.
#   WORKBENCH_REPOS      required: comma-separated owner/repo list to search
#   WORKBENCH_PLANS_DIR  optional: plan notes folder, searched recursively; empty skips plans
#   WORKBENCH_PROD_ENV   optional: GitHub deployment environment meaning "live" (default: production)
set -euo pipefail

TICKETS="${1:?usage: gather.sh TICKETS.json}"
CONFIG="${WORKBENCH_CONFIG:-$HOME/.config/workbench/config}"
if [[ -f "$CONFIG" ]]; then
  _keep="$(env | grep '^WORKBENCH_' || true)"
  set -a; . "$CONFIG"; set +a
  while IFS='=' read -r k v; do [[ -n "$k" ]] && export "$k=$v"; done <<<"$_keep"
fi
REPOS="${WORKBENCH_REPOS:-}"
VAULT="${WORKBENCH_PLANS_DIR:-}"
PROD_ENV="${WORKBENCH_PROD_ENV:-production}"
[[ -n "$REPOS" ]] || { echo "WORKBENCH_REPOS is not set. Copy config.example to $CONFIG and fill it in." >&2; exit 1; }

command -v gh >/dev/null && command -v jq >/dev/null || { echo "gh and jq are required" >&2; exit 1; }

# ---- release lookup, cached per repo+sha --------------------------------------------------
declare -A REL_CACHE=()
declare -A RELEASES=()   # repo -> newline list "tag publishedAt" ascending

load_releases() {
  local repo="$1"
  [[ -n "${RELEASES[$repo]:-}" ]] && return 0
  RELEASES[$repo]="$(gh release list --repo "$repo" --limit 40 --json tagName,publishedAt,isDraft \
    --jq '[.[]|select(.isDraft|not)]|sort_by(.publishedAt)|.[]|"\(.tagName) \(.publishedAt)"' 2>/dev/null || true)"
}

# Prints JSON {"tag":..., "publishedAt":..., "prodAt":...|null} for the first release holding the commit.
release_for() {
  local repo="$1" sha="$2" mergedAt="$3" k="$1:$2"
  if [[ -n "${REL_CACHE[$k]:-}" ]]; then printf '%s' "${REL_CACHE[$k]}"; return 0; fi
  load_releases "$repo"
  local out='null' tag pub st
  while read -r tag pub; do
    [[ -n "$tag" && "$pub" > "$mergedAt" ]] || continue
    st="$(gh api "repos/$repo/compare/$sha...$tag" --jq .status 2>/dev/null || true)"
    if [[ "$st" == "ahead" || "$st" == "identical" ]]; then
      # The newest production deployment of this tag has to have succeeded: that is when the
      # whole pipeline finished. An earlier step's success is not "live".
      local prod id
      id="$(gh api "repos/$repo/deployments?environment=$PROD_ENV&ref=$tag&per_page=1" --jq '.[0].id // empty' 2>/dev/null || true)"
      prod=""
      [[ -n "$id" ]] && prod="$(gh api "repos/$repo/deployments/$id/statuses" \
        --jq '[.[]|select(.state=="success")]|map(.created_at)|min // empty' 2>/dev/null || true)"
      out="$(jq -cn --arg tag "$tag" --arg pub "$pub" --arg prod "$prod" \
        '{tag:$tag, publishedAt:$pub, prodAt:(if $prod=="" then null else $prod end)}')"
      break
    fi
  done <<<"${RELEASES[$repo]}"
  REL_CACHE[$k]="$out"
  printf '%s' "$out"
}

# ---- PR facts for one ticket in one repo --------------------------------------------------
prs_for() {
  local repo="$1" key="$2" lower
  lower="$(printf '%s' "$key" | tr 'A-Z' 'a-z')"
  gh pr list --repo "$repo" --state all --search "$lower in:title,head" --limit 40 \
    --json number,title,state,isDraft,mergedAt,headRefName,mergeCommit,url 2>/dev/null \
  | jq -c --arg re "(^|[^0-9a-z])${lower}([^0-9]|\$)" \
      '[.[]|select((.title+" "+.headRefName)|ascii_downcase|test($re))]|sort_by(.number)|.[]' \
  | while read -r pr; do
      local n state sha merged rel='null' extra='{}'
      n="$(jq -r .number <<<"$pr")"; state="$(jq -r .state <<<"$pr")"
      if [[ "$state" == "MERGED" ]]; then
        sha="$(jq -r '.mergeCommit.oid' <<<"$pr")"; merged="$(jq -r .mergedAt <<<"$pr")"
        rel="$(release_for "$repo" "$sha" "$merged")"
      elif [[ "$state" == "OPEN" ]]; then
        extra="$(gh pr view "$n" --repo "$repo" --json reviewDecision,reviewRequests,reviews,statusCheckRollup 2>/dev/null \
          | jq -c '{
              reviewDecision: (.reviewDecision // ""),
              requested: [.reviewRequests[]|(.login // .name)],
              reviewers: ([.reviews[]|.author.login]|unique),
              checks: {
                fail: [.statusCheckRollup[]|select(.conclusion=="FAILURE" or .conclusion=="TIMED_OUT")]|length,
                pending: [.statusCheckRollup[]|select(.status!="COMPLETED")]|length,
                ok: [.statusCheckRollup[]|select(.conclusion=="SUCCESS")]|length,
                cancelled: [.statusCheckRollup[]|select(.conclusion=="CANCELLED")]|length
              }}' 2>/dev/null || echo '{}')"
      fi
      if [[ "$state" == "OPEN" ]]; then
        # Merge-queue kick-outs: automatic removals that did not end in a merge (e.g. failed_checks). Manual dequeues are counted separately and not as kick-outs.
        local owner="${repo%%/*}" name="${repo#*/}" kicks
        kicks="$(gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT],first:100){nodes{... on RemovedFromMergeQueueEvent{reason}}}}}}' \
          -F o="$owner" -F r="$name" -F n="$n" \
          --jq '[.data.repository.pullRequest.timelineItems.nodes[] | select(.reason != "merged")] | {total: ([.[] | select(.reason != "manual")] | length), reasons: (group_by(.reason) | map({key: .[0].reason, value: length}) | from_entries)}' 2>/dev/null || echo '{"total":0,"reasons":{}}')"
        extra="$(jq -c --argjson k "$kicks" '. + {queueKicks: $k}' <<<"$extra")"
      fi
      jq -c --arg repo "$repo" --argjson rel "$rel" --argjson extra "$extra" \
        '{repo:$repo, number, title, state, isDraft, mergedAt, url, release:$rel} + $extra' <<<"$pr"
    done
}

# ---- plan lookup and PR-map parse ---------------------------------------------------------
plan_for() {
  local key="$1" f
  [[ -n "$VAULT" && -d "$VAULT" ]] || { echo null; return; }
  f="$(find "$VAULT" -type f -iname '*plan*.md' 2>/dev/null | grep -iE "${key}([^0-9]|/)" | grep -vi 'completed plans' | head -1 || true)"
  [[ -n "$f" ]] || f="$(find "$VAULT" -type f -iname '*plan*.md' 2>/dev/null | grep -iE "${key}([^0-9]|/)" | head -1 || true)"
  [[ -n "$f" ]] || { echo null; return; }
  # Rows of the "PR map" table: | N | STATUS (...) | scope | ...
  awk -v path="$f" '
    BEGIN { inmap = 0 }
    /^##+ +PR map/ { inmap = 1; next }
    inmap && /^##+ / { inmap = 0 }
    inmap && /^\| *[0-9]+ *\|/ {
      n = $0; sub(/^\| */, "", n); sub(/ *\|.*/, "", n)
      s = $0; sub(/^\| *[0-9]+ *\| */, "", s)
      pr = ""
      if (match(s, /#[0-9]+/)) pr = substr(s, RSTART + 1, RLENGTH - 1)
      sub(/ *\|.*/, "", s); sub(/ *\(.*/, "", s); gsub(/\*/, "", s)
      printf "%s\t%s\t%s\n", n, s, pr
    }' "$f" \
  | jq -Rcn --arg path "$f" '[inputs|split("\t")|{n:(.[0]|tonumber), status:(.[1]|ascii_upcase), pr:(.[2]|if .=="" then null else tonumber end)}]
      | {path:$path, prs:.} | if (.prs|length)==0 then .+{prs:[]} else . end'
}

# ---- main ---------------------------------------------------------------------------------
result='{}'
while read -r key; do
  prs='[]'
  IFS=',' read -ra repo_list <<<"$REPOS"
  for repo in "${repo_list[@]}"; do
    chunk="$(prs_for "$repo" "$key" | jq -cs '.')"
    prs="$(jq -cn --argjson a "$prs" --argjson b "${chunk:-[]}" '$a+$b')"
  done
  plan="$(plan_for "$key")"
  result="$(jq -c --arg k "$key" --argjson prs "$prs" --argjson plan "$plan" '.[$k]={prs:$prs, plan:$plan}' <<<"$result")"
done < <(jq -r '.[].key' "$TICKETS")

printf '%s\n' "$result"
