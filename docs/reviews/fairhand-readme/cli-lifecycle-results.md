# Offline CLI lifecycle verification

Passed on 2026-12-30. The actual `cli/fairhand.mjs` ran against a disposable loopback FastAPI server and SQLite database. GitHub PR/check responses and user identities were synthetic. The test preload replaces reads of Fairhand login/binding files, refuses configuration writes and credential subprocesses, and restricts every CLI fetch to the local API. No HOME override, real credential read, production mutation, merge or deployment occurred.

- PASS real CLI join and applications: pending membership cannot see tasks
- PASS real CLI owner approval, without GitHub binding or credential access
- PASS real CLI publisher creates 50-point task visible to approved member
- PASS real CLI submit pins the PR head; submission alone earns no points
- PASS real CLI verification rejects unmerged PR
- PASS real CLI verification accepts merged exact revision; 50/50 points, 100% control
- PASS repeat verify is idempotent: one PR credit, no wallet transfers

Reproduce from the repository root with the project Python environment:

```sh
uv run python tests/readme_workflow.py
```
