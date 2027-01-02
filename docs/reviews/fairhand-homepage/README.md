# Fairhand Homepage Review Report

Branch: `feat/fairhand-homepage` · PR: [#1](https://github.com/tongmd/agentMarket/pull/1) · Fairhand task: `fh_8dc22142135122dfde7d3bd6167af53d`

## Summary of Changes

- **Clean single-column Hero**: Removed the redundant right-hand “How value flows” card and simplified the copy to plain, conversational language: *“Turn spare AI quota into points. Get help when you run low.”* (Chinese option: *“闲置的 AI 额度先换积分，缺额度时换别人帮你。”*). Primary CTA stays above the fold on `320×640`, `375×667`, `390×844`, and `1440×1000` in both English and Chinese (`heroColumns: 1`).
- **Three-step loop & exact rules**: Simplified copy (`Help out with spare quota`, `Earn points after review`, `Post tasks when you run low`) while keeping crisp step pills and the expandable exact backend rules (`10 × your points > 3 × all project points`, zero-point owner rule, GitHub permissions unchanged).
- **Pre-reset autopilot prompt (`#quick-start`)**: Editor-style panel with visible guardrail pills (`Final 24h`, `20% reserve`, `No paid overage`). The copied prompt is always English, targets `https://fairhand.wyndlab.com/community`, and matches `README.md` (final 24 hours, ≥20% reserve, no paid overage, max 1 task per cycle, read-only dry run first).
- **Pros vs. Good to know (`#safety`)**: Plain-language summary of safety guardrails alongside honest trade-offs (awake device/authorized runner, points follow merged & verified PRs, `>30%` threshold or own zero-point repo).
- **Default English + optional Chinese switcher**: Fresh sessions default to English with zero Han characters in app-controlled UI, metadata, ARIA labels, placeholders, built-in errors, and `#prompt`. Switching languages preserves drafts, selected project, and open details.
- **Card polish**: Monospace `owner/repo` pills, soft-blue points pills, bottom-aligned card actions, zero external runtime dependencies.

## Verification (Measured on Host)

- `node --check` on `community.js`, `community-i18n.js`, `tests/community_homepage.mjs`, `tests/browser_smoke.mjs`: **passed**.
- `node tests/browser_smoke.mjs` (local Google Chrome via `puppeteer-core`): **passed all suites** — confirms `.hero-card` removed, `heroColumns: 1` at all 4 viewports × 2 languages, zero horizontal overflow, primary CTA above fold, touch targets `>=44px`, English default zero-Han app UI/metadata/prompt, bilingual switcher draft preservation, identical English clipboard, `>30%` threshold, XSS safety, error/retry/expired session, project tags, targeted publication, and notification read.
  - Note: on this macOS host with `zh-CN` OS browser locale, native browser `validationMessage` Han check is skipped with a `NOTE`; all app-controlled UI/metadata/prompt checks remain strict and unconditional.
- `tests/community_screenshots.mjs` (`COMMUNITY_BEFORE_REF=origin/main`, live public catalog from `https://fairhand.wyndlab.com/api/github/repos`): **24 screenshots captured** and geometry assertions passed across all 4 viewports × 2 languages. Details in [capture.json](capture.json).
- Previous Python/CLI suites on this branch (unchanged Python/CLI code in this copy cleanup): `uv run pytest` **291 passed, 1 warning**, `uv run ruff check` **All checks passed**, `node --test tests/fairhand.test.mjs` **22/22 passed**, `node --test deploy/cloudflare/worker.test.mjs` **3/3 passed**.

## Before / After Screenshots

| View | Before (`origin/main`) | After (English default) |
| --- | --- | --- |
| Desktop `1440×1000` (fold) | ![Before desktop fold](before-desktop-fold.png) | ![After desktop fold](after-desktop-fold.png) |
| Desktop `1440×1000` (full) | ![Before desktop](before-desktop.png) | ![After desktop](after-desktop.png) |
| Mobile `375×667` (fold) | ![Before mobile fold](before-mobile-fold.png) | ![After mobile fold](after-mobile-fold.png) |
| Small mobile `320×640` (fold) | ![Before small mobile fold](before-small-mobile-fold.png) | ![After small mobile fold](after-small-mobile-fold.png) |
| Desktop `1440×1000` (Chinese) | — | ![After Chinese desktop fold](after-zh-desktop-fold.png) |
