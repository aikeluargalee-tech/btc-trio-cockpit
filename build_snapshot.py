#!/usr/bin/env python3
"""Read-only aggregator for BTC Trio Cockpit (Option B1).

Pure Python 3 stdlib. Reads upstream public JSON feeds from BTC-AI-Navigator
and BTC-GATE-Protocol (never re-fetches exchange APIs, never recomputes VP,
CVD, pivots, or WX). CORTEX-BTC v2.7.1 is strictly local-only unless an
explicit sanitized HTTPS remote feed URL is supplied via CORTEX_REMOTE_URL.
"""

from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import json
import math
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

# Pinned timezones: UTC and SGT (UTC+08:00; matches Asia/Singapore, no DST,
# no third-party tzdata dependency required on Windows/minimal containers).
UTC = dt.timezone.utc
SGT = dt.timezone(dt.timedelta(hours=8), name="SGT")

DEFAULT_SOURCES: dict[str, Any] = {
    "nav": {
        "name": "BTC-AI-Navigator",
        "role": "Eyes",
        "metrics_url": "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/metrics.json",
        "dashboard_url": "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/",
        "desk_url": "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/desk/",
    },
    "gate": {
        "name": "BTC-GATE-Protocol v1.2",
        "role": "Brakes",
        # Exact GitHub Pages casing matters: lowercase returns 404.
        "pack_url": "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/pack.json",
        "metrics_url": "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/metrics.json",
        "dashboard_url": "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/",
    },
    "cortex": {
        "name": "CORTEX-BTC v2.7.1",
        "role": "Smoke Alarm",
        "local_endpoint_note": "127.0.0.1:8787 (X-Token, laptop-only — never exposed)",
    },
    "coinglass": {
        "name": "btc-coinglass-snapshot",
        "role": "Internals Cross-Check",
        "latest_url": "https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/data/latest.json",
        "dashboard_url": "https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/",
    },
}

DEFAULT_THRESHOLDS: dict[str, float] = {
    "nav_max_age_h": 2.0,
    "gate_max_age_h": 28.0,
    "cortex_max_age_h": 2.0,
    "coinglass_max_age_h": 8.0,
    "cg_oi_drift_warn_pct": 3.0,
    "cg_funding_diff_warn_bps": 0.5,
    "cg_crosscheck_max_gap_h": 6.0,
    "future_skew_s": 600.0,
    "spot_drift_warn_pct": 0.5,
    "spot_drift_amber_pct": 1.0,
    "catalyst_warn_h": 72.0,
    "catalyst_urgent_h": 24.0,
}

CORTEX_ALLOWED_ALARM_STATES = frozenset(
    {"CALM", "WATCH", "ALERT", "STORM", "UNKNOWN", "OK", "WARN"}
)
HTTP_TIMEOUT_S = 15
USER_AGENT = "btc-trio-cockpit/1.0 (+https://github.com/aikeluargalee-tech/btc-trio-cockpit)"


def format_utc(ts: float | int | None) -> str | None:
    if ts is None or not _is_finite_number(ts):
        return None
    d = dt.datetime.fromtimestamp(float(ts), tz=UTC)
    return d.strftime("%Y-%m-%d %H:%M UTC")


def format_sgt(ts: float | int | None) -> str | None:
    if ts is None or not _is_finite_number(ts):
        return None
    d = dt.datetime.fromtimestamp(float(ts), tz=SGT)
    return d.strftime("%Y-%m-%d %H:%M SGT")


def format_dual(ts: float | int | None) -> str | None:
    u = format_utc(ts)
    s = format_sgt(ts)
    if u is None or s is None:
        return None
    return f"{u} / {s}"


def format_iso_utc(ts: float | int | None) -> str | None:
    if ts is None or not _is_finite_number(ts):
        return None
    d = dt.datetime.fromtimestamp(float(ts), tz=UTC)
    return d.strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _num(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    return float(value)


def _str_or_none(value: Any) -> str | None:
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned if cleaned else None
    return None


def _str_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
    return out


def _get_nested(obj: Any, *keys: str) -> Any:
    cur = obj
    for k in keys:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(k)
    return cur


def _parse_iso_utc_ts(value: Any) -> float | None:
    text = _str_or_none(value)
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(UTC).timestamp()


def _age_hours(ts: float | None, now_ts: float) -> float | None:
    if ts is None:
        return None
    return round((now_ts - ts) / 3600.0, 2)


def _pct_distance(level_price: float | None, ref_price: float | None) -> float | None:
    if level_price is None or ref_price is None or ref_price <= 0:
        return None
    return round(((level_price - ref_price) / ref_price) * 100.0, 2)


def _validate_https_remote_url(url: str | None) -> tuple[bool, str | None]:
    """Allow only public HTTPS URLs for optional remote feeds (never loopback/private)."""
    cleaned = _str_or_none(url)
    if not cleaned:
        return False, None
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme.lower() != "https":
        return False, "Rejected non-HTTPS URL for optional remote feed"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "Rejected remote URL without hostname"
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local"):
        return False, "Rejected loopback/local hostname for remote feed"
    if parsed.username or parsed.password:
        return False, "Rejected remote URL containing embedded credentials"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return True, None
    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
        return False, "Rejected non-public IP address for remote feed"
    return True, None


def fetch_json_url(url: str, timeout_s: int = HTTP_TIMEOUT_S) -> tuple[dict[str, Any] | None, str | None]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
            "Cache-Control": "no-cache",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            status = getattr(resp, "status", 200)
            if status != 200:
                return None, f"HTTP {status}"
            raw = resp.read().decode("utf-8-sig")
    except urllib.error.HTTPError as exc:
        return None, f"HTTP {exc.code}"
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return None, f"Network error: {exc}"
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        return None, f"Invalid JSON: {exc.msg}"
    if not isinstance(parsed, dict):
        return None, "Expected top-level JSON object"
    return parsed, None


def read_json_file(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        return None, f"File error: {exc}"
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        return None, f"Invalid JSON: {exc.msg}"
    if not isinstance(parsed, dict):
        return None, "Expected top-level JSON object"
    return parsed, None


def _evaluate_freshness(
    built_ts: float | None,
    now_ts: float,
    max_age_h: float,
    future_skew_s: float,
) -> tuple[bool, bool, float | None, list[str]]:
    """Return (is_stale, is_invalid_ts, age_h, reasons)."""
    reasons: list[str] = []
    if built_ts is None:
        return True, True, None, ["Missing or invalid source timestamp"]
    if built_ts > now_ts + future_skew_s:
        return True, True, _age_hours(built_ts, now_ts), ["Source timestamp is in the future"]
    age_h = _age_hours(built_ts, now_ts)
    if age_h is not None and age_h > max_age_h:
        reasons.append(f"Age {age_h:.1f}h exceeds {max_age_h:.1f}h freshness limit")
        return True, False, age_h, reasons
    return False, False, age_h, reasons


def normalize_nav(
    metrics: dict[str, Any] | None,
    fetch_error: str | None,
    now_ts: float,
    thresholds: dict[str, float] = DEFAULT_THRESHOLDS,
    source_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    meta = source_meta or DEFAULT_SOURCES["nav"]
    base: dict[str, Any] = {
        "id": "nav",
        "name": meta["name"],
        "role": meta["role"],
        "dashboard_url": meta["dashboard_url"],
        "desk_url": meta["desk_url"],
        "status": "OFFLINE",
        "secondary_statuses": [],
        "status_reasons": [],
        "built_ts": None,
        "built_utc": None,
        "built_sgt": None,
        "built_iso_utc": None,
        "age_h": None,
        "max_age_h": thresholds["nav_max_age_h"],
        "median_gap_h": None,
        "pack_no": None,
        "pack_version": None,
        "complete": None,
        "core_complete": None,
        "full_complete": None,
        "gaps": [],
        "flags": [],
        "sections": [],
        "bad_sections": [],
        "spot": None,
        "venue_spread_pct": None,
        "venues_agree": None,
        "cb_premium_bps": None,
        "cvd_24h": None,
        "cvd_7d": None,
        "cvd_30d": None,
        "l2_imb_1pct": None,
        "d1": None,
        "vp_30d": None,
        "dvol": None,
        "dvol_percentile": None,
        "wing_skew": None,
        "okx_funding_8h_pct": None,
        "etf_flows": None,
        "fear_greed": None,
        "usd_calendar": None,
        "catalyst_shock": None,
        "catalysts_upcoming": [],
        "network": None,
        "cg_global_ref": None,
    }
    if metrics is None:
        base["status_reasons"] = [fetch_error or "Upstream metrics.json unavailable"]
        return base

    built_ts = _num(metrics.get("built_ts"))
    cadence = metrics.get("build_cadence") if isinstance(metrics.get("build_cadence"), dict) else {}
    max_age_h = thresholds["nav_max_age_h"]
    is_stale, _invalid_ts, age_h, stale_reasons = _evaluate_freshness(
        built_ts, now_ts, max_age_h, thresholds["future_skew_s"]
    )

    complete = metrics.get("complete") if isinstance(metrics.get("complete"), bool) else None
    core_complete = metrics.get("core_complete") if isinstance(metrics.get("core_complete"), bool) else None
    full_complete = metrics.get("full_complete") if isinstance(metrics.get("full_complete"), bool) else None
    gaps = _str_list(metrics.get("gaps"))
    flags = _str_list(metrics.get("flags"))

    sections_raw = metrics.get("sections") if isinstance(metrics.get("sections"), list) else []
    sections: list[dict[str, Any]] = []
    bad_sections: list[str] = []
    for sec in sections_raw:
        if not isinstance(sec, dict):
            continue
        sec_id = _str_or_none(sec.get("id")) or "unknown"
        sec_status = (_str_or_none(sec.get("status")) or "UNKNOWN").upper()
        sec_age_h = _num(sec.get("age_h"))
        sections.append(
            {
                "id": sec_id,
                "title": _str_or_none(sec.get("title")) or sec_id,
                "status": sec_status,
                "age_h": round(sec_age_h, 1) if sec_age_h is not None else None,
            }
        )
        if sec_status != "OK":
            bad_sections.append(f"{sec_id}:{sec_status}")

    spot_flow = metrics.get("spot_flow") if isinstance(metrics.get("spot_flow"), dict) else {}
    spot = _num(spot_flow.get("live_spot_ref"))
    structure = metrics.get("structure") if isinstance(metrics.get("structure"), dict) else {}
    d1_raw = structure.get("d1") if isinstance(structure.get("d1"), dict) else {}
    vp_raw = structure.get("volume_profile") if isinstance(structure.get("volume_profile"), dict) else {}
    derivs = metrics.get("derivs") if isinstance(metrics.get("derivs"), dict) else {}
    options = derivs.get("options") if isinstance(derivs.get("options"), dict) else {}
    flows = metrics.get("flows") if isinstance(metrics.get("flows"), dict) else {}
    etf_raw = flows.get("us_spot_etf_netflow_usd") if isinstance(flows.get("us_spot_etf_netflow_usd"), dict) else {}
    macro = metrics.get("macro") if isinstance(metrics.get("macro"), dict) else {}
    fg_raw = macro.get("fear_greed") if isinstance(macro.get("fear_greed"), dict) else {}
    usd_cal_raw = macro.get("usd_calendar") if isinstance(macro.get("usd_calendar"), dict) else {}
    cat_raw = macro.get("catalyst_schedule") if isinstance(macro.get("catalyst_schedule"), dict) else {}
    shock_raw = cat_raw.get("shock_flag") if isinstance(cat_raw.get("shock_flag"), dict) else {}
    network_raw = metrics.get("network") if isinstance(metrics.get("network"), dict) else None
    cg_nav_raw = derivs.get("coinglass_btc_global") if isinstance(derivs.get("coinglass_btc_global"), dict) else None

    catalysts_upcoming: list[dict[str, Any]] = []
    for ev in cat_raw.get("upcoming") or []:
        if not isinstance(ev, dict):
            continue
        ev_ts = _num(ev.get("ts"))
        if ev_ts is None:
            ev_ts = _parse_iso_utc_ts(ev.get("timestamp_utc"))
        hours_from_now = round((ev_ts - now_ts) / 3600.0, 1) if ev_ts is not None else None
        if hours_from_now is not None and hours_from_now < -6.0:
            continue
        catalysts_upcoming.append(
            {
                "name": _str_or_none(ev.get("name")) or "Unnamed event",
                "tier": int(ev["tier"]) if _is_finite_number(ev.get("tier")) else None,
                "category": _str_or_none(ev.get("category")),
                "ts": ev_ts,
                "utc": format_utc(ev_ts),
                "sgt": format_sgt(ev_ts),
                "hours_from_now": hours_from_now,
            }
        )
    catalysts_upcoming.sort(key=lambda e: e["ts"] if e["ts"] is not None else float("inf"))

    partial_reasons: list[str] = []
    if complete is False:
        partial_reasons.append("NAV reports complete: false")
    elif complete is None:
        partial_reasons.append("NAV missing explicit complete flag")
    if gaps:
        partial_reasons.append(f"Declared gaps: {', '.join(gaps)}")
    if bad_sections:
        partial_reasons.append(f"Non-OK sections: {', '.join(bad_sections)}")
    if spot is None:
        partial_reasons.append("Missing spot reference price")

    secondary: list[str] = []
    if is_stale:
        status = "STALE"
        if partial_reasons:
            secondary.append("PARTIAL")
    elif partial_reasons:
        status = "PARTIAL"
    else:
        status = "OK"

    base.update(
        {
            "status": status,
            "secondary_statuses": secondary,
            "status_reasons": stale_reasons + partial_reasons,
            "built_ts": built_ts,
            "built_utc": format_utc(built_ts),
            "built_sgt": format_sgt(built_ts),
            "built_iso_utc": format_iso_utc(built_ts),
            "age_h": age_h,
            "max_age_h": max_age_h,
            "median_gap_h": _num(cadence.get("median_gap_h")),
            "pack_no": int(metrics["pack_no"]) if _is_finite_number(metrics.get("pack_no")) else None,
            "pack_version": _str_or_none(metrics.get("pack_version")),
            "complete": complete,
            "core_complete": core_complete,
            "full_complete": full_complete,
            "gaps": gaps,
            "flags": flags,
            "sections": sections,
            "bad_sections": bad_sections,
            "spot": spot,
            "venue_spread_pct": _num(spot_flow.get("venue_spread_pct")),
            "venues_agree": spot_flow.get("venues_agree") if isinstance(spot_flow.get("venues_agree"), bool) else None,
            "cb_premium_bps": _num(spot_flow.get("coinbase_premium_bps")),
            "cvd_24h": _num(_get_nested(spot_flow, "spot_cvd_btc", "24h")),
            "cvd_7d": _num(_get_nested(spot_flow, "spot_cvd_btc", "7d")),
            "cvd_30d": _num(_get_nested(spot_flow, "spot_cvd_btc", "30d")),
            "l2_imb_1pct": _num(_get_nested(spot_flow, "l2_order_book", "bands", "1.0", "imb_pct")),
            "d1": {
                "close": _num(d1_raw.get("close")),
                "ema21": _num(d1_raw.get("ema21")),
                "sma200": _num(d1_raw.get("sma200")),
                "live_dist_ema21_pct": _num(d1_raw.get("live_dist_ema21_pct")),
                "live_dist_sma200_pct": _num(d1_raw.get("live_dist_sma200_pct")),
                "atr14": _num(d1_raw.get("atr14")),
                "atr14_pct": _num(d1_raw.get("atr14_pct")),
                "rsi14": _num(d1_raw.get("rsi14")),
                "adx14": _num(d1_raw.get("adx14")),
                "rv30_pct": _num(d1_raw.get("rv30_pct")),
            },
            "vp_30d": {
                "days": int(vp_raw["days"]) if _is_finite_number(vp_raw.get("days")) else None,
                "poc": _num(vp_raw.get("poc")),
                "vah": _num(vp_raw.get("vah")),
                "val": _num(vp_raw.get("val")),
            },
            "dvol": _num(options.get("dvol")),
            "dvol_percentile": _num(options.get("dvol_percentile")),
            "wing_skew": _num(options.get("wing_skew")),
            "okx_funding_8h_pct": _num(_get_nested(derivs, "funding_8h_pct", "okx")),
            "etf_flows": {
                "d1_usd": _num(etf_raw.get("1d")),
                "d5_usd": _num(etf_raw.get("5d")),
                "d20_usd": _num(etf_raw.get("20d")),
                "window_end": _str_or_none(etf_raw.get("window_20d_end")),
                "excludes": _str_list(etf_raw.get("excludes")),
            },
            "fear_greed": {
                "value": int(fg_raw["value"]) if _is_finite_number(fg_raw.get("value")) else None,
                "classification": _str_or_none(fg_raw.get("classification")),
            },
            "usd_calendar": {
                "status": (_str_or_none(usd_cal_raw.get("status")) or "UNKNOWN").upper() if usd_cal_raw else None,
                "reason": _str_or_none(usd_cal_raw.get("reason")),
                "next_high_title": _str_or_none(usd_cal_raw.get("next_high_title")),
                "next_high_utc": format_utc(_num(usd_cal_raw.get("next_high_ts"))),
                "next_high_sgt": format_sgt(_num(usd_cal_raw.get("next_high_ts"))),
            },
            "catalyst_shock": {
                "active": bool(shock_raw.get("active")) if isinstance(shock_raw.get("active"), bool) else False,
                "headline": _str_or_none(shock_raw.get("headline")),
                "triggered_utc": _str_or_none(shock_raw.get("triggered_utc")),
            },
            "catalysts_upcoming": catalysts_upcoming[:5],
            "network": network_raw,
            "cg_global_ref": (
                {
                    "ts": _num(cg_nav_raw.get("ts")),
                    "global_oi_usd": _num(cg_nav_raw.get("global_oi_usd")),
                    "btc_funding_8h_pct": _num(cg_nav_raw.get("btc_funding_8h_pct")),
                    "btc_liq_total_24h_usd": _num(cg_nav_raw.get("btc_liq_total_24h_usd")),
                }
                if cg_nav_raw
                else None
            ),
        }
    )
    return base


def _normalize_anchor(raw: Any, live_price: float | None) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    price = _num(raw.get("price"))
    if price is None:
        return None
    return {
        "price": price,
        "date": _str_or_none(raw.get("date")),
        "tag": _str_or_none(raw.get("tag")) or "UNSPECIFIED",
        "dist_pct": _pct_distance(price, live_price),
    }


def normalize_gate(
    pack: dict[str, Any] | None,
    metrics: dict[str, Any] | None,
    pack_error: str | None,
    metrics_error: str | None,
    now_ts: float,
    thresholds: dict[str, float] = DEFAULT_THRESHOLDS,
    source_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    meta = source_meta or DEFAULT_SOURCES["gate"]
    base: dict[str, Any] = {
        "id": "gate",
        "name": meta["name"],
        "role": meta["role"],
        "dashboard_url": meta["dashboard_url"],
        "status": "OFFLINE",
        "secondary_statuses": [],
        "status_reasons": [],
        "built_ts": None,
        "built_utc": None,
        "built_sgt": None,
        "built_iso_utc": None,
        "age_h": None,
        "max_age_h": thresholds["gate_max_age_h"],
        "protocol_version": None,
        "report_number": None,
        "pack_no": None,
        "complete": None,
        "gaps": [],
        "live_price": None,
        "source_exchange": None,
        "last_closed_1d_date": None,
        "atr14": None,
        "verdict": None,
        "reason": None,
        "layer_g": None,
        "layer_a": None,
        "layer_t": None,
        "layer_e": None,
        "anchors": {"resistance": None, "support": None, "invalidation": None},
    }
    if pack is None:
        reasons = [pack_error or "Upstream pack.json unavailable"]
        if metrics_error:
            reasons.append(f"metrics.json: {metrics_error}")
        base["status_reasons"] = reasons
        return base

    pack_no_from_pack = int(pack["report_number"]) if _is_finite_number(pack.get("report_number")) else None
    pack_eval_utc = _str_or_none(pack.get("evaluated_utc"))
    metrics_pack_no = (
        int(metrics["pack_no"]) if isinstance(metrics, dict) and _is_finite_number(metrics.get("pack_no")) else None
    )
    metrics_eval_utc = _str_or_none(metrics.get("evaluated_utc")) if isinstance(metrics, dict) else None

    # Detect torn read when both pack.json and metrics.json are present.
    torn_reasons: list[str] = []
    if metrics is not None:
        if pack_no_from_pack is not None and metrics_pack_no is not None and pack_no_from_pack != metrics_pack_no:
            torn_reasons.append(f"Torn read: pack report_number ({pack_no_from_pack}) != metrics pack_no ({metrics_pack_no})")
        if pack_eval_utc and metrics_eval_utc and pack_eval_utc != metrics_eval_utc:
            torn_reasons.append(
                f"Torn read: pack evaluated_utc ({pack_eval_utc}) != metrics evaluated_utc ({metrics_eval_utc})"
            )
    if torn_reasons:
        base["status"] = "OFFLINE"
        base["status_reasons"] = torn_reasons
        base["report_number"] = pack_no_from_pack
        base["pack_no"] = metrics_pack_no
        return base

    built_ts = _num(metrics.get("built_ts")) if isinstance(metrics, dict) else None
    if built_ts is None:
        built_ts = _parse_iso_utc_ts(pack_eval_utc)

    max_age_h = thresholds["gate_max_age_h"]
    is_stale, _invalid_ts, age_h, stale_reasons = _evaluate_freshness(
        built_ts, now_ts, max_age_h, thresholds["future_skew_s"]
    )

    live_price = _num(pack.get("live_price"))
    if live_price is None and isinstance(metrics, dict):
        live_price = _num(_get_nested(metrics, "market", "live_price"))

    layer_g = pack.get("layer_g") if isinstance(pack.get("layer_g"), dict) else {}
    layer_a = pack.get("layer_a") if isinstance(pack.get("layer_a"), dict) else {}
    layer_t = pack.get("layer_t") if isinstance(pack.get("layer_t"), dict) else {}
    layer_e = pack.get("layer_e") if isinstance(pack.get("layer_e"), dict) else {}
    anchors_raw = pack.get("anchors") if isinstance(pack.get("anchors"), dict) else {}

    complete = metrics.get("complete") if isinstance(metrics, dict) and isinstance(metrics.get("complete"), bool) else None
    metrics_gaps = _str_list(metrics.get("gaps")) if isinstance(metrics, dict) else []
    layer_e_gaps = _str_list(layer_e.get("data_gaps"))
    merged_gaps = list(dict.fromkeys(metrics_gaps + layer_e_gaps))

    partial_reasons: list[str] = []
    if metrics is None:
        partial_reasons.append(f"metrics.json unavailable ({metrics_error or 'missing'})")
    if complete is False:
        partial_reasons.append("GATE reports complete: false")
    if merged_gaps:
        partial_reasons.append(f"Declared gaps: {', '.join(merged_gaps)}")
    verdict = _str_or_none(pack.get("verdict"))
    if verdict is None:
        partial_reasons.append("Missing GATE verdict")
    if live_price is None:
        partial_reasons.append("Missing GATE live_price")

    secondary: list[str] = []
    if is_stale:
        status = "STALE"
        if partial_reasons:
            secondary.append("PARTIAL")
    elif partial_reasons:
        status = "PARTIAL"
    else:
        status = "OK"

    base.update(
        {
            "status": status,
            "secondary_statuses": secondary,
            "status_reasons": stale_reasons + partial_reasons,
            "built_ts": built_ts,
            "built_utc": format_utc(built_ts),
            "built_sgt": format_sgt(built_ts),
            "built_iso_utc": format_iso_utc(built_ts),
            "age_h": age_h,
            "max_age_h": max_age_h,
            "protocol_version": _str_or_none(pack.get("protocol_version")),
            "report_number": pack_no_from_pack,
            "pack_no": metrics_pack_no,
            "complete": complete,
            "gaps": merged_gaps,
            "live_price": live_price,
            "source_exchange": _str_or_none(pack.get("source")),
            "last_closed_1d_date": _str_or_none(_get_nested(pack, "last_closed_1d", "date")),
            "atr14": _num(pack.get("atr14")),
            "verdict": verdict.upper() if verdict else None,
            "reason": _str_or_none(pack.get("reason")),
            "layer_g": {
                "status": (_str_or_none(layer_g.get("status")) or "UNKNOWN").upper(),
                "tier": _str_or_none(layer_g.get("tier")) or "UNKNOWN",
                "reason": _str_or_none(layer_g.get("reason")),
                "active_events": layer_g.get("active_events") if isinstance(layer_g.get("active_events"), list) else [],
                "size_multiplier": _num(layer_g.get("size_multiplier")),
            },
            "layer_a": {
                "band_status": (_str_or_none(layer_a.get("band_status")) or "UNKNOWN").upper(),
                "protective_trim_triggered": bool(layer_a.get("protective_trim_triggered"))
                if isinstance(layer_a.get("protective_trim_triggered"), bool)
                else None,
                "touch_tolerance_pct": _num(layer_a.get("touch_tolerance_pct")),
                "atr_quarter": _num(layer_a.get("atr_quarter")),
            },
            "layer_t": {
                "state": (_str_or_none(layer_t.get("state")) or "UNKNOWN").upper(),
                "note": _str_or_none(layer_t.get("note")),
                "ema21": _num(layer_t.get("ema21")),
                "sma200": _num(layer_t.get("sma200")),
                "pct_vs_ema21": _num(layer_t.get("pct_vs_ema21")),
                "pct_vs_sma200": _num(layer_t.get("pct_vs_sma200")),
            },
            "layer_e": {
                "state": (_str_or_none(layer_e.get("state")) or "UNKNOWN").upper(),
                "data_gaps": layer_e_gaps,
                "dxy_value": _num(_get_nested(layer_e, "dxy", "value")),
                "dxy_dir": _str_or_none(_get_nested(layer_e, "dxy", "direction")),
                "dfii10_value": _num(_get_nested(layer_e, "dfii10", "value")),
                "dfii10_dir": _str_or_none(_get_nested(layer_e, "dfii10", "direction")),
                "etf_20d_usd_m": _num(_get_nested(layer_e, "etf_flows", "netflow_20d_usd_m")),
                "etf_dir": _str_or_none(_get_nested(layer_e, "etf_flows", "direction")),
            },
            "anchors": {
                "resistance": _normalize_anchor(anchors_raw.get("resistance"), live_price),
                "support": _normalize_anchor(anchors_raw.get("support"), live_price),
                "invalidation": _normalize_anchor(anchors_raw.get("invalidation"), live_price),
            },
        }
    )
    return base


def normalize_cortex(
    remote_url: str | None = None,
    remote_payload: dict[str, Any] | None = None,
    remote_error: str | None = None,
    now_ts: float | None = None,
    thresholds: dict[str, float] = DEFAULT_THRESHOLDS,
    source_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Slot 3 honesty rule: never expose X-Token, balances, or fake live green status."""
    meta = source_meta or DEFAULT_SOURCES["cortex"]
    base: dict[str, Any] = {
        "id": "cortex",
        "name": meta["name"],
        "role": meta["role"],
        "status": "LOCAL-ONLY",
        "secondary_statuses": [],
        "badge": "LOCAL-ONLY / CHECK TELEGRAM",
        "local_endpoint_note": meta["local_endpoint_note"],
        "remote_feed_configured": False,
        "built_ts": None,
        "built_utc": None,
        "built_sgt": None,
        "built_iso_utc": None,
        "age_h": None,
        "max_age_h": thresholds["cortex_max_age_h"],
        "status_reasons": [
            "Snapshot server is bound to 127.0.0.1:8787 with X-Token auth (laptop-only).",
            "Telegram handles away-from-home smoke-alarm alerts.",
        ],
        "extension_hook": "Set optional CORTEX_REMOTE_URL (sanitized public HTTPS JSON, no X-Token or % balances) to enable remote read-only status.",
        "remote_summary": None,
        "gaps": [],
    }

    url_clean = _str_or_none(remote_url)
    if not url_clean:
        return base

    ok_url, url_err = _validate_https_remote_url(url_clean)
    if not ok_url:
        base["status"] = "LOCAL-ONLY"
        base["status_reasons"].append(f"Optional remote feed ignored: {url_err}")
        return base

    base["remote_feed_configured"] = True
    if remote_payload is None:
        base["status"] = "OFFLINE"
        base["badge"] = "REMOTE FEED OFFLINE / CHECK TELEGRAM"
        base["status_reasons"] = [
            f"Sanitized remote feed unavailable ({remote_error or 'fetch failed'}). Check Telegram."
        ]
        return base

    ts_now = now_ts if now_ts is not None else dt.datetime.now(UTC).timestamp()
    built_ts = _num(remote_payload.get("built_ts"))
    if built_ts is None:
        built_ts = _parse_iso_utc_ts(remote_payload.get("evaluated_utc"))
    is_stale, _invalid_ts, age_h, stale_reasons = _evaluate_freshness(
        built_ts, ts_now, thresholds["cortex_max_age_h"], thresholds["future_skew_s"]
    )
    # Strict allowlist: never copy balances, tokens, wallets, or raw payloads.
    raw_alarm = (_str_or_none(remote_payload.get("alarm_state")) or "UNKNOWN").upper()
    alarm_state = raw_alarm if raw_alarm in CORTEX_ALLOWED_ALARM_STATES else "UNKNOWN"
    gaps = _str_list(remote_payload.get("gaps"))
    summary_text = _str_or_none(remote_payload.get("summary"))
    telegram_active = (
        remote_payload.get("telegram_active")
        if isinstance(remote_payload.get("telegram_active"), bool)
        else None
    )

    partial_reasons: list[str] = []
    if gaps:
        partial_reasons.append(f"Declared gaps: {', '.join(gaps)}")
    if alarm_state == "UNKNOWN":
        partial_reasons.append("Missing or unrecognized alarm_state")

    secondary: list[str] = []
    if is_stale:
        status = "STALE"
        badge = "STALE / CHECK TELEGRAM"
        if partial_reasons:
            secondary.append("PARTIAL")
    elif partial_reasons:
        status = "PARTIAL"
        badge = "PARTIAL / CHECK TELEGRAM"
    else:
        status = "OK"
        badge = alarm_state

    base.update(
        {
            "status": status,
            "secondary_statuses": secondary,
            "badge": badge,
            "built_ts": built_ts,
            "built_utc": format_utc(built_ts),
            "built_sgt": format_sgt(built_ts),
            "built_iso_utc": format_iso_utc(built_ts),
            "age_h": age_h,
            "status_reasons": stale_reasons + partial_reasons,
            "gaps": gaps,
            "remote_summary": {
                "alarm_state": alarm_state,
                "summary": summary_text[:240] if summary_text else None,
                "telegram_active": telegram_active,
            },
        }
    )
    return base


def normalize_coinglass(
    payload: dict[str, Any] | None,
    fetch_error: str | None,
    now_ts: float,
    nav: dict[str, Any] | None = None,
    thresholds: dict[str, float] = DEFAULT_THRESHOLDS,
    source_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Read-only cross-check & unique daily on-chain lane from btc-coinglass-snapshot."""
    meta = source_meta or DEFAULT_SOURCES["coinglass"]
    max_age_h = thresholds.get("coinglass_max_age_h", 8.0)
    base: dict[str, Any] = {
        "id": "coinglass",
        "name": meta["name"],
        "role": meta["role"],
        "dashboard_url": meta["dashboard_url"],
        "status": "OFFLINE",
        "secondary_statuses": [],
        "status_reasons": [],
        "built_ts": None,
        "built_utc": None,
        "built_sgt": None,
        "age_h": None,
        "max_age_h": max_age_h,
        "batch": None,
        "metrics_ok": None,
        "metrics_total": None,
        "metrics_failed": [],
        "max_onchain_lag_days": None,
        "regime": None,
        "unique_highlights": [],
        "high_pctl_slugs": [],
        "crosscheck_vs_nav": None,
    }
    if payload is None:
        base["status_reasons"] = [fetch_error or "Upstream btc-coinglass-snapshot latest.json unavailable"]
        return base

    built_ts = _parse_iso_utc_ts(payload.get("generated"))
    snap = payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {}
    if built_ts is None:
        built_ts = _parse_iso_utc_ts(snap.get("run_ts"))
    is_stale, _inv_ts, age_h, stale_reasons = _evaluate_freshness(
        built_ts, now_ts, max_age_h, thresholds["future_skew_s"]
    )
    health = payload.get("health") if isinstance(payload.get("health"), dict) else {}
    m_ok = int(health["metrics_ok"]) if _is_finite_number(health.get("metrics_ok")) else None
    m_tot = int(health["metrics_total"]) if _is_finite_number(health.get("metrics_total")) else None
    m_failed = _str_list(health.get("metrics_failed"))

    featured_slugs = {
        "bitcoin-miner-netflow",
        "bitcoin-total-miner-exchange-inflows",
        "bitcoin-whale-exchange-deposit-volume",
        "bitcoin-long-term-holder-loss-exchange-inflows",
        "bitcoin-share-of-onchain-volume-in-profit",
    }
    highlights: list[dict[str, Any]] = []
    high_pctl: list[str] = []
    max_lag_days: int | None = None
    metrics_list = payload.get("metrics") if isinstance(payload.get("metrics"), list) else []
    for m in metrics_list:
        if not isinstance(m, dict):
            continue
        slug = _str_or_none(m.get("slug"))
        if not slug:
            continue
        data_ts_raw = _num(m.get("data_ts"))
        data_ts_s = (data_ts_raw / 1000.0) if (data_ts_raw and data_ts_raw > 1e11) else data_ts_raw
        lag_d: int | None = None
        data_date: str | None = None
        if data_ts_s is not None and data_ts_s > 0:
            lag_d = max(0, int((now_ts - data_ts_s) // 86400))
            data_date = dt.datetime.fromtimestamp(data_ts_s, tz=UTC).strftime("%Y-%m-%d")
            if max_lag_days is None or lag_d > max_lag_days:
                max_lag_days = lag_d
        pct_1y = _num(m.get("pct_recent"))
        if pct_1y is not None and pct_1y >= 90.0:
            high_pctl.append(f"{slug} ({pct_1y:.0f}%)")
        if slug in featured_slugs or (pct_1y is not None and pct_1y >= 90.0):
            highlights.append(
                {
                    "slug": slug,
                    "name": _str_or_none(m.get("name")) or slug,
                    "group": _str_or_none(m.get("group")) or "other",
                    "value": _num(m.get("value")),
                    "unit": _str_or_none(m.get("unit")),
                    "pct_1y": round(pct_1y, 1) if pct_1y is not None else None,
                    "data_date": data_date,
                    "data_age_days": lag_d,
                }
            )
    highlights = highlights[:8]

    # Timing-gated cross-check vs NAV's single-request coinglass_btc_global
    crosscheck: dict[str, Any] | None = None
    cg_ref = (nav or {}).get("cg_global_ref") if isinstance(nav, dict) else None
    cg_src_ms = _num(snap.get("src_ts"))
    cg_src_s = (cg_src_ms / 1000.0) if (cg_src_ms and cg_src_ms > 1e11) else (cg_src_ms or built_ts)
    if cg_ref and cg_src_s is not None and _num(cg_ref.get("ts")) is not None:
        gap_h = abs(float(cg_ref["ts"]) - cg_src_s) / 3600.0
        max_gap_h = thresholds.get("cg_crosscheck_max_gap_h", 6.0)
        if gap_h <= max_gap_h:
            oi_drift_pct = None
            nav_oi = _num(cg_ref.get("global_oi_usd"))
            cg_oi = _num(snap.get("oi"))
            if nav_oi and cg_oi and nav_oi > 0:
                oi_drift_pct = round(((cg_oi - nav_oi) / nav_oi) * 100.0, 2)

            fr_diff_bps = None
            nav_fr = _num(cg_ref.get("btc_funding_8h_pct"))
            cg_fr = _num(snap.get("funding_rate"))
            if nav_fr is not None and cg_fr is not None:
                fr_diff_bps = round((cg_fr - nav_fr) * 100.0, 3)  # % -> bps (x100)

            liq_drift_pct = None
            nav_liq = _num(cg_ref.get("btc_liq_total_24h_usd"))
            cg_liq = _num(snap.get("liq_total_24h"))
            if nav_liq and cg_liq and nav_liq > 0:
                liq_drift_pct = round(((cg_liq - nav_liq) / nav_liq) * 100.0, 2)

            drift_flag = bool(
                (oi_drift_pct is not None and abs(oi_drift_pct) >= thresholds.get("cg_oi_drift_warn_pct", 3.0))
                or (fr_diff_bps is not None and abs(fr_diff_bps) >= thresholds.get("cg_funding_diff_warn_bps", 0.5))
            )
            crosscheck = {
                "ts_gap_h": round(gap_h, 2),
                "oi_usd_drift_pct": oi_drift_pct,
                "funding_8h_diff_bps": fr_diff_bps,
                "liq_24h_drift_pct": liq_drift_pct,
                "drift_flag": drift_flag,
            }

    partial_reasons: list[str] = []
    if health.get("overview_ok") is False:
        partial_reasons.append("CoinGlass overview_ok is false")
    if m_failed:
        partial_reasons.append(f"Failed metrics: {', '.join(m_failed)}")
    elif m_ok is not None and m_tot is not None and m_ok < m_tot:
        partial_reasons.append(f"Only {m_ok}/{m_tot} on-chain metrics OK")

    secondary: list[str] = []
    if is_stale:
        status = "STALE"
        if partial_reasons:
            secondary.append("PARTIAL")
    elif partial_reasons:
        status = "PARTIAL"
    else:
        status = "OK"

    base.update(
        {
            "status": status,
            "secondary_statuses": secondary,
            "status_reasons": stale_reasons + partial_reasons,
            "built_ts": built_ts,
            "built_utc": format_utc(built_ts),
            "built_sgt": format_sgt(built_ts),
            "age_h": age_h,
            "batch": int(payload["batch"]) if _is_finite_number(payload.get("batch")) else None,
            "metrics_ok": m_ok,
            "metrics_total": m_tot,
            "metrics_failed": m_failed,
            "max_onchain_lag_days": max_lag_days,
            "regime": _str_or_none(snap.get("regime")),
            "unique_highlights": highlights,
            "high_pctl_slugs": high_pctl,
            "crosscheck_vs_nav": crosscheck,
        }
    )
    return base


def build_conflicts_and_bottom_line(
    nav: dict[str, Any],
    gate: dict[str, Any],
    cortex: dict[str, Any],
    thresholds: dict[str, float] = DEFAULT_THRESHOLDS,
    coinglass: dict[str, Any] | None = None,
) -> tuple[list[dict[str, str]], dict[str, Any]]:
    conflicts: list[dict[str, str]] = []

    def add(severity: str, source: str, detail: str) -> None:
        conflicts.append({"severity": severity, "source": source, "detail": detail})

    # 1. Layer availability, staleness, partial/gap honesty
    for layer_key, layer in (("NAV", nav), ("GATE", gate)):
        st = layer["status"]
        if st == "OFFLINE":
            add("veto", layer_key, f"{layer_key} is OFFLINE: {'; '.join(layer['status_reasons']) or 'unavailable'}")
        elif st == "STALE":
            add("warn", layer_key, f"{layer_key} is STALE: {'; '.join(layer['status_reasons'])}")
        elif st == "PARTIAL":
            add("warn", layer_key, f"{layer_key} is PARTIAL: {'; '.join(layer['status_reasons'])}")

    if nav.get("gaps"):
        add("warn", "NAV", f"Declared data gaps (not zero): {', '.join(nav['gaps'])}")
    if gate.get("gaps"):
        add("warn", "GATE", f"Declared data gaps (not zero): {', '.join(gate['gaps'])}")

    # 2. GATE vetoes & event windows
    layer_g = gate.get("layer_g") or {}
    g_status = (layer_g.get("status") or "").upper()
    g_events = layer_g.get("active_events") or []
    g_mult = layer_g.get("size_multiplier")
    if gate["status"] != "OFFLINE":
        if g_status and g_status not in ("CLEAR", "UNKNOWN"):
            add("veto", "GATE · G", f"Event gate {g_status} (tier {layer_g.get('tier')}): {layer_g.get('reason') or 'active window'}")
        elif g_events:
            add("veto", "GATE · G", f"{len(g_events)} active calendar event(s) in gate window")
        elif g_mult is not None and g_mult < 1.0:
            add("warn", "GATE · G", f"Size multiplier reduced to {g_mult:.2f}x")

    layer_a = gate.get("layer_a") or {}
    if layer_a.get("protective_trim_triggered") is True:
        add("veto", "GATE · A", "Protective trim rule triggered at anchor band")

    verdict = gate.get("verdict")
    if verdict == "PROTECTIVE_TRIM":
        add("veto", "GATE", f"Verdict is PROTECTIVE_TRIM: {gate.get('reason') or 'defensive trim active'}")
    elif verdict == "WATCH":
        add("warn", "GATE", f"Verdict is WATCH: {gate.get('reason') or 'approaching OBSERVED anchor'}")

    # 3. Structural / flow disagreements (factual only, no fake score)
    layer_t = gate.get("layer_t") or {}
    layer_e = gate.get("layer_e") or {}
    t_state = (layer_t.get("state") or "").upper()
    e_state = (layer_e.get("state") or "").upper()
    if t_state == "BEAR":
        add("info", "GATE · T", f"1D trend is BEAR ({layer_t.get('note') or 'below key moving averages'})")
    if e_state in ("ALL_HOSTILE", "HOSTILE"):
        add("warn", "GATE · E", f"Macro/ETF environment is {e_state}")

    cvd_24h = nav.get("cvd_24h")
    if t_state == "BEAR" and cvd_24h is not None and cvd_24h > 0:
        add("info", "NAV ↔ GATE", f"Short-term spot CVD 24h is positive (+{cvd_24h:,.0f} BTC) while GATE 1D trend is BEAR")
    if nav.get("venues_agree") is False:
        spread = nav.get("venue_spread_pct")
        spread_txt = f" ({spread:.3f}% spread)" if spread is not None else ""
        add("warn", "NAV", f"Spot venues disagree{spread_txt}")

    nav_spot = nav.get("spot")
    gate_spot = gate.get("live_price")
    spot_drift_pct: float | None = None
    if nav_spot is not None and gate_spot is not None and gate_spot > 0:
        spot_drift_pct = round(((nav_spot - gate_spot) / gate_spot) * 100.0, 2)
        if abs(spot_drift_pct) >= thresholds["spot_drift_warn_pct"]:
            add(
                "warn",
                "NAV ↔ GATE",
                f"Spot snapshot drift {spot_drift_pct:+.2f}% (NAV ${nav_spot:,.2f} vs GATE ${gate_spot:,.2f} — different build times)",
            )

    # 4. Macro calendar & catalysts
    shock = nav.get("catalyst_shock") or {}
    if shock.get("active") is True:
        add("veto", "NAV · SHOCK", f"Shock flag active: {shock.get('headline') or 'unspecified catalyst'}")

    usd_cal = nav.get("usd_calendar") or {}
    cal_status = (usd_cal.get("status") or "").upper()
    if cal_status and cal_status not in ("OK", "UNKNOWN"):
        add("info", "NAV · CAL", f"USD macro calendar {cal_status}: {usd_cal.get('reason') or 'feed unavailable'}")

    urgent_tier1 = False
    for ev in nav.get("catalysts_upcoming") or []:
        hrs = ev.get("hours_from_now")
        if hrs is None or hrs > thresholds["catalyst_warn_h"]:
            continue
        tier = ev.get("tier")
        when_txt = f"{ev['utc']} / {ev['sgt']}" if ev.get("utc") and ev.get("sgt") else "TBD"
        if tier == 1 and hrs <= thresholds["catalyst_urgent_h"]:
            urgent_tier1 = True
            sev = "warn"
        elif tier == 1:
            sev = "warn"
        else:
            sev = "info"
        label = "in progress" if hrs < 0 else f"in {hrs:.1f}h"
        add(sev, f"NAV · T{tier or '?'}", f"{ev['name']} ({label} · {when_txt})")

    # 5. L13 Tip Canary & CoinGlass Internals Cross-Check
    tip_canary = _get_nested(nav, "network", "tip_canary") or {}
    tip_split = tip_canary.get("split_alert") is True
    if tip_split:
        add(
            "veto",
            "NAV · L13",
            f"Chain-split canary triggered: mempool.space={tip_canary.get('mempool_height')} vs blockstream.info={tip_canary.get('blockstream_height')} (diff={tip_canary.get('height_diff')}, hashes_match={tip_canary.get('hashes_match')})",
        )

    if coinglass and coinglass.get("status") != "OFFLINE":
        if coinglass["status"] in ("STALE", "PARTIAL"):
            add("warn", "COINGLASS", f"Internals lane is {coinglass['status']}: {'; '.join(coinglass.get('status_reasons') or [])}")
        xc = coinglass.get("crosscheck_vs_nav") or {}
        if xc.get("drift_flag") is True:
            add(
                "warn",
                "CG ↔ NAV",
                f"Cross-check drift: OI {xc.get('oi_usd_drift_pct')}% · Funding {xc.get('funding_8h_diff_bps')} bps (gap {xc.get('ts_gap_h')}h)",
            )
        if coinglass.get("high_pctl_slugs"):
            add("info", "COINGLASS", f"1Y >=90th pct on-chain: {', '.join(coinglass['high_pctl_slugs'][:4])}")
    elif coinglass and coinglass.get("status") == "OFFLINE" and coinglass.get("status_reasons"):
        add("info", "COINGLASS", f"Internals lane OFFLINE (optional cross-check): {'; '.join(coinglass['status_reasons'])}")

    # 6. CORTEX honesty reminder
    if cortex["status"] == "LOCAL-ONLY":
        add("info", "CORTEX", "Local-only smoke alarm (127.0.0.1:8787); Telegram carries remote alerts.")
    elif cortex["status"] in ("OFFLINE", "STALE", "PARTIAL"):
        add("warn", "CORTEX", f"Remote smoke-alarm feed is {cortex['status']}; check Telegram.")

    # Bottom line strictly obeys: NAV informs -> GATE decides -> CORTEX warns
    nav_degraded = nav["status"] in ("OFFLINE", "STALE", "PARTIAL")
    gate_degraded = gate["status"] in ("OFFLINE", "STALE", "PARTIAL")
    gate_veto = (
        gate["status"] == "OFFLINE"
        or verdict == "PROTECTIVE_TRIM"
        or layer_a.get("protective_trim_triggered") is True
        or (g_status not in ("", "CLEAR", "UNKNOWN"))
        or bool(g_events)
        or shock.get("active") is True
        or tip_split
    )
    amber_trigger = (
        nav_degraded
        or gate_degraded
        or cortex["status"] in ("OFFLINE", "STALE", "PARTIAL")
        or verdict == "WATCH"
        or urgent_tier1
        or nav.get("venues_agree") is False
        or (spot_drift_pct is not None and abs(spot_drift_pct) >= thresholds["spot_drift_amber_pct"])
    )

    if gate_veto:
        light = "RED"
        if gate["status"] == "OFFLINE":
            headline = "DATA OFFLINE — DO NOT ACT"
        elif tip_split:
            headline = "CHAIN SPLIT / TIP DIVERGENCE — FREEZE ACTIONS"
        else:
            headline = "VETO / PROTECTIVE ACTION ACTIVE"
    elif amber_trigger:
        light = "AMBER"
        if nav_degraded or gate_degraded:
            headline = f"CAUTION — STALE/PARTIAL DATA (GATE: {verdict or 'UNKNOWN'})"
        else:
            headline = f"CAUTION — CHECK FLAGS (GATE: {verdict or 'UNKNOWN'})"
    else:
        light = "NEUTRAL"
        headline = f"{verdict or 'WAIT'} — NAV+GATE fresh · CORTEX on Telegram"

    nav_line = (
        f"OFFLINE ({'; '.join(nav['status_reasons'])})"
        if nav["status"] == "OFFLINE"
        else (
            f"Spot ${nav['spot']:,.2f}" if nav.get("spot") is not None else "Spot N/A"
        )
        + f" · {nav['status']}"
        + (f" ({nav['age_h']:.1f}h old)" if nav.get("age_h") is not None else "")
        + (f" · gaps: {', '.join(nav['gaps'])}" if nav.get("gaps") else "")
    )
    gate_line = (
        f"OFFLINE ({'; '.join(gate['status_reasons'])})"
        if gate["status"] == "OFFLINE"
        else f"Verdict {verdict or 'UNKNOWN'} · G:{g_status or '?'} / A:{layer_a.get('band_status', '?')} / T:{t_state or '?'} / E:{e_state or '?'}"
        + (f" · {gate['age_h']:.1f}h old" if gate.get("age_h") is not None else "")
    )
    cortex_line = (
        "LOCAL-ONLY — check Telegram for smoke-alarm alerts."
        if cortex["status"] == "LOCAL-ONLY"
        else f"{cortex['status']} — {cortex.get('badge')}"
    )

    bottom_line = {
        "light": light,
        "headline": headline,
        "rule": "NAV informs → GATE decides → CORTEX warns",
        "nav_informs": nav_line,
        "gate_decides": gate_line,
        "cortex_warns": cortex_line,
        "spot_drift_pct": spot_drift_pct,
    }
    return conflicts, bottom_line


def build_cockpit_snapshot(
    nav_metrics: dict[str, Any] | None,
    gate_pack: dict[str, Any] | None,
    gate_metrics: dict[str, Any] | None,
    *,
    nav_error: str | None = None,
    gate_pack_error: str | None = None,
    gate_metrics_error: str | None = None,
    cortex_remote_url: str | None = None,
    cortex_payload: dict[str, Any] | None = None,
    cortex_error: str | None = None,
    coinglass_payload: dict[str, Any] | None = None,
    coinglass_error: str | None = None,
    now_ts: float | None = None,
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    ts = now_ts if now_ts is not None else dt.datetime.now(UTC).timestamp()
    cfg = dict(DEFAULT_THRESHOLDS)
    if thresholds:
        cfg.update(thresholds)

    nav = normalize_nav(nav_metrics, nav_error, ts, cfg)
    gate = normalize_gate(gate_pack, gate_metrics, gate_pack_error, gate_metrics_error, ts, cfg)
    cortex = normalize_cortex(cortex_remote_url, cortex_payload, cortex_error, ts, cfg)
    coinglass = (
        normalize_coinglass(coinglass_payload, coinglass_error, ts, nav, cfg)
        if (coinglass_payload is not None or coinglass_error is not None)
        else None
    )
    conflicts, bottom_line = build_conflicts_and_bottom_line(nav, gate, cortex, cfg, coinglass=coinglass)

    health = {
        "nav": nav["status"],
        "gate": gate["status"],
        "cortex": cortex["status"],
    }
    if coinglass is not None:
        health["coinglass"] = coinglass["status"]

    out = {
        "schema_version": "1.0",
        "app": "btc-trio-cockpit",
        "built_ts": round(ts, 0),
        "built_iso_utc": format_iso_utc(ts),
        "built_utc": format_utc(ts),
        "built_sgt": format_sgt(ts),
        "built_dual": format_dual(ts),
        "sources": DEFAULT_SOURCES,
        "thresholds": cfg,
        "health": health,
        "nav": nav,
        "gate": gate,
        "cortex": cortex,
        "conflicts": conflicts,
        "bottom_line": bottom_line,
    }
    if coinglass is not None:
        out["coinglass_lane"] = coinglass
    return out


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Build unified read-only cockpit snapshot JSON.")
    p.add_argument("--out", default="data/cockpit.json", help="Output JSON path")
    p.add_argument("--nav-metrics-file", help="Optional local NAV metrics.json (for offline testing)")
    p.add_argument("--gate-pack-file", help="Optional local GATE pack.json (for offline testing)")
    p.add_argument("--gate-metrics-file", help="Optional local GATE metrics.json (for offline testing)")
    p.add_argument("--coinglass-file", help="Optional CoinGlass latest.json (for offline testing)")
    p.add_argument("--cortex-remote-url", default=os.environ.get("CORTEX_REMOTE_URL", ""))
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.nav_metrics_file:
        nav_metrics, nav_err = read_json_file(Path(args.nav_metrics_file))
    else:
        nav_metrics, nav_err = fetch_json_url(DEFAULT_SOURCES["nav"]["metrics_url"])

    if args.gate_pack_file:
        gate_pack, gate_pack_err = read_json_file(Path(args.gate_pack_file))
    else:
        gate_pack, gate_pack_err = fetch_json_url(DEFAULT_SOURCES["gate"]["pack_url"])

    if args.gate_metrics_file:
        gate_metrics, gate_metrics_err = read_json_file(Path(args.gate_metrics_file))
    else:
        gate_metrics, gate_metrics_err = fetch_json_url(DEFAULT_SOURCES["gate"]["metrics_url"])

    if args.coinglass_file:
        cg_payload, cg_err = read_json_file(Path(args.coinglass_file))
    else:
        cg_payload, cg_err = fetch_json_url(DEFAULT_SOURCES["coinglass"]["latest_url"])

    cortex_url = _str_or_none(args.cortex_remote_url)
    cortex_payload: dict[str, Any] | None = None
    cortex_err: str | None = None
    if cortex_url:
        ok, err = _validate_https_remote_url(cortex_url)
        if ok:
            cortex_payload, cortex_err = fetch_json_url(cortex_url)
        else:
            cortex_err = err

    snapshot = build_cockpit_snapshot(
        nav_metrics,
        gate_pack,
        gate_metrics,
        nav_error=nav_err,
        gate_pack_error=gate_pack_err,
        gate_metrics_error=gate_metrics_err,
        cortex_remote_url=cortex_url,
        cortex_payload=cortex_payload,
        cortex_error=cortex_err,
        coinglass_payload=cg_payload,
        coinglass_error=cg_err,
    )

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(
        f"Wrote {out_path} | built={snapshot['built_dual']} | "
        f"NAV={snapshot['health']['nav']} GATE={snapshot['health']['gate']} CORTEX={snapshot['health']['cortex']} "
        f"CG={snapshot['health'].get('coinglass', 'N/A')} | light={snapshot['bottom_line']['light']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
