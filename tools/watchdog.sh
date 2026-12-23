#!/bin/bash
ST=/run/kviz-watchdog.fail
if curl -sf -m 8 http://127.0.0.1:3000/api/health >/dev/null; then
  echo 0 > "$ST"
  if ! curl -sf -m 8 https://kvizoskop.ru/api/health >/dev/null; then
    echo "$(date -Is) local ok, external fail -> restart nginx"
    systemctl restart nginx
  fi
  exit 0
fi
n=$(( $(cat "$ST" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ST"
echo "$(date -Is) health fail #$n"
if [ "$n" -ge 2 ]; then
  echo "$(date -Is) restart kviz"
  systemctl restart kviz; echo 0 > "$ST"; sleep 4
  curl -sf -m 8 http://127.0.0.1:3000/api/health >/dev/null || systemctl restart nginx
fi
