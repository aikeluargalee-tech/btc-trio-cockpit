# BTC Trio Cockpit (Option B1): A Read-Only, Fail-Closed Mobile-First Aggregator for Multi-Layer Bitcoin Market Telemetry

**Document Type:** Technical Architecture & Design Paper  
**System:** `btc-trio-cockpit` (`Option B1`)  
**Repository:** `https://github.com/aikeluargalee-tech/btc-trio-cockpit` (Public)  
**Live Deployment:** `https://aikeluargalee-tech.github.io/btc-trio-cockpit/`  
**Date:** `2026-12-21` (`UTC` / `SGT`, `UTC+8`)  
**Author:** Prepared for `aikeluargalee-tech`

---

## Abstract

Retail and independent Bitcoin operators frequently accumulate overlapping dashboards that duplicate API polling, recompute conflicting technical indicators, and blend disparate signals into opaque composite scores. **BTC Trio Cockpit (Option B1)** solves this with a minimal, read-only, mobile-first HTML aggregator hosted on GitHub Pages that unifies three strictly non-overlapping layers — **Eyes (`BTC-AI-Navigator`) → Brakes (`BTC-GATE-Protocol v1.2`) → Smoke Alarm (`CORTEX-BTC v2.7.1`)** — without adding a single third-party Python dependency, re-fetching exchange APIs, recomputing market structure math, or exposing local authentication credentials. Every card carries its own source age, freshness status (`OK`, `PARTIAL`, `STALE`, `OFFLINE`, `LOCAL-ONLY`), and declared upstream gaps. Conflicts and vetoes are enumerated factually rather than collapsed into a fabricated 0–100 score. All timestamps are pinned explicitly to **`UTC`** and **`SGT` (`UTC+8`)**.

---

## 1. Motivation & Design Constraints

Earlier evaluation compared a new laptop-bound Rich Live Terminal User Interface (TUI) against a hosted static web cockpit. The laptop-bound TUI was rejected because it cannot be checked safely from a phone while away from the desk and would duplicate visualization logic already maintained upstream.

Option B1 was selected under five hard constraints:

1. **Zero duplicate computation:** Consume only published upstream JSON artifacts. Never poll exchange REST/WebSocket endpoints or recompute Volume Profile (VP), Cumulative Volume Delta (CVD), fractal pivots, or volatility-expansion (WX) metrics.
2. **Fail-closed honesty:** Missing, torn, stale, or incomplete upstream data must never be masked as zero or rendered green.
3. **No fake blended score:** Human judgment and explicit rule precedence outperform arbitrary weighted averages. The cockpit enforces **`NAV informs → GATE decides → CORTEX warns`**.
4. **Strict security boundary for local components:** `CORTEX-BTC v2.7.1` binds its `LocalSnapshotServer` strictly to `127.0.0.1:8787` with constant-time `X-Token` verification (`hmac.compare_digest`). Neither the token nor private balance percentages may ever reach a public repository or static site.
5. **Unambiguous dual timekeeping:** All timestamps across Python, JSON, HTML, and client-side JavaScript are pinned to **`UTC`** and **`SGT` (`UTC+8`, `Asia/Singapore`)**. Generic "local" time labels and third-party timezones are prohibited and enforced by automated tests.

---

## 2. Three-Layer System Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    UPSTREAM SOURCES (READ-ONLY)                         │
├──────────────────────────┬──────────────────────────┬───────────────────┤
│ 1. EYES                  │ 2. BRAKES                │ 3. SMOKE ALARM    │
│ BTC-AI-Navigator         │ BTC-GATE-Protocol v1.2   │ CORTEX-BTC v2.7.1 │
│ Public GitHub Pages      │ Public GitHub Pages      │ 127.0.0.1:8787    │
│ cron: 11 * * * * (1h)    │ cron: 15 0 * * * (24h)   │ X-Token auth      │
│ metrics.json (CORS: *)   │ pack.json + metrics.json │ Telegram remote   │
│                          │ (exact case, CORS: *)    │ alerts            │
└────────────┬─────────────┴────────────┬─────────────┴─────────┬─────────┘
             │ HTTPS GET                │ HTTPS GET             │ (never exposed)
             ▼                          ▼                       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│       btc-trio-cockpit (build_snapshot.py · Python 3.11 stdlib)         │
│   GitHub Actions: cron "28 * * * *" + workflow_dispatch + 11 unittests  │
│   Outputs: data/cockpit.json (single fast phone-load snapshot)          │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ GitHub Pages (HTTPS, .nojekyll)
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│      Static Mobile-First HTML/CSS/JS (index.html, styles.css, app.js)   │
│   • Zero innerHTML / strict CSP meta / WCAG-contrast light & dark UI    │
│   • Live client-side age check + optional CORS "Refresh live feeds"     │
│   • 5 cards: Eyes · Brakes · Smoke Alarm · Conflicts · Bottom Line      │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Upstream Source Verification & Path Sensitivity

| Layer | Upstream Repo & Pages URL | CORS Header | Observed Build Cadence | Critical Operational Detail |
| --- | --- | --- | --- | --- |
| **Eyes** | `aikeluargalee-tech/BTC-AI-Navigator` (`main`, `70a7e50`) · `/BTC-AI-Navigator/` | `Access-Control-Allow-Origin: *` | Hourly (`11 * * * *`) | Also exposes `/desk/`. Reports `complete`, `core_complete`, `full_complete`, `gaps`, `flags`, `sections`, and `build_cadence.expected_max_age_h` (`2.0h`). |
| **Brakes** | `aikeluargalee-tech/BTC-GATE-Protocol` (`main`, `e98ba04`) · `/BTC-GATE-Protocol/` | `Access-Control-Allow-Origin: *` | Daily (`15 0 * * *`, `00:15 UTC / 08:15 SGT`) | **Case-sensitive URL:** lowercase `/btc-gate-protocol/` returns `HTTP 404`; exact-case `/BTC-GATE-Protocol/` returns `HTTP 200`. `anchors.support` may legitimately be `null` in live snapshots. |
| **Smoke Alarm** | `aikeluargalee-tech/cortex-btc-storm-raider` (`v2.7.0-unified-radar`, `a270041`) | N/A (loopback only) | Continuous local daemon | Strictly bound to `127.0.0.1:8787` with `X-Token`. Away-from-home alerts are delivered via Telegram. |

### 2.2 Snapshot Build Cadence & Manual Refresh Model

The cockpit is a **reader**, not a collector. Its GitHub Actions workflow (`.github/workflows/build.yml`) runs hourly at **`:28`** (`cron: "28 * * * *"`) — 17 minutes after Navigator's `:11` schedule and 13 minutes after GATE's daily `00:15 UTC / 08:15 SGT` run. Freshness updates require upstream producers to publish first:

1. Upstream producer (`BTC-AI-Navigator` and optionally `BTC-GATE-Protocol`) runs and republishes Pages JSON.
2. Cockpit reads the latest JSON either via:
   - **Instant phone refresh:** tapping **`Refresh live feeds`** (direct browser CORS `fetch` with `cache: "no-store"`),
   - **Scheduled cloud rebuild:** hourly `:28` GitHub Actions commit to `data/cockpit.json`, or
   - **Manual cloud rebuild:** GitHub Actions `workflow_dispatch` on `btc-trio-cockpit/actions/workflows/build.yml`.

---

## 3. Data Integrity & Fail-Closed Semantics

### 3.1 Five-State Status Taxonomy

Each layer receives an explicit primary status with distinct visual glyph and color (never relying on color alone):

| Status | Glyph | Trigger Condition |
| --- | :---: | --- |
| `OK` | `✓` | Reachable, valid JSON object, within freshness limit, `complete` not false, zero declared gaps, all sections `OK`, no torn read. |
| `PARTIAL` | `◐` | Reachable and fresh, but `complete: false`, missing `complete` flag, non-empty `gaps`, non-`OK` section(s), missing critical field, or missing GATE `metrics.json`. |
| `STALE` | `⏱` | Age exceeds threshold (`NAV > 2.0h`, `GATE > 28.0h`, optional `CORTEX > 2.0h`), or timestamp missing/invalid/future (`> 600s` clock skew). If also incomplete, `PARTIAL` is preserved in `secondary_statuses` so **both** badges render. |
| `OFFLINE` | `✕` | HTTP/network error, timeout, invalid JSON, non-object top-level payload, or **torn read** between GATE `pack.json` and `metrics.json`. |
| `LOCAL-ONLY` | `◎` | Default state for `CORTEX-BTC v2.7.1` when no sanitized remote HTTPS feed is configured. |

### 3.2 Torn-Read Protection & Schema Flexibility

For `BTC-GATE-Protocol`, `pack.json` holds decision layers (`layer_g`, `layer_a`, `layer_t`, `layer_e`, `verdict`, `reason`, `anchors`), while `metrics.json` holds build metadata (`pack_no`, `built_ts`, `complete`, `gaps`, `economics`). The aggregator fetches **both** and enforces:

- `pack.report_number == metrics.pack_no` (when both present), and
- `pack.evaluated_utc == metrics.evaluated_utc` (when both present).

Any mismatch fails closed to `GATE: OFFLINE` and elevates Card 5 to **`RED — DATA OFFLINE — DO NOT ACT`**, preventing mixed-version anchor levels from informing decisions.

Live schema inspection also revealed drift between older local clones and newer live GitHub Pages feeds:

- **Live `NAV` gaps** were `["sopr", "sth_sopr"]` (whereas an older local clone listed `["exchange_netflow", "whale_to_exchange_btc", "exchange_whale_ratio"]`). Gap names are therefore read dynamically from `gaps` and never hardcoded.
- **Live `GATE` support anchor** was present at `$42,511.6` (`OBSERVED`, `2026-12-16`), while an older local clone had `support: null`. Missing anchors render explicitly as `NONE` without throwing errors.
- **Catalyst countdowns** are recomputed dynamically from event `ts` (or `timestamp_utc`) relative to `now_ts` rather than trusting frozen upstream `hours_to_event` strings that drift as a snapshot ages.

### 3.3 Conflict Enumeration & Bottom-Line Precedence

Card 4 (`Conflicts & Vetoes`) emits structured items (`veto`, `warn`, `info`) with **no blended numerical score**:

- Layer availability, staleness, and `complete: false` / declared upstream gaps.
- GATE Layer G event lockouts, non-empty `active_events`, or reduced `size_multiplier < 1.0`.
- GATE Layer A `protective_trim_triggered: true` or verdict `PROTECTIVE_TRIM` / `WATCH`.
- Factual cross-layer tensions (e.g., positive 24h Spot CVD while GATE 1D trend is `BEAR`, `venues_agree: false`, or NAV↔GATE spot drift `>= 0.5%`).
- NAV `catalyst_shock.active`, `usd_calendar` rollovers (e.g., `WEEKEND_ROLLOVER`), and upcoming Tier-1/Tier-2 catalysts within `72h`.
- Explicit reminder that `CORTEX-BTC` is `LOCAL-ONLY` (Telegram handles away-from-home alerts).

Card 5 (`Plain-English Bottom Line`) obeys a strict three-tier traffic light:

- **`RED` (`STOP / VETO`):** GATE `OFFLINE`, `PROTECTIVE_TRIM`, Layer A protective trim triggered, Layer G blocking/event window active, or NAV shock flag active.
- **`AMBER` (`CAUTION`):** Any layer `STALE` / `PARTIAL` (or NAV/CORTEX `OFFLINE`), verdict `WATCH`, Tier-1 catalyst within `24h`, venue disagreement, or NAV↔GATE spot drift `>= 1.0%`.
- **`NEUTRAL` (`WAIT / OBSERVE`):** NAV and GATE both `OK` with `WAIT` verdict — still explicitly stating *"CORTEX on Telegram"* so a local-only smoke alarm never creates a false sense of total remote coverage.

---

## 4. Security & Client-Side Engineering

1. **Zero secrets & strict `CORTEX_REMOTE_URL` allowlist:** If an optional remote CORTEX feed is ever configured via GitHub repository variable `CORTEX_REMOTE_URL`, `build_snapshot.py` enforces public HTTPS only (rejecting `http://`, `localhost`, `.local`, embedded credentials, private/loopback/link-local/reserved IPs) and copies strictly allowlisted keys (`alarm_state`, `summary` capped at 240 chars, `telegram_active`, `gaps`, timestamps). Tokens, balances, and raw payloads are discarded.
2. **DOM XSS & CSP hygiene:** `app.js` uses zero `innerHTML`/`outerHTML`/`document.write`/`eval` calls; every dynamic node is built with `document.createElement` and `textContent`. All external links are validated to `https:` only via `safeHref()`. `index.html` ships a strict `<meta http-equiv="Content-Security-Policy">` restricting `script-src` and `style-src` to `'self'` and `connect-src` to `'self' https://aikeluargalee-tech.github.io`.
3. **Modern responsive & accessible UI:** Built following Modern Web Guidance:
   - Semantic landmarks (`<header>`, `<main>`, `<article>`, `<footer>`), skip link, sequential headings (`h1`→`h2`), and proper `<table scope="col|row">` headers with `<caption>`.
   - Mobile-first single-column layout scaling to 2-column (`>= 56rem`) and 3-column (`>= 78rem`) CSS Grid with named `grid-template-areas` and `container-type: inline-size` cards.
   - Automatic `light`/`dark` theming via `<meta name="color-scheme" content="light dark">`, `prefers-color-scheme` fallback, `light-dark()` tokens, and `@media (forced-colors: active)` borders.
   - WCAG touch targets (`44×44px` on coarse pointers), `100dvb`, safe-area insets (`viewport-fit=cover`), `aria-live="polite"` refresh announcements, and `tabular-nums` alignment for financial figures.

---

## 5. Verification & Initial Live Observation

The repository ships a pure stdlib test suite (`tests/test_cockpit.py`, 11 unit tests) executed automatically on every GitHub Actions build prior to committing `data/cockpit.json`.

- **Automated tests:** `11/11` passing (`0.008s`), covering fresh neutral `WAIT`, `complete: false` + dynamic gaps, `STALE` + secondary `PARTIAL`, stale GATE, future timestamp rejection, offline GATE `RED`, GATE torn-read detection, `support: null`, `PROTECTIVE_TRIM` + Layer G veto, CORTEX loopback rejection & secret/balance stripping, and static scans verifying pinned `UTC`/`SGT` labels, zero unsafe DOM sinks, and exact `BTC-GATE-Protocol` URL casing.
- **Syntax & CI verification:** `node --check app.js` exited `0`. GitHub Actions run `50707380566` passed and deployed `data/cockpit.json` to GitHub Pages (`status: built`, all 4 endpoints returning `HTTP 200 OK`).
- **Live browser verification (`2026-12-21 01:27 UTC / 2026-12-21 09:27 SGT`):** Tested across `1440×900` desktop and `390×844` mobile viewports with zero console, CORS, or CSP errors and zero horizontal page overflow. Clicking **Refresh live feeds** retrieved all 3 upstream JSON feeds (`HTTP 200`) cleanly.
- **Real-world fail-closed validation on day one:** Because live `BTC-AI-Navigator` had not pushed since `2026-12-19 18:21 UTC / 2026-12-20 02:21 SGT` (`31.1h` old vs `2.0h` limit) and declared `complete: false` (`gaps: ["sopr", "sth_sopr"]`), the cockpit surfaced `NAV: STALE` + `PARTIAL`, `GATE: OK` (`20.5h old`, `WAIT`), `CORTEX: LOCAL-ONLY`, 8 factual flags (including `+0.68%` NAV↔GATE snapshot drift and `WEEKEND_ROLLOVER` calendar status), and an **`AMBER`** bottom line rather than masking stale upstream data as green.

---

## 6. Limitations & Recovery Path

- **Upstream producer dependency:** Option B1 cannot freshen data faster than `BTC-AI-Navigator` or `BTC-GATE-Protocol` publish. If an upstream GitHub Actions cron pauses or delays, the cockpit's only honest role is to surface that staleness.
- **Static hosting header limits:** GitHub Pages does not allow custom HTTP response headers (`frame-ancestors`, `X-Content-Type-Options`, custom `Permissions-Policy`), so CSP enforcement relies on `<meta http-equiv="Content-Security-Policy">` (GitHub Pages enforces HTTPS automatically).
- **Local-only smoke alarm:** While away from the laptop, users depend on Telegram for `CORTEX-BTC` alerts unless a sanitized, token-free HTTPS feed is later published and wired via `CORTEX_REMOTE_URL`.
- **Single-command disaster recovery:** Because the project has zero third-party Python or JS dependencies and ships with a versioned git bundle and SHA-256 manifest, full redeployment from scratch requires only Python 3.11+, `git`, and GitHub Pages enabled on `main` (`/`).

---

*Not financial advice. Read-only telemetry aggregation for personal operational visibility.*
