#!/bin/bash
set -u
SRC=/var/www/kviz
DST=/root/kviz-backups
KEEP=14
STAMP=$(date +%F-%H%M)
mkdir -p "$DST"
tar -czf "$DST/kviz-$STAMP.tar.gz" -C "$SRC" data public server.js package.json package-lock.json tools
cp -f "$DST/kviz-$STAMP.tar.gz" "$DST/kviz-latest.tar.gz"
ls -1t "$DST"/kviz-2*.tar.gz | tail -n +$((KEEP+1)) | xargs -r rm --
echo "backup ok: kviz-$STAMP.tar.gz"
