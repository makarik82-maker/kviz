#!/bin/bash
LOG=/var/log/kviz-netwatch.log
TS=$(date -Is)
NODE=$(curl -s -o /dev/null -w '%{http_code}/%{time_total}' -m 8 http://127.0.0.1:3000/api/health || echo FAIL)
NGX=$(curl -sk -o /dev/null -w '%{http_code}/%{time_total}' -m 8 --resolve kvizoskop.ru:443:127.0.0.1 https://kvizoskop.ru/api/health || echo FAIL)
EXT=$(curl -s -o /dev/null -w '%{http_code}/%{time_total}' -m 10 https://kvizoskop.ru/api/health || echo FAIL)
GW=$(ip route | awk '/default/ {print $3; exit}')
PG=$(ping -c 3 -W 2 -q "$GW" 2>/dev/null | grep -o '[0-9.]*% packet loss' | head -1)
PI=$(ping -c 3 -W 2 -q 8.8.8.8 2>/dev/null | grep -o '[0-9.]*% packet loss' | head -1)
CT=$(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo -)
EST=$(ss -Htan state established 2>/dev/null | wc -l)
echo "$TS node=$NODE nginx=$NGX ext=$EXT gw=${PG:-n/a} inet=${PI:-n/a} load=$(cut -d' ' -f1-3 /proc/loadavg) estab=$EST ct=$CT" >> "$LOG"
