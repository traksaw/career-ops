#!/bin/bash
# zoning-nightly-run.sh — local launchd-triggered nightly zoning automation.
# Uses che-ical-mcp (local-only, multi-calendar) instead of the cloud
# routine's single-Google-account path.
#
# Usage: zoning-nightly-run.sh <today|tomorrow>
#   today    — for the next-morning fallback trigger (~08:00)
#   tomorrow — for the evening triggers (~19:00, ~21:00)
#
# ARCHITECTURE (changed 2026-08-19): this script no longer calls `claude -p`
# directly. Confirmed that day: a process launchd spawns directly (via this
# script -> zsh -> claude -p) NEVER gets a Calendar/Reminders TCC grant --
# no dialog ever appears for the user to click, and the headless `claude -p`
# call itself hangs indefinitely (no TTY to satisfy its own tool-permission
# gate). Terminal.app, by contrast, already holds both grants (confirmed via
# TCC.db). So this script asks Terminal.app to run the actual work
# (zoning-nightly-run-inner.sh) in a new window -- that child process
# inherits Terminal's TCC attribution and its own TTY. The window is
# minimized immediately so this stays unobtrusive at 19:00/21:00/08:00.
#
# See data/zoning-schedule-design.md for the full design + decision log
# (decision: local launchd + che-ical-mcp over cloud routine, logged 2026-08-16
# in ~/professionalDevelopment/engineering/decide-first-log.md — a live
# decide-first fork with Waskar. The Terminal-relay TCC workaround below is
# investigative debugging, not a decide-first fork, so it isn't logged there.)

set -euo pipefail

CAREER_OPS="/Users/waskarpaulino/code/career-ops"
INNER_SCRIPT="$CAREER_OPS/zoning-nightly-run-inner.sh"
LOG_DIR="$CAREER_OPS/data/zoning-logs"
mkdir -p "$LOG_DIR"

MODE="${1:-tomorrow}"
if [ "$MODE" != "today" ] && [ "$MODE" != "tomorrow" ]; then
  echo "Usage: $0 <today|tomorrow>" >&2
  exit 1
fi

if [ "$MODE" = "today" ]; then
  TARGET_DATE=$(date +%Y-%m-%d)
else
  TARGET_DATE=$(date -v+1d +%Y-%m-%d)
fi

TIMESTAMP=$(date +%Y%m%d-%H%M%S)
LOG_FILE="$LOG_DIR/${TIMESTAMP}-${MODE}-${TARGET_DATE}.log"

# Pre-create the log file so tailing/inspection works even if Terminal is
# slow to spin up, and so failures before the inner script starts are visible.
: >"$LOG_FILE"

INNER_CMD="/bin/bash $(printf '%q' "$INNER_SCRIPT") $(printf '%q' "$MODE") $(printf '%q' "$LOG_FILE")"

/usr/bin/osascript <<APPLESCRIPT
tell application "Terminal"
  set w to do script "$INNER_CMD"
  delay 0.3
  try
    set miniaturized of (window 1 whose tabs contains w) to true
  end try
end tell
APPLESCRIPT

# Keep only the last 30 log files so this doesn't grow unbounded.
# (macOS xargs has no -r, so loop instead of assuming GNU xargs.)
ls -1t "$LOG_DIR"/*.log 2>/dev/null | tail -n +31 | while IFS= read -r f; do rm -f -- "$f"; done
