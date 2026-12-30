#!/bin/bash
# Back up the local Board: a consistent copy of its database plus its attachments, keeping the newest KEEP.
#
#   board-backup.sh [BOARD_DIR] [BACKUP_DIR]     defaults: ~/.board and ~/.local/share/board-backups
#
# Writes BACKUP_DIR/local-<date>.db (sqlite3 .backup, safe while the Board runs) and
# BACKUP_DIR/local-<date>.attachments/: attachments are files under BOARD_DIR/local/board/attachments, not rows in
# the database. Each night's attachments dir hard-links the files it shares with the previous one, so it costs only
# the new files. A second run on the same day replaces that day's backup.
# Restore: stop local-board.service, copy local-<date>.db to BOARD_DIR/local.db (remove local.db-wal and -shm), copy
# local-<date>.attachments/ to BOARD_DIR/local/board/attachments/, start the service.
# Env: KEEP (14), BACKUP_DATE (today, YYYY-MM-DD; for tests).
set -euo pipefail
SRC=${1:-$HOME/.board}
DST=${2:-$HOME/.local/share/board-backups}
KEEP=${KEEP:-14}
DAY=${BACKUP_DATE:-$(date +%F)}
DB=$SRC/local.db ATT=$SRC/local/board/attachments
[[ -f $DB ]] || { echo "board-backup: no database at $DB" >&2; exit 1; }
mkdir -p "$DST"; chmod 700 "$DST"

out=$DST/local-$DAY.db
sqlite3 "$DB" ".backup '$out.tmp'"
[[ $(sqlite3 "$out.tmp" 'PRAGMA integrity_check') == ok ]] || { rm -f "$out.tmp"; echo "board-backup: copy failed integrity_check" >&2; exit 1; }
mv "$out.tmp" "$out"

if [[ -d $ATT ]]; then
  prev=$(ls -d "$DST"/local-*.attachments 2>/dev/null | grep -v "local-$DAY.attachments" | sort | tail -1 || true)
  rsync -a --delete ${prev:+--link-dest="$prev"} "$ATT/" "$DST/local-$DAY.attachments.tmp/"
  rm -rf "$DST/local-$DAY.attachments"; mv "$DST/local-$DAY.attachments.tmp" "$DST/local-$DAY.attachments"
fi

# Keep the newest KEEP days; a day is its .db and its .attachments dir.
ls "$DST" | sed -n 's/^local-\([0-9-]*\)\.db$/\1/p' | sort -r | tail -n +"$((KEEP + 1))" | while read -r d; do
  rm -rf "$DST/local-$d.db" "$DST/local-$d.attachments"
done
echo "board-backup: $out ($(du -sh "$out" | cut -f1)), $(ls "$DST" | grep -c '\.db$') kept"
