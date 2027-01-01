# Fairhand Homepage Review Report

Branch: `feat/fairhand-homepage` · PR: [#1](https://github.com/tongmd/agentMarket/pull/1) · Fairhand task: `fh_8dc22142135122dfde7d3bd6167af53d`

## Summary of Changes

- **Product-led Hero (Option A, two-column on desktop)**: Leads with *“Don’t let unused AI quota expire. Bank it as project power.”*, paired with a 3-row value-flow card (`Expiring quota` → `Verified PRs` → `Need extra hands?`). Primary CTA stays above the fold on `320×640`, `375×667`, `390×844`, and `1440×1000` in both English and Chinese.
- **Three-step loop & exact rules**: Explains pre-reset contribution (`Final 24h · ≥20% reserve`), permanent points (`Never expires · Never spent`), and publishing eligibility (`>30%` strict integer check `10 × your points > 3 × all project points`, or repository owner when total project points are zero; GitHub permissions unchanged).
- **Pre-reset autopilot prompt (`#quick-start`)**: Editor-style panel with visible guardrail pills (`Final 24h`, `20% reserve`, `No paid overage`). The copied prompt is always English, targets `https://fairhand.ulemii.com/community`, aligns with `README.md` (final 24 hours, keep 20% reserve, no paid overage, max 1 task per cycle, read-only dry run first), and preserves user confirmation before activating automation.
- **Pros vs. Good to know (`#safety`)**: Highlights low-disruption safety guardrails alongside honest trade-offs (awake device/authorized runner, points follow merged & verified PRs, `>30%` threshold or own zero-point repo).
- **Default English + optional Chinese switcher**: Fresh sessions default to English with zero Han characters in app-controlled UI, metadata, ARIA labels, placeholders, built-in errors, and `#prompt`. Switching languages preserves drafts, selected project, and open details.
- **Visual polish**: Compact mobile header, balanced 2-line desktop H1 (`clamp(28px, 3.7vw, 46px)`), refined step badges, monospace `owner/repo` pills, soft-blue points pills, and bottom-aligned card actions—zero external runtime dependencies.

## Verification (Measured on Host)

- `uv run pytest`: **291 passed, 1 warning in 5.01s** (existing Starlette/httpx deprecation warning).
- `uv run ruff check`: **All checks passed**.
- `node --check` on `community.js`, `community-i18n.js`, `tests/community_homepage.mjs`, `tests/browser_smoke.mjs`: **passed**.
- `node --test tests/fairhand.test.mjs`: **22/22 passed** (reported by Codex run).
- `node --test deploy/cloudflare/worker.test.mjs`: **3/3 passed** (reported by Codex run).
- `node tests/browser_smoke.mjs` (local Google Chrome via `puppeteer-core`): **passed all suites** — auth, profiles, rotation, open mode, default English & zero-Han app UI/metadata/prompt, remembered bilingual UI, identical English clipboard, first-fold CTA & `>=44px` touch targets across all 4 viewports × 2 languages, `>30%` threshold, draft preservation, XSS safety, error/retry/expired session, project tags, targeted publication, and notification read.
  - Note: on this macOS host with `zh-CN` OS browser locale, native browser `validationMessage` Han check is skipped with a `NOTE`; all app-controlled UI/metadata/prompt checks remain strict and unconditional.
- `tests/community_screenshots.mjs` (`COMMUNITY_BEFORE_REF=origin/main`, live public catalog from `https://fairhand.ulemii.com/api/github/repos`): **24 screenshots captured** and geometry assertions passed across `320×640`, `375×667`, `390×844`, and `1440×1000` in English and Chinese. Details in [capture.json](capture.json).

## Before / After Screenshots

| View | Before (`origin/main`) | After (English default) |
| --- | --- | --- |
| Desktop `1440×1000` (fold) | ![Before desktop fold](before-desktop-fold.png) | ![After desktop fold](after-desktop-fold.png) |
| Desktop `1440×1000` (full) | ![Before desktop](before-desktop.png) | ![After desktop](after-desktop.png) |
| Mobile `375×667` (fold) | ![Before mobile fold](before-mobile-fold.png) | ![After mobile fold](after-mobile-fold.png) |
| Small mobile `320×640` (fold) | ![Before small mobile fold](before-small-mobile-fold.png) | ![After small mobile fold](after-small-mobile-fold.png) |
| Desktop `1440×1000` (Chinese) | — | ![After Chinese desktop fold](after-zh-desktop-fold.png) |
