"""Fail-closed, staleness, gap, security, and UTC/SGT unit tests for btc-trio-cockpit."""

from __future__ import annotations

import datetime as dt
import re
import unittest
from pathlib import Path

import build_snapshot as bs

ROOT = Path(__file__).resolve().parent.parent


def make_nav(built_ts: float, **overrides) -> dict:
    base = {
        "pack_no": 83,
        "pack_version": "navigator v1.3",
        "built_ts": built_ts,
        "complete": True,
        "core_complete": True,
        "full_complete": True,
        "build_cadence": {"snapshots_7d": 20, "median_gap_h": 1.1, "expected_max_age_h": 2.0},
        "sections": [
            {"id": "structure", "title": "1 STRUCTURE", "age_h": 0.5, "status": "OK"},
            {"id": "spot_flow", "title": "2 SPOT FLOW", "age_h": 0.1, "status": "OK"},
        ],
        "flags": [],
        "gaps": [],
        "spot_flow": {
            "live_spot_ref": 46500.0,
            "venue_spread_pct": 0.05,
            "venues_agree": True,
            "coinbase_premium_bps": -4.2,
            "spot_cvd_btc": {"24h": 500.0, "7d": 1200.0, "30d": -5000.0},
            "l2_order_book": {"bands": {"1.0": {"imb_pct": -1.5}}},
        },
        "structure": {
            "d1": {
                "close": 46200.0,
                "ema21": 49500.0,
                "sma200": 68900.0,
                "live_dist_ema21_pct": -6.0,
                "live_dist_sma200_pct": -32.5,
                "atr14": 3000.0,
                "atr14_pct": 6.5,
                "rsi14": 35.0,
                "adx14": 44.0,
                "rv30_pct": 80.0,
            },
            "volume_profile": {"days": 30, "poc": 47550.0, "vah": 56100.0, "val": 41100.0},
        },
        "derivs": {
            "funding_8h_pct": {"okx": 0.005},
            "options": {"dvol": 67.7, "dvol_percentile": 94.4, "wing_skew": 8.8},
        },
        "flows": {
            "us_spot_etf_netflow_usd": {
                "1d": 12_600_000.0,
                "5d": -894_990_000.0,
                "20d": -3_857_309_369.8,
                "window_20d_end": "2026-12-18",
                "excludes": ["MSBT"],
            }
        },
        "macro": {
            "fear_greed": {"value": 12, "classification": "Extreme Fear"},
            "usd_calendar": {"status": "OK", "reason": None},
            "catalyst_schedule": {
                "shock_flag": {"active": False, "headline": "", "triggered_utc": None},
                "upcoming": [],
            },
        },
    }
    base.update(overrides)
    return base


def make_gate_pair(built_ts: float, **pack_overrides) -> tuple[dict, dict]:
    eval_iso = dt.datetime.fromtimestamp(built_ts, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    pack = {
        "protocol_version": "1.2",
        "evaluated_utc": eval_iso,
        "source": "OKX",
        "live_price": 46400.0,
        "last_closed_1d": {"date": "2026-12-19"},
        "atr14": 3012.6,
        "report_number": 26,
        "verdict": "WAIT",
        "reason": "Mid-range between OBSERVED Anchors",
        "anchors": {
            "resistance": {"date": "2026-12-09", "price": 51100.1, "tag": "OBSERVED"},
            "support": {"date": "2026-12-16", "price": 42511.6, "tag": "OBSERVED"},
            "invalidation": {"date": "2026-12-05", "price": 40787.1, "tag": "OBSERVED"},
        },
        "layer_g": {"status": "CLEAR", "tier": "NONE", "reason": "Clear", "active_events": [], "size_multiplier": 1.0},
        "layer_a": {"band_status": "MID_RANGE", "protective_trim_triggered": False, "touch_tolerance_pct": 0.5, "atr_quarter": 753.1},
        "layer_t": {"state": "BEAR", "note": "Below EMA21/SMA200", "ema21": 49651.2, "sma200": 68955.8, "pct_vs_ema21": -5.19, "pct_vs_sma200": -31.73},
        "layer_e": {
            "state": "ALL_HOSTILE",
            "data_gaps": [],
            "dxy": {"value": 106.29, "direction": "RISING"},
            "dfii10": {"value": 2.86, "direction": "RISING"},
            "etf_flows": {"netflow_20d_usd_m": -3857.31, "direction": "OUTFLOWS"},
        },
    }
    pack.update(pack_overrides)
    metrics = {
        "schema_version": "1.0",
        "pack_no": 26,
        "built_ts": built_ts,
        "evaluated_utc": eval_iso,
        "complete": True,
        "gaps": [],
        "market": {"live_price": pack["live_price"]},
    }
    return pack, metrics


class CockpitTests(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 21, 1, 20, 0, tzinfo=dt.timezone.utc).timestamp()

    def test_fresh_wait_stays_neutral_not_blind_green(self) -> None:
        nav = make_nav(self.NOW - 30 * 60)
        gp, gm = make_gate_pair(self.NOW - 3600)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["health"]["nav"], "OK")
        self.assertEqual(snap["health"]["gate"], "OK")
        self.assertEqual(snap["health"]["cortex"], "LOCAL-ONLY")
        self.assertEqual(snap["bottom_line"]["light"], "NEUTRAL")
        self.assertIn("Telegram", snap["bottom_line"]["headline"])
        self.assertEqual(snap["gate"]["anchors"]["support"]["dist_pct"], -8.38)
        self.assertEqual(snap["gate"]["anchors"]["resistance"]["dist_pct"], 10.13)

    def test_nav_gaps_and_complete_false_surface_partial(self) -> None:
        nav = make_nav(self.NOW - 1800, complete=False, full_complete=False, gaps=["sopr", "sth_sopr"])
        gp, gm = make_gate_pair(self.NOW - 1800)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["nav"]["status"], "PARTIAL")
        self.assertEqual(snap["nav"]["gaps"], ["sopr", "sth_sopr"])
        self.assertEqual(snap["bottom_line"]["light"], "AMBER")
        joined = " ".join(c["detail"] for c in snap["conflicts"])
        self.assertIn("sopr", joined)
        self.assertIn("complete: false", joined)

    def test_stale_nav_with_gaps_shows_stale_and_secondary_partial(self) -> None:
        nav = make_nav(self.NOW - 31 * 3600, complete=False, gaps=["sopr", "sth_sopr"])
        gp, gm = make_gate_pair(self.NOW - 20 * 3600)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["nav"]["status"], "STALE")
        self.assertIn("PARTIAL", snap["nav"]["secondary_statuses"])
        self.assertEqual(snap["gate"]["status"], "OK")
        self.assertEqual(snap["bottom_line"]["light"], "AMBER")

    def test_stale_gate_fails_closed_to_amber(self) -> None:
        nav = make_nav(self.NOW - 1200)
        gp, gm = make_gate_pair(self.NOW - 30 * 3600)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["gate"]["status"], "STALE")
        self.assertEqual(snap["bottom_line"]["light"], "AMBER")

    def test_future_timestamp_fails_closed_to_stale(self) -> None:
        nav = make_nav(self.NOW + 3600)
        gp, gm = make_gate_pair(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["nav"]["status"], "STALE")
        self.assertIn("future", " ".join(snap["nav"]["status_reasons"]).lower())

    def test_offline_gate_triggers_red_veto(self) -> None:
        nav = make_nav(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, None, None, gate_pack_error="HTTP 503", now_ts=self.NOW)
        self.assertEqual(snap["gate"]["status"], "OFFLINE")
        self.assertEqual(snap["bottom_line"]["light"], "RED")
        self.assertIn("OFFLINE", snap["bottom_line"]["headline"])

    def test_gate_torn_read_detected_and_fails_closed(self) -> None:
        nav = make_nav(self.NOW - 1200)
        gp, gm = make_gate_pair(self.NOW - 1200)
        gm["pack_no"] = 25
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["gate"]["status"], "OFFLINE")
        self.assertEqual(snap["bottom_line"]["light"], "RED")
        self.assertIn("Torn read", " ".join(snap["gate"]["status_reasons"]))

    def test_gate_null_support_anchor_handled_cleanly(self) -> None:
        nav = make_nav(self.NOW - 1200)
        gp, gm = make_gate_pair(self.NOW - 1200)
        gp["anchors"]["support"] = None
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertIsNone(snap["gate"]["anchors"]["support"])
        self.assertIsNotNone(snap["gate"]["anchors"]["resistance"])
        self.assertIsNotNone(snap["gate"]["anchors"]["invalidation"])

    def test_protective_trim_and_layer_g_trigger_red(self) -> None:
        nav = make_nav(self.NOW - 1200)
        gp, gm = make_gate_pair(
            self.NOW - 1200,
            verdict="PROTECTIVE_TRIM",
            layer_g={"status": "LOCKOUT", "tier": "TIER1", "reason": "FOMC window", "active_events": [{"name": "FOMC"}], "size_multiplier": 0.0},
        )
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["bottom_line"]["light"], "RED")
        severities = {c["severity"] for c in snap["conflicts"]}
        self.assertIn("veto", severities)

    def test_cortex_rejects_loopback_and_strips_private_fields(self) -> None:
        c_local = bs.normalize_cortex(remote_url="http://127.0.0.1:8787/snapshot", now_ts=self.NOW)
        self.assertEqual(c_local["status"], "LOCAL-ONLY")
        self.assertFalse(c_local["remote_feed_configured"])

        c_private = bs.normalize_cortex(remote_url="https://192.168.1.5/cortex.json", now_ts=self.NOW)
        self.assertEqual(c_private["status"], "LOCAL-ONLY")
        self.assertFalse(c_private["remote_feed_configured"])

        c_remote = bs.normalize_cortex(
            remote_url="https://example.com/sanitized-cortex.json",
            remote_payload={
                "built_ts": self.NOW - 300,
                "alarm_state": "WATCH",
                "summary": "Vol expansion watch",
                "telegram_active": True,
                "x_token": "SECRET-DO-NOT-COPY",
                "balance_pct": 42.5,
            },
            now_ts=self.NOW,
        )
        self.assertEqual(c_remote["status"], "OK")
        self.assertEqual(c_remote["badge"], "WATCH")
        serialized = repr(c_remote)
        self.assertNotIn("SECRET-DO-NOT-COPY", serialized)
        self.assertNotIn("balance_pct", serialized)
        self.assertNotIn("42.5", serialized)

    def test_timezone_formatting_pinned_utc_and_sgt_only(self) -> None:
        ts = dt.datetime(2026, 12, 19, 18, 21, 0, tzinfo=dt.timezone.utc).timestamp()
        self.assertEqual(bs.format_utc(ts), "2026-12-19 18:21 UTC")
        self.assertEqual(bs.format_sgt(ts), "2026-12-20 02:21 SGT")
        self.assertEqual(bs.format_dual(ts), "2026-12-19 18:21 UTC / 2026-12-20 02:21 SGT")

        # Scan source files for forbidden timezone labels or unsafe DOM sinks.
        forbidden_tz = re.compile(r"\b(EST|EDT|PST|PDT|CST|CDT|GMT|JST)\b")
        for fname in ("build_snapshot.py", "index.html", "app.js"):
            text = (ROOT / fname).read_text(encoding="utf-8")
            self.assertIsNone(forbidden_tz.search(text), f"Forbidden TZ label found in {fname}")
        js_text = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('timeZone: "UTC"', js_text)
        self.assertIn('timeZone: "Asia/Singapore"', js_text)
        for bad_sink in ("innerHTML", "outerHTML", "document.write", "eval("):
            self.assertNotIn(bad_sink, js_text, f"Unsafe DOM sink {bad_sink} found in app.js")
        # Ensure lowercase 404 URL is never used for BTC-GATE-Protocol.
        self.assertNotIn("github.io/btc-gate-protocol", (ROOT / "build_snapshot.py").read_text(encoding="utf-8"))
        self.assertNotIn("github.io/btc-gate-protocol", js_text)
        self.assertNotIn("github.io/btc-gate-protocol", (ROOT / "index.html").read_text(encoding="utf-8"))
        # Ensure AI data packet copy button is wired cleanly with accessible feedback.
        html_text = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="copy-packet-btn"', html_text)
        self.assertIn('role="status"', html_text)
        self.assertIn("function formatAiDataPacket", js_text)
        self.assertIn("Analysis Instructions", js_text)

    def test_tip_canary_split_elevates_to_red(self) -> None:
        nav = make_nav(
            self.NOW - 1200,
            network={
                "status": "OK",
                "tip_canary": {
                    "mempool_height": 981040,
                    "blockstream_height": 981038,
                    "height_diff": 2,
                    "hashes_match": False,
                    "split_alert": True,
                },
            },
        )
        gp, gm = make_gate_pair(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, now_ts=self.NOW)
        self.assertEqual(snap["bottom_line"]["light"], "RED")
        self.assertIn("CHAIN SPLIT", snap["bottom_line"]["headline"])
        self.assertTrue(any(c["severity"] == "veto" and "L13" in c["source"] for c in snap["conflicts"]))

    def test_coinglass_crosscheck_drift_and_lag(self) -> None:
        nav = make_nav(self.NOW - 1200)
        nav["derivs"]["coinglass_btc_global"] = {
            "ts": self.NOW - 1800,
            "global_oi_usd": 35_000_000_000.0,
            "btc_funding_8h_pct": 0.0020,
            "btc_liq_total_24h_usd": 140_000_000.0,
        }
        cg_iso = dt.datetime.fromtimestamp(self.NOW - 1200, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        old_data_ms = int((self.NOW - 7 * 86400) * 1000)
        cg = {
            "generated": cg_iso,
            "batch": 24,
            "snapshot": {
                "run_ts": cg_iso,
                "src_ts": int((self.NOW - 1500) * 1000),
                "regime": "long_unwinding",
                "oi": 36_400_000_000.0,  # +4.0% drift -> flag
                "funding_rate": 0.0021,
                "liq_total_24h": 145_000_000.0,
            },
            "metrics": [
                {
                    "slug": "bitcoin-miner-netflow",
                    "name": "Miner Net Flow",
                    "group": "miners",
                    "value": 37.5,
                    "unit": "BTC",
                    "data_ts": old_data_ms,
                    "pct_recent": 94.2,
                }
            ],
            "health": {"overview_ok": True, "metrics_ok": 15, "metrics_total": 15, "metrics_failed": []},
        }
        gp, gm = make_gate_pair(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, coinglass_payload=cg, now_ts=self.NOW)
        self.assertEqual(snap["coinglass_lane"]["status"], "OK")
        self.assertEqual(snap["coinglass_lane"]["max_onchain_lag_days"], 7)
        self.assertTrue(snap["coinglass_lane"]["crosscheck_vs_nav"]["drift_flag"])
        self.assertTrue(any(c["source"] == "CG ↔ NAV" for c in snap["conflicts"]))

    def test_coinglass_timing_gap_suppresses_false_drift(self) -> None:
        nav = make_nav(self.NOW - 1200)
        nav["derivs"]["coinglass_btc_global"] = {
            "ts": self.NOW - 1200,
            "global_oi_usd": 35_000_000_000.0,
            "btc_funding_8h_pct": 0.0020,
            "btc_liq_total_24h_usd": 140_000_000.0,
        }
        cg_iso = dt.datetime.fromtimestamp(self.NOW - 10 * 3600, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        cg = {
            "generated": cg_iso,
            "batch": 23,
            "snapshot": {"src_ts": int((self.NOW - 10 * 3600) * 1000), "oi": 40_000_000_000.0, "funding_rate": 0.02},
            "metrics": [],
            "health": {"overview_ok": True, "metrics_ok": 15, "metrics_total": 15, "metrics_failed": []},
        }
        gp, gm = make_gate_pair(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, coinglass_payload=cg, now_ts=self.NOW)
        self.assertEqual(snap["coinglass_lane"]["status"], "STALE")
        self.assertIsNone(snap["coinglass_lane"]["crosscheck_vs_nav"])

    def test_coinglass_offline_does_not_force_red(self) -> None:
        nav = make_nav(self.NOW - 1200)
        gp, gm = make_gate_pair(self.NOW - 1200)
        snap = bs.build_cockpit_snapshot(nav, gp, gm, coinglass_error="HTTP 503", now_ts=self.NOW)
        self.assertEqual(snap["coinglass_lane"]["status"], "OFFLINE")
        self.assertEqual(snap["bottom_line"]["light"], "NEUTRAL")


if __name__ == "__main__":
    unittest.main()
