#!/bin/bash
set -euo pipefail
root=/srv/agent-market
cd "$root"
exec 9>/run/fairhand-update.lock
flock -n 9 || exit 0
sha=$(curl -fsS --retry 3 --retry-all-errors --max-time 40 https://api.github.com/repos/tongmd/agentMarket/commits/main | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])')
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
if [[ "$(cat current/.revision 2>/dev/null || true)" == "$sha" ]]; then
  echo "Already current $sha"
  exit 0
fi
echo "Building $sha"
old=$(readlink -f current)
next=$(mktemp -d "$root/releases/gh-${sha:0:12}.XXXXXX")
chown fairhand-build:fairhand-build "$next"
runuser -u fairhand-build -- /usr/local/lib/fairhand/build.sh "$sha" "$next"
chown -hR root:root "$next"
chmod -R go-w,a+rX "$next"
(set -C; echo "$sha" > "$next/.revision")
services=(agent-market-api agent-market-sweeper agent-market-operator)
switch_release(){
  ln -s "$1" "$root/switch-$$"
  mv -Tf "$root/switch-$$" "$root/current"
}
rollback(){
  trap - ERR
  echo "Rolling back to $old"
  switch_release "$old"
  systemctl restart "${services[@]}"
  exit 1
}
python3 - "$root/backups/$sha-$(date +%s).db" <<'PY'
import os, sqlite3, sys
os.umask(0o077)
with sqlite3.connect('file:/var/lib/agent-market/market.db?mode=ro',uri=True) as db:
    db.backup(sqlite3.connect(sys.argv[1]))
PY
echo "$old" > previous-release
trap rollback ERR
switch_release "$next"
systemctl restart "${services[@]}"
url=http://127.0.0.1:18970
curl -fsS --retry 10 --retry-delay 1 --retry-connrefused --max-time 4 "$url/health" >/dev/null
# Drain the full responses. With pipefail, grep -q can make tar or curl fail on SIGPIPE.
curl -fsS --max-time 5 "$url/api/github/repos" | grep -F tongmd/bigsleep >/dev/null
curl -fsS --max-time 5 "$url/fairhand.tgz" | tar tzf - | grep -Fx package/fairhand.mjs >/dev/null
# Both private routes must exist and require login. Never send a test message on production.
for route in messages brief; do
  status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$url/api/github/$route")
  [[ "$status" == 401 ]]
done
for unit in "${services[@]}"; do systemctl is-active --quiet "$unit"; done
trap - ERR
echo "Deployed $sha"
