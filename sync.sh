#!/usr/bin/env bash
# dev-sync helper: GitHub is the single sync hub for 主机 + 笔记本.
#   ./sync.sh pull              # before starting work (rebase on origin/main)
#   ./sync.sh push "message"    # commit all changes + push to origin/main
#   ./sync.sh status            # short status + ahead/behind
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
case "${1:-status}" in
  pull)
    git pull --rebase origin main
    ;;
  push)
    msg="${2:?usage: sync.sh push \"commit message\"}"
    git add -A
    if git diff --cached --quiet; then echo "nothing to commit"; exit 0; fi
    git commit -m "$msg"
    git push origin main
    ;;
  status)
    git fetch origin --quiet
    git status -sb
    ;;
  *)
    echo "usage: sync.sh [pull | push \"msg\" | status]" >&2
    exit 1
    ;;
esac
