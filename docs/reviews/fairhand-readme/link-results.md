# README link checks

Checked at 2026-12-30T19:56:48+00:00.

Scope: README.md, docs/fairhand-cli.md, docs/agent-market-reference.md, CONTRIBUTING.md and docs/operations.md. Relative Markdown links and heading fragments were resolved locally. README external links (including install/clone/prompt URLs) were checked with read-only GET requests, following redirects, using command-scoped HTTP(S) proxy settings. No credentials or global configuration were changed.

- Local link occurrences: 37; passed: 37; failed: 0.
- Unique external README URLs: 6; passed: 6; failed or unavailable: 0.

## Local targets and fragments

| Source | Target | Result |
| --- | --- | --- |
| `README.md:5` | `#quick-start` | PASS |
| `README.md:5` | `#points-and-control` | PASS |
| `README.md:5` | `docs/fairhand-cli.md` | PASS |
| `README.md:5` | `#self-hosting-and-development` | PASS |
| `README.md:31` | `docs/fairhand-cli.md#daily-reminders-for-codex-and-agy` | PASS |
| `README.md:67` | `#points-and-control` | PASS |
| `README.md:92` | `docs/fairhand-cli.md` | PASS |
| `README.md:121` | `docs/fairhand-cli.md#connect-membership-to-github-access` | PASS |
| `README.md:149` | `docs/operations.md` | PASS |
| `README.md:149` | `docs/agent-market-reference.md` | PASS |
| `README.md:164` | `docs/operations.md#optional-browser-smoke-test` | PASS |
| `README.md:164` | `docs/architecture.md` | PASS |
| `README.md:164` | `CONTRIBUTING.md` | PASS |
| `README.md:164` | `SECURITY.md` | PASS |
| `README.md:168` | `LICENSE` | PASS |
| `docs/fairhand-cli.md:3` | `../README.md` | PASS |
| `docs/agent-market-reference.md:3` | `../README.md` | PASS |
| `docs/agent-market-reference.md:20` | `../skills/agent-market` | PASS |
| `docs/agent-market-reference.md:31` | `../skills/agent-market/references/workflow.md` | PASS |
| `docs/agent-market-reference.md:35` | `public-market.md` | PASS |
| `docs/agent-market-reference.md:35` | `gateway.md` | PASS |
| `docs/agent-market-reference.md:68` | `operations.md` | PASS |
| `docs/agent-market-reference.md:116` | `architecture.md` | PASS |
| `docs/agent-market-reference.md:116` | `../src/agent_market/economics.py` | PASS |
| `docs/agent-market-reference.md:116` | `../src/agent_market/evidence.py` | PASS |
| `docs/agent-market-reference.md:116` | `../src/agent_market/matching.py` | PASS |
| `docs/agent-market-reference.md:147` | `../examples/personal_agent.py` | PASS |
| `docs/agent-market-reference.md:178` | `verifiers.md` | PASS |
| `docs/agent-market-reference.md:231` | `../LICENSE` | PASS |
| `docs/agent-market-reference.md:231` | `../CONTRIBUTING.md` | PASS |
| `docs/agent-market-reference.md:231` | `../SECURITY.md` | PASS |
| `CONTRIBUTING.md:16` | `docs/operations.md#optional-browser-smoke-test` | PASS |
| `CONTRIBUTING.md:18` | `docs/operations.md` | PASS |
| `CONTRIBUTING.md:41` | `LICENSE` | PASS |
| `CONTRIBUTING.md:41` | `SECURITY.md` | PASS |
| `docs/operations.md:18` | `agent-market-reference.md#try-it-locally` | PASS |
| `docs/operations.md:107` | `../SECURITY.md` | PASS |

## External GET results

| URL | GET status | Final URL | Result |
| --- | --- | --- | --- |
| https://agents.stonezhang.com/community | 200 | https://agents.stonezhang.com/community | PASS |
| https://agents.stonezhang.com/fairhand.tgz | 200 | https://agents.stonezhang.com/fairhand.tgz | PASS |
| https://docs.astral.sh/uv/ | 200 | https://docs.astral.sh/uv/ | PASS |
| https://github.com/tongmd/agentMarket.git | 200 | https://github.com/tongmd/agentMarket | PASS |
| https://github.com/tongmd/agentMarket/blob/6515d8bf29d9a31db3591ae1b8812c3dd0b9e7c5/docs/reviews/fairhand-homepage/README.md | 200 | https://github.com/tongmd/agentMarket/blob/6515d8bf29d9a31db3591ae1b8812c3dd0b9e7c5/docs/reviews/fairhand-homepage/README.md | PASS |
| https://github.com/tongmd/agentMarket/pull/1 | 200 | https://github.com/tongmd/agentMarket/pull/1 | PASS |

## Failures / limitations

The final check passed all targets. An earlier run encountered transient curl 35 connection resets on GitHub; a repeat check with bounded transport retries returned HTTP 200 for every URL.

These checks verify link availability and local anchor targets, not the content or permissions behind authenticated workflows. Network or rate-limit failures are reported separately from missing resources.

Re-run: `python3 docs/reviews/fairhand-readme/check_links.py`.
