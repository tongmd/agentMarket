# Fairhand install and read-only CLI validation

Run: 2026-12-30 19:49–19:50 UTC on macOS arm64. Node.js `v26.12.1`; npm `11.20.0`.

Both installations used separate `mktemp` global prefixes under `/tmp`, with command-scoped `HTTPS_PROXY=http://127.0.0.1:7897`, `HTTP_PROXY=http://127.0.0.1:7897`, `NODE_USE_ENV_PROXY=1`, and `FAIRHAND_AUTO_SKILL=0`. Existing global installation, home, npm configuration, skill files, and sign-ins were not changed.

| Source / command | Result |
| --- | --- |
| `npm install --global --prefix "$test_prefix" fairhand` | Exit 0; installed `fairhand@0.4.1` |
| `npm install --global --prefix "$test_prefix" https://agents.stonezhang.com/fairhand.tgz` in a second prefix | Exit 0; installed `fairhand@0.4.1` |
| Each installed CLI: `fairhand --version` | Exit 0; `0.4.1` |
| Each installed CLI: `fairhand --help` | Exit 0; includes submit and verify syntax |
| Each installed CLI: `fairhand list --json` | Exit 0; six live public project rows |
| Registry-installed CLI: `fairhand me --json` | Exit 0; GitHub ID `105737897` matches the requested user |
| Registry-installed CLI: `fairhand applications --json` | Exit 0; valid JSON |
| Registry-installed CLI: `fairhand tasks --json` | Exit 0; valid JSON |
| Registry-installed CLI: `fairhand contributions tongmd/agentMarket --json` | Exit 0; valid JSON |

npm 11 warned that the package postinstall was not covered by its `allowScripts` policy. The CLI installation and usage still succeeded. Automatic skill setup must therefore be described as conditional on npm allowing install scripts. No policy or global configuration was changed for this check.

All authenticated commands above were read-only and reused the existing Fairhand login without printing credential files or bearer tokens. No live `join`, `publish`, `submit`, `verify`, merge, approval, payment, or deployment was performed by this installation check. Mutation examples require the separate disposable local fixture tests; this report does not claim they were executed against production.
