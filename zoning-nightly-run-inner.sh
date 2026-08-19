#!/bin/bash
# zoning-nightly-run-inner.sh — the part of the nightly zoning automation that
# actually touches Calendar/Reminders via che-ical-mcp. Must run as a child of
# Terminal.app (invoked via zoning-nightly-run.sh's `osascript ... do script`),
# NOT directly under launchd — launchd/headless `claude -p` never gets a TCC
# grant for CheICalMCP (confirmed 2026-08-19: no dialog ever appears, and the
# headless call itself hangs indefinitely with no TTY to approve its own tool
# permission prompts). Terminal.app already has both grants (confirmed via
# TCC.db), so a process in Terminal's tree inherits them.
#
# Usage: zoning-nightly-run-inner.sh <mode> <log_file>
#   mode     — "today" or "tomorrow" (same meaning as the outer script)
#   log_file — absolute path to append output to (chosen by the outer script
#              so the filename stays consistent with the old convention)

set -euo pipefail

CLAUDE_BIN="/Users/waskarpaulino/.local/bin/claude"
CAREER_OPS="/Users/waskarpaulino/code/career-ops"
PROMPT_FILE="$CAREER_OPS/data/zoning-nightly-prompt.md"

MODE="${1:?usage: zoning-nightly-run-inner.sh <today|tomorrow> <log_file>}"
LOG_FILE="${2:?usage: zoning-nightly-run-inner.sh <today|tomorrow> <log_file>}"

if [ "$MODE" = "today" ]; then
  TARGET_DATE=$(date +%Y-%m-%d)
elif [ "$MODE" = "tomorrow" ]; then
  TARGET_DATE=$(date -v+1d +%Y-%m-%d)
else
  echo "Usage: $0 <today|tomorrow> <log_file>" >&2
  exit 1
fi

cd "$CAREER_OPS"

if [ ! -f "$PROMPT_FILE" ]; then
  echo "FAILURE: prompt file missing at $PROMPT_FILE" >>"$LOG_FILE"
  exit 1
fi

PROMPT=$(sed "s/__TARGET_DATE__/${TARGET_DATE}/g" "$PROMPT_FILE")

{
  echo "=== zoning-nightly-run-inner.sh (Terminal-attributed) — mode=$MODE target_date=$TARGET_DATE started $(date) ==="
  "$CLAUDE_BIN" -p "$PROMPT" 2>&1
  echo "=== finished $(date) ==="
} >>"$LOG_FILE" 2>&1
