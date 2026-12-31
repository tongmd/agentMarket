# Fairhand homepage review

Task: `fh_8dc22142135122dfde7d3bd6167af53d` · baseline: `f392c7f`.

The community page now leads with the value of contributing unused AI capacity, a copyable Codex / Muse prompt, three steps, live project/task lists, and a project workspace for joining and publishing. It uses the existing white/soft-gray palette, blue pill controls and system fonts. English is the default interface, with an explicit English / 中文 selector. The agent prompt is always English in either interface. No runtime dependencies, external fonts, backend routes or permission changes were added.

The branch includes the upstream migration to `fairhand.ulemii.com`; its OAuth handoff compatibility logic is retained, and the English prompt uses the new community URL.

## Copy follows the implementation

Reviewed [`github.py`](../../../src/agent_market/github.py), the existing community client, CLI and Fairhand README before writing the page:

- `credit_pull` / `review`: the publisher verifies the exact merged PR revision before points accrue once to its author. Completing a prompt or opening a PR is not enough.
- `standings` / `may_publish`: points accumulate separately per repository, including approved historical contributions. Control is personal points divided by project points. Publishing requires **strictly more than 30%**, including for owners; when the total is zero, only the owner can publish.
- Publishing does not spend points, require a wallet balance, redeem Tokens, transfer model allowances, or change GitHub permissions. The page distinguishes verified contributions from Token redemption.
- `/api/github/repos` is public. `/api/github/tasks` and contributions are membership-scoped. Anonymous visitors see the real project catalog and an explicit sign-in/membership message, not fabricated task cards or newly public task information. Members see up to six latest open tasks from their accessible projects, with assignment status and a link to the full task in the workspace.
- The prompt asks the agent to guide setup and membership approval, check assignment and existing PRs, preserve local work, test, and submit the real PR number. It does not claim guaranteed unattended earnings, create a scheduler, or authorize self-verification.

## Before / after

The images render the original Git revision and the new page locally, using **the same freshly retrieved public production project catalog**, without any authenticated session. See [capture.json](capture.json) for source, timestamp and exact catalog. These are local previews, not a deployment. No synthetic tasks appear in these comparison images.

| Viewport | Before | After (English default) |
| --- | --- | --- |
| Desktop, 1440 × 1000 | ![Before desktop](before-desktop-fold.png) | ![After desktop](after-desktop-fold.png) |
| Mobile, 375 × 812 | ![Before mobile](before-mobile-fold.png) | ![After mobile](after-mobile-fold.png) |

Full-page captures: [before desktop](before-desktop.png) · [after desktop](after-desktop.png) · [before mobile](before-mobile.png) · [after mobile](after-mobile.png).

Chinese interface previews (the same English prompt is retained): [desktop full page](after-zh-desktop.png) · [mobile full page](after-zh-mobile.png).

| Chinese desktop | Chinese mobile |
| --- | --- |
| ![Chinese desktop](after-zh-desktop-fold.png) | ![Chinese mobile](after-zh-mobile-fold.png) |

## Flow verification

`tests/community_homepage.mjs` runs inside the existing browser smoke test against its disposable FastAPI/SQLite fixture. Identities and tasks in flow tests are synthetic; no production tasks, membership approvals, merge, payment or deployment are performed.

| Flow | Verification |
| --- | --- |
| First screen / mobile | In both English and Chinese, at 320 × 640, 375 × 667, 390 × 844 and 1440 × 1000, the complete H1, description and primary CTA fit without scrolling. No horizontal page overflow; header and hero targets are at least 44px. |
| Language switching | A fresh session defaults to English; an explicit choice survives reload in that tab. Static/dynamic text, page metadata, ARIA labels, placeholders and built-in errors switch in place. Publication title, points, assignee, selected project and expanded details remain intact. User-provided task titles, skill tags and server error details retain their original text. |
| Copy prompt | The displayed prompt has `lang="en"` and contains no Chinese. Actual clipboard contents are identical in both interface languages; both buttons acknowledge success in the selected language. A denied clipboard write selects the prompt and shows manual-copy instructions. |
| Login entry | The existing GitHub broker navigation is intercepted at the browser boundary; the destination, return route and challenge shape are checked. A real provider login is not completed in this offline test. Existing signed-in GitHub/Fairhand identities were independently verified with the CLIs. |
| Apply to join | A local member applies to another project through the real API, receives pending status, and cannot access its member workspace before approval. |
| Publish | The zero-point owner creates a 60-point task through the real API. Browser fixtures test exactly 30% (hidden form) and 31% (visible form); Python tests cover the server's actual threshold. Existing targeted publication, tags and inbox tests still run. |
| Live data | Real local publication appears in the live feed for an approved member. Delayed, empty, unavailable and recovered APIs produce explicit states; task text is rendered safely. |
| Polling / expiry | Polling updates the feed without replacing an in-progress publication form. Failed polling clears stale task cards; expired sessions clear member-only UI and restore login. |
| Project / task entry | Project controls select the matching workspace; task cards open the matching full task. Unassigned and assigned task labels preserve their existing meaning. |

The initial redesign passed all 291 Python tests. The language revision passed the 9 GitHub API tests, 22 Fairhand CLI tests, Ruff and JavaScript syntax checks, plus the full Chromium smoke test including bilingual UI and form-preservation checks with no page JavaScript errors. Python emits one existing Starlette/httpx deprecation warning.

Validation commands:

```sh
uv sync --frozen --extra dev
uv run pytest -q
uv run ruff check
node --check src/agent_market/static/community.js
node --check src/agent_market/static/community-i18n.js
node --check tests/community_homepage.mjs
node --check tests/community_screenshots.mjs
node --test tests/fairhand.test.mjs
AGENT_MARKET_PUPPETEER=/path/to/puppeteer BROWSER_EXECUTABLE=/path/to/chrome node tests/browser_smoke.mjs
```

The browser flow test is wired into the existing Chromium CI job. The screenshot utility is optional and uses the network only for the public catalog; it refuses to substitute fixtures if that catalog fails:

```sh
COMMUNITY_BEFORE_REF=f392c7f \
AGENT_MARKET_PUPPETEER=/path/to/puppeteer \
BROWSER_EXECUTABLE=/path/to/chrome \
node tests/community_screenshots.mjs
```

Generated images and capture metadata go under ignored `artifacts/homepage/`. The reviewed copies are stored here for the PR. Configure proxy variables per command if needed. Runtime HTML/CSS/JS total about 46 KB uncompressed, with no new runtime packages or remote assets. No server was deployed; maintainer review/merge and any later deployment remain separate.
