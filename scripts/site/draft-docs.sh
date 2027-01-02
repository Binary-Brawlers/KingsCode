#!/usr/bin/env bash
# Lets Claude Code draft the docs for $VERSION, starting from what they cover now ($SINCE), and
# writes its summary to the file given as $1. Signs in with SUBSCRIPTION_TOKEN (from
# `claude setup-token`) or API_KEY; without either it uses the sign-in on this computer.
set -euo pipefail

summary=${1:?Give a file for the summary}
: "${VERSION:?}" "${SINCE:?}"
cd "$(dirname "$0")/../.."

if [ -n "${SUBSCRIPTION_TOKEN:-}" ]; then
  export CLAUDE_CODE_OAUTH_TOKEN=$SUBSCRIPTION_TOKEN
elif [ -n "${API_KEY:-}" ]; then
  export ANTHROPIC_API_KEY=$API_KEY
elif [ "${GITHUB_ACTIONS:-}" = true ]; then
  echo '::error::Add the CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY secret to the "docs" environment. See "Website and docs" in docs/releasing.md.'
  exit 1
fi
unset SUBSCRIPTION_TOKEN API_KEY

# Anything not allowed here is refused. Edit rules cover every tool that writes files.
{
  cat scripts/site/draft-docs.md
  printf '\n---\n\nVERSION=%s\nSINCE=%s\n' "$VERSION" "$SINCE"
} | claude --print \
  --model opus \
  --max-budget-usd 25 \
  --no-session-persistence \
  --setting-sources project \
  --strict-mcp-config \
  --permission-mode dontAsk \
  --tools "Read,Grep,Glob,Edit,Write,Bash" \
  --allowedTools "Read(./**)" "Grep" "Glob" "Edit(./apps/marketing/content/docs/**)" \
  "Bash(git log:*)" "Bash(git show:*)" "Bash(git diff:*)" \
  --disallowedTools "Read(//proc/**)" "Bash(git * --output*)" "Bash(git * --ext-diff*)" "Bash(git * --no-index*)" \
  > "$summary"

test -s "$summary"
