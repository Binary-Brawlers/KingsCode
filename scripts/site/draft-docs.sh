#!/usr/bin/env bash
# Lets SubQ's Savant draft the docs for $VERSION, starting from what they cover now ($SINCE), and
# writes its summary to the file given as $1. Needs OpenCode, jq and a SubQ key in SUBQ_API_KEY.
set -euo pipefail

summary=${1:?Give a file for the summary}
: "${VERSION:?}" "${SINCE:?}"
cd "$(dirname "$0")/../.."

if [ -z "${SUBQ_API_KEY:-}" ]; then
  echo '::error::Add the SUBQ_API_KEY secret to the "docs" environment. See "Website and docs" in docs/releasing.md.'
  exit 1
fi

# The agent has no command line, so it reads the history from these files. They aren't in
# .gitignore, because its search skips ignored files.
changes=docs-changes
work=$(mktemp -d)
trap 'rm -rf "$changes" "$work"' EXIT
rm -rf "$changes"
mkdir "$changes"
without_people() { sed -E '/^ *[a-z-]+-by: /Id'; }
git log --no-merges --stat=150 --format='%n%h %s%n%n%b' "v$SINCE..HEAD" | without_people > "$changes/commits.txt"
git log --no-merges --format=%h "v$SINCE..HEAD" | while read -r commit; do
  git show --format='%h %s%n%n%b' "$commit" -- . \
    ':!*.lock' ':!*pnpm-lock.yaml' ':!*.svg' ':!*/tests/*' ':!*.test.*' | without_people > "$changes/$commit.diff"
done

# Its own folders keep the settings and sessions of this computer out of the draft. opencode.json
# refuses everything except reading the repository and editing docs pages.
mkdir -p "$work/config/opencode"
cp scripts/site/opencode.json "$work/config/opencode/"
export XDG_CONFIG_HOME="$work/config" XDG_DATA_HOME="$work/data" XDG_STATE_HOME="$work/state" \
  XDG_CACHE_HOME="$work/cache"

prompt=$(cat scripts/site/draft-docs.md; printf '\n---\n\nVERSION=%s\nSINCE=%s\n' "$VERSION" "$SINCE")
opencode run --standalone --format json --model "${DOCS_MODEL:-subq/subq-savant-1.4}" "$prompt" \
  > "$work/events.jsonl" || { cat "$work/events.jsonl" >&2; exit 1; }
[ -z "${EVENTS:-}" ] || cp "$work/events.jsonl" "$EVENTS"

# The last message is the summary. A run that was cut short has none.
jq -rs 'if (map(select(.type == "step_finish")) | last | .part.reason) == "stop"
  then map(select(.type == "text")) | last | .part.text // "" else "" end' "$work/events.jsonl" > "$summary"
if ! grep -q '[^[:space:]]' "$summary"; then
  echo '::error::The agent stopped before it finished the draft.'
  exit 1
fi

# The draft and the summary become public.
if grep -rqF -e "$SUBQ_API_KEY" "$summary" apps/marketing/content/docs; then
  echo '::error::The draft contains the API key, so it was thrown away.'
  rm -f "$summary"
  exit 1
fi

jq -rs 'map(select(.type == "step_finish").part) | "Savant took \(length) steps and cost $\(map(.cost) | add * 100 | round / 100)."' "$work/events.jsonl"
