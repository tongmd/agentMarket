#!/bin/bash
set -euo pipefail
cd "$2"
python3 /usr/local/lib/fairhand/fetch.py "$1" "$2"
node --check cli/fairhand.mjs
node --check src/agent_market/static/community.js
(cd cli && npm pack --ignore-scripts --silent --pack-destination ..)
mv fairhand-*.tgz src/agent_market/fairhand.tgz
export UV_LINK_MODE=copy OPENBLAS_NUM_THREADS=1
# Reuse the installed wheels on slow connections. uv reconciles versions with the lock.
"$HOME/tools/bin/uv" venv --python /usr/bin/python3 .venv
lib=lib/python3.12/site-packages
for package in /srv/agent-market/current/.venv/$lib/*; do
  case "$(basename "$package")" in agent_market|personal_agent_market-*|pip|pip-*|*.pth|__pycache__) continue;; esac
  cp -R "$package" ".venv/$lib/"
done
if [[ ! -d ".venv/$lib/pytest" && -d "$HOME/dev" ]]; then
  "$HOME/tools/bin/uv" pip install --no-index --find-links "$HOME/dev" --no-deps coverage iniconfig packaging pluggy pygments pytest pytest-cov
fi
"$HOME/tools/bin/uv" sync --frozen --extra dev --no-install-package ruff --no-editable --python /usr/bin/python3
.venv/bin/python -m pytest -q
.venv/bin/agent-market --help >/dev/null
test -s .venv/lib/python3.12/site-packages/agent_market/fairhand.tgz
