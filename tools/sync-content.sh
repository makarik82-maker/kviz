#!/bin/bash
cd /var/www/kviz || exit 1
git add data/packs.json data/sections.json data/packs-seed.json 2>/dev/null
if ! git diff --cached --quiet; then
  git commit -q -m "content: sync $(date +%F_%H:%M)"
fi
git pull --no-edit >/dev/null 2>&1
git push >/dev/null 2>&1
