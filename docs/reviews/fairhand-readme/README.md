# Fairhand README review

Task: `fh_e8bc4d84d437f52645bffc76198937f1` (50 points). Base: `f392c7f`.

The README now starts with the real homepage PR #1, describes its submitted (not credited) state as a dated example, and separates contributor quick start from publisher verification. It retains the copyable Codex setup prompt and its quota/permission safeguards, adds assignment awareness, shows point/control arithmetic, and explains privacy and hosted-login limitations.

Detailed CLI material moved to [fairhand-cli.md](../../fairhand-cli.md). The separate escrow-based protocol/SDK/demo moved to [agent-market-reference.md](../../agent-market-reference.md), with corrected relative links and clone URL. The operations guide points to the moved demo. README, CONTRIBUTING and the moved reference now name the actual root LICENSE rather than the old Apache claim. No license text, runtime, payment rules, broker configuration or deployment was changed; existing `pyproject.toml` package license metadata remains outside this documentation change.

## Rendered preview

These are **local Markdown/Mermaid previews**, not screenshots of a deployed site. The renderer uses Marked 18.4.5, Mermaid 13.0.0 and local Chromium. Both widths rendered without JavaScript errors or page-level horizontal overflow. The README's Mermaid source remains native GitHub Markdown.

| Desktop, 1280 × 960 | Mobile, 390 × 844 |
| --- | --- |
| ![Desktop README preview](desktop-fold.png) | ![Mobile README preview](mobile-fold.png) |

Full-page previews: [desktop](desktop-preview.png) · [mobile](mobile-preview.png).

![Rendered contribution arithmetic](points-diagram.png)

## Validation results

| Check | Result / evidence |
| --- | --- |
| npm registry install | Fresh isolated global prefix; Fairhand 0.4.1; `--version`, `--help`, `list --json` pass. |
| Official hosted tarball install | Separate fresh prefix; same version and commands pass. |
| Signed-in reads | Installed CLI `me`, `applications`, `tasks`, `contributions` pass; account ID matches 105737897. Credentials are never printed. [Install report](install-results.md). |
| Lifecycle commands | Seven actual CLI → local FastAPI → SQLite checks pass: join/pending, approve, publish 50, submit, reject verification before merge, credit after the exact revision is merged, idempotent verification with zero wallet transfers. [Workflow report](cli-lifecycle-results.md). |
| Existing regression tests | `tests/test_github.py`: 9 passed; CLI/release Node tests: 25 passed. Ruff and added JavaScript syntax checks pass. One existing Starlette/httpx deprecation warning. |
| Local paths and anchors | All 37 occurrences across README and related documents pass. [Link report](link-results.md). |
| External README URLs | All six unique URLs return HTTP 200 after redirects, including the real PR, its fixed-revision report, community and official package. [Link report](link-results.md). |

The install check uses `FAIRHAND_AUTO_SKILL=0` and temporary prefixes to preserve the existing global CLI/skills. npm 11 also reports that postinstall requires allowScripts permission. Documentation correctly says automatic skill setup depends on install scripts being allowed. No global npm or proxy configuration was changed.

Mutating commands are tested **only in the disposable local fixture**. Its preload supplies synthetic sessions without reading real login files, rejects credential subprocesses/config writes, and routes CLI requests only to the loopback API. GitHub responses are synthetic. The real production GitHub login handshake and a real merge/verification are not executed for these tests. Production task submission is a separate authorized delivery action.

## Reproduce

From the repository root:

```sh
uv sync --frozen --extra dev
uv run pytest -q tests/test_github.py
node --test tests/fairhand.test.mjs tests/npm-release.test.mjs
uv run python tests/readme_workflow.py
uv run ruff check
python3 docs/reviews/fairhand-readme/check_links.py
```

The link checker respects command-scoped proxy variables. It returns nonzero for unavailable links and distinguishes transport errors from missing targets. Reports are written to ignored `artifacts/readme/`.

For the optional rendered preview, use separately installed browser tooling (see [browser setup](../../operations.md#optional-browser-smoke-test)) and a temporary prefix for Markdown tooling:

```sh
preview_tools="$(mktemp -d)"
npm install --prefix "$preview_tools" --no-package-lock --no-save marked@18.4.5 mermaid@13.0.0
README_PREVIEW_TOOLS="$preview_tools" \
AGENT_MARKET_PUPPETEER=/path/to/puppeteer \
BROWSER_EXECUTABLE=/path/to/chrome \
node docs/reviews/fairhand-readme/render-preview.mjs
```

The tooling is not a project dependency. This preview writes HTML and screenshots under `artifacts/readme/`; the reviewed images above are committed copies. No server deployment, GitHub permission change, production approval, merge, verification or payment is part of this review.
