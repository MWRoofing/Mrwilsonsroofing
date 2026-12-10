#!/usr/bin/env bash
# TradeUp OS identity setup (playbook 10b, spec 22.1). Run once per clone:
#   bash tools/identity/setup.sh
# Sets the repo-local commit identity, turns off any inherited commit signing,
# and installs the commit-msg and pre-push hooks that reject other identities,
# banned trailers and tool names. Instructions alone are not enough; the hooks
# and the CI gate are the enforcement.
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"
IDENTITY_FILE="tools/identity/identity.json"
NAME="$(node -e 'console.log(require(process.argv[1]).name)' "$ROOT/$IDENTITY_FILE")"
EMAIL="$(node -e 'console.log(require(process.argv[1]).email)' "$ROOT/$IDENTITY_FILE")"

git config user.name "$NAME"
git config user.email "$EMAIL"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath tools/identity/hooks
chmod +x tools/identity/hooks/*

echo "identity: $NAME <$EMAIL>"
echo "hooks:    tools/identity/hooks (commit-msg, pre-push)"
echo "signing:  off for this repository"
