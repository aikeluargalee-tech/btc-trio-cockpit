# BTC Trio Cockpit (Option B1)

Unified, read-only, mobile-first HTML cockpit hosted on GitHub Pages — zero third-party Python dependencies, zero exchange API fetches, zero duplicate indicator math, zero fabricated composite scores.

Live URL: `https://aikeluargalee-tech.github.io/btc-trio-cockpit/`

## Stack (`Eyes → Brakes → Smoke Alarm`)

1. **Eyes — [BTC-AI-Navigator](https://aikeluargalee-tech.github.io/BTC-AI-Navigator/)**
   - Reads `metrics.json` (hourly upstream schedule `cron: "11 * * * *"` · freshness limit `2.0h`).
   - Also links to `/BTC-AI-Navigator/desk/`.
2. **Brakes — [BTC-GATE-Protocol v1.2](https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/)**
   - Reads both `pack.json` and `metrics.json` (daily upstream schedule `cron: "15 0 * * *"` · freshness limit `28.0h`) and cross-checks `report_number == pack_no` and `evaluated_utc` to fail closed on torn reads.
   - Note: GitHub Pages path casing is exact (`BTC-GATE-Protocol`, not lowercase).
3. **Smoke Alarm — CORTEX-BTC v2.7.1**
   - Local snapshot server stays strictly bound to `127.0.0.1:8787` with `X-Token` auth — never exposed here.
   - Rendered honestly as **`LOCAL-ONLY / CHECK TELEGRAM`**.
   - **Optional extension hook:** set repository variable `CORTEX_REMOTE_URL` to a public **HTTPS** JSON feed containing only sanitized allowlisted keys (`built_ts` or `evaluated_utc`, `alarm_state`, `summary`, `telegram_active`, `gaps`). Loopback/private URLs, embedded credentials, tokens, and balance % fields are ignored/rejected.

## Timezone & Integrity Rules

- All timestamps in Python, HTML/JS, and snapshot JSON are explicitly pinned to **`UTC`** and **`SGT` (`UTC+8`, `Asia/Singapore`)**.
- Fail-closed status taxonomy: `OK` · `PARTIAL` · `STALE` · `OFFLINE` · `LOCAL-ONLY`. Stale sources with gaps display both (`STALE` + `PARTIAL`).
- Card 4 lists factual conflicts, event windows, drift, and declared upstream gaps only — never a blended 0–100 score.
- Card 5 strictly follows **`NAV informs → GATE decides → CORTEX warns`**.

## Local Development & Tests

```bash
python -m unittest discover -s tests -v
python build_snapshot.py --out data/cockpit.json
python -m http.server 8000
```

GitHub Actions (`.github/workflows/build.yml`) runs unit tests and refreshes `data/cockpit.json` hourly at `:28` UTC (`cron: "28 * * * *"`). The cockpit also offers a manual **Refresh live feeds** button using CORS-enabled upstream Pages JSON directly.

## Documentation

- Architecture & design paper: [docs/PAPER.md](docs/PAPER.md)
