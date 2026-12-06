#!/bin/sh
# Pulls new commits of the installed branch and updates Automaton (run by automaton-autoupdate.timer).
# Settings (budget, workers, model) live in the config and are kept.
set -e
DIR="/opt/automaton"
BRANCH="$(cat /etc/automaton-branch 2>/dev/null || echo claude/standalone-mode)"
cd "$DIR"
REMOTE="$(git ls-remote origin "refs/heads/$BRANCH" | cut -f1)"
LOCAL="$(git rev-parse HEAD)"
if [ -z "$REMOTE" ] || [ "$REMOTE" = "$LOCAL" ]; then
  exit 0
fi
echo "Auto-update $BRANCH: $LOCAL -> $REMOTE"
BRANCH="$BRANCH" sh "$DIR/scripts/update-standalone.sh"
