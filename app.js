/* BTC Trio Cockpit — safe DOM renderer (createElement + textContent only).
 * All timestamps explicitly pinned to UTC and Asia/Singapore (SGT, UTC+8).
 */
"use strict";

const DEFAULT_CONFIG = {
  sources: {
    nav: {
      name: "BTC-AI-Navigator",
      metrics_url: "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/metrics.json",
      dashboard_url: "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/",
      desk_url: "https://aikeluargalee-tech.github.io/BTC-AI-Navigator/desk/",
    },
    gate: {
      name: "BTC-GATE-Protocol v1.2",
      pack_url: "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/pack.json",
      metrics_url: "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/metrics.json",
      dashboard_url: "https://aikeluargalee-tech.github.io/BTC-GATE-Protocol/",
    },
    cortex: {
      name: "CORTEX-BTC v2.7.1",
      local_endpoint_note: "127.0.0.1:8787 (X-Token, laptop-only — never exposed)",
    },
    coinglass: {
      name: "btc-coinglass-snapshot",
      latest_url: "https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/data/latest.json",
      dashboard_url: "https://aikeluargalee-tech.github.io/btc-coinglass-snapshot/",
    },
  },
  thresholds: {
    nav_max_age_h: 2.0,
    gate_max_age_h: 28.0,
    cortex_max_age_h: 2.0,
    coinglass_max_age_h: 8.0,
    cg_oi_drift_warn_pct: 3.0,
    cg_funding_diff_warn_bps: 0.5,
    cg_crosscheck_max_gap_h: 6.0,
    future_skew_s: 600.0,
    spot_drift_warn_pct: 0.5,
    spot_drift_amber_pct: 1.0,
    catalyst_warn_h: 72.0,
    catalyst_urgent_h: 24.0,
  },
};

const UTC_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const SGT_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const GLYPHS = {
  OK: "✓",
  PARTIAL: "◐",
  STALE: "⏱",
  OFFLINE: "✕",
  "LOCAL-ONLY": "◎",
};

const LIGHT_META = {
  RED: { glyph: "■", label: "STOP / VETO" },
  AMBER: { glyph: "▲", label: "CAUTION" },
  NEUTRAL: { glyph: "●", label: "WAIT / OBSERVE" },
};

let activeConfig = DEFAULT_CONFIG;
let lastSnapshot = null;
let lastModeLabel = "GitHub Actions snapshot (./data/cockpit.json)";
let lastCopyMessage = "";
const copyTimers = new WeakMap();

function formatWithParts(fmt, tsSec, tzSuffix) {
  if (!isFiniteNum(tsSec)) return null;
  const parts = fmt.formatToParts(new Date(tsSec * 1000));
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute} ${tzSuffix}`;
}

function fmtUtc(tsSec) {
  return formatWithParts(UTC_FMT, tsSec, "UTC");
}

function fmtSgt(tsSec) {
  return formatWithParts(SGT_FMT, tsSec, "SGT");
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function num(v) {
  return isFiniteNum(v) ? v : null;
}

function strOrNull(v) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
}

function strList(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
}

function safeHref(url, fallback) {
  try {
    const parsed = new URL(String(url || ""), window.location.href);
    return parsed.protocol === "https:" ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
}

function fmtUsd(v, decimals = 0) {
  if (!isFiniteNum(v)) return "N/A";
  return "$" + v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtSignedUsdM(v) {
  if (!isFiniteNum(v)) return "N/A";
  const m = v / 1e6;
  const sign = m > 0 ? "+" : m < 0 ? "-" : "";
  return `${sign}$${Math.abs(m).toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}M`;
}

function fmtSignedNum(v, decimals = 0, suffix = "") {
  if (!isFiniteNum(v)) return "N/A";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}${suffix}`;
}

function fmtAge(ageH) {
  if (!isFiniteNum(ageH)) return "age unknown";
  if (ageH < 0) return `clock ${ageH.toFixed(1)}h`;
  return `${ageH.toFixed(1)}h old`;
}

function parseIsoUtcTs(s) {
  const clean = strOrNull(s);
  if (!clean) return null;
  const ms = Date.parse(clean);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (k === "className") node.className = v;
    else if (k.startsWith("data-")) node.setAttribute(k, String(v));
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
}

function clearAndAppend(container, ...nodes) {
  container.replaceChildren(...nodes.filter(Boolean));
}

function setPill(pillEl, prefix, status) {
  const st = GLYPHS[status] ? status : "OFFLINE";
  pillEl.setAttribute("data-status", st);
  const glyph = pillEl.querySelector(".pill-glyph");
  const state = pillEl.querySelector(".pill-state");
  if (glyph) glyph.textContent = GLYPHS[st];
  if (state) state.textContent = st;
  else pillEl.textContent = `${GLYPHS[st]} ${prefix ? prefix + ": " : ""}${st}`;
}

function announce(msg) {
  const region = document.getElementById("live-status");
  if (region) region.textContent = msg;
}

function buildMetricTile(label, value, sub) {
  return el(
    "div",
    { className: "metric-tile" },
    el("dt", {}, label),
    el("dd", {}, value, sub ? el("span", { className: "metric-sub" }, sub) : null)
  );
}

function renderCardBadges(pillId, textId, secondaryHostParent, layer) {
  const pill = document.getElementById(pillId);
  const text = document.getElementById(textId);
  const st = GLYPHS[layer.status] ? layer.status : "OFFLINE";
  pill.setAttribute("data-status", st);
  const glyph = pill.querySelector(".pill-glyph");
  if (glyph) glyph.textContent = GLYPHS[st];
  text.textContent = st;

  const existing = secondaryHostParent.querySelectorAll(".pill-secondary");
  existing.forEach((n) => n.remove());
  for (const sec of layer.secondary_statuses || []) {
    secondaryHostParent.appendChild(
      el("span", { className: "pill pill-secondary", "data-status": sec }, `${GLYPHS[sec] || "!"} ${sec}`)
    );
  }
}

function recomputeAge(layer, nowSec) {
  if (!isFiniteNum(layer.built_ts)) return null;
  return Math.round(((nowSec - layer.built_ts) / 3600) * 100) / 100;
}

function evaluateClientFreshness(builtTs, nowSec, maxAgeH, futureSkewS) {
  if (!isFiniteNum(builtTs)) return { stale: true, ageH: null, reasons: ["Missing or invalid source timestamp"] };
  const ageH = Math.round(((nowSec - builtTs) / 3600) * 100) / 100;
  if (builtTs > nowSec + futureSkewS) {
    return { stale: true, ageH, reasons: ["Source timestamp is in the future"] };
  }
  if (ageH > maxAgeH) {
    return { stale: true, ageH, reasons: [`Age ${ageH.toFixed(1)}h exceeds ${maxAgeH.toFixed(1)}h freshness limit`] };
  }
  return { stale: false, ageH, reasons: [] };
}

function normalizeNavClient(m, err, nowSec, cfg) {
  const meta = cfg.sources.nav;
  const thr = cfg.thresholds;
  const base = {
    id: "nav",
    name: meta.name,
    dashboard_url: meta.dashboard_url,
    desk_url: meta.desk_url,
    status: "OFFLINE",
    secondary_statuses: [],
    status_reasons: [],
    built_ts: null,
    built_utc: null,
    built_sgt: null,
    age_h: null,
    max_age_h: thr.nav_max_age_h,
    median_gap_h: null,
    complete: null,
    gaps: [],
    bad_sections: [],
    spot: null,
    venues_agree: null,
    venue_spread_pct: null,
    cb_premium_bps: null,
    cvd_24h: null,
    cvd_7d: null,
    cvd_30d: null,
    d1: null,
    vp_30d: null,
    dvol: null,
    dvol_percentile: null,
    okx_funding_8h_pct: null,
    etf_flows: null,
    fear_greed: null,
    usd_calendar: null,
    catalyst_shock: { active: false },
    catalysts_upcoming: [],
  };
  if (!m || typeof m !== "object" || Array.isArray(m)) {
    base.status_reasons = [err || "Upstream metrics.json unavailable"];
    return base;
  }
  const builtTs = num(m.built_ts);
  const fresh = evaluateClientFreshness(builtTs, nowSec, thr.nav_max_age_h, thr.future_skew_s);
  const complete = typeof m.complete === "boolean" ? m.complete : null;
  const gaps = strList(m.gaps);
  const sections = Array.isArray(m.sections) ? m.sections : [];
  const badSections = [];
  for (const s of sections) {
    if (!s || typeof s !== "object") continue;
    const st = (strOrNull(s.status) || "UNKNOWN").toUpperCase();
    if (st !== "OK") badSections.push(`${strOrNull(s.id) || "unknown"}:${st}`);
  }
  const sf = m.spot_flow && typeof m.spot_flow === "object" ? m.spot_flow : {};
  const stObj = m.structure && typeof m.structure === "object" ? m.structure : {};
  const d1 = stObj.d1 && typeof stObj.d1 === "object" ? stObj.d1 : {};
  const vp = stObj.volume_profile && typeof stObj.volume_profile === "object" ? stObj.volume_profile : {};
  const derivs = m.derivs && typeof m.derivs === "object" ? m.derivs : {};
  const opts = derivs.options && typeof derivs.options === "object" ? derivs.options : {};
  const etf = m.flows && m.flows.us_spot_etf_netflow_usd && typeof m.flows.us_spot_etf_netflow_usd === "object"
    ? m.flows.us_spot_etf_netflow_usd : {};
  const macro = m.macro && typeof m.macro === "object" ? m.macro : {};
  const fg = macro.fear_greed && typeof macro.fear_greed === "object" ? macro.fear_greed : {};
  const cal = macro.usd_calendar && typeof macro.usd_calendar === "object" ? macro.usd_calendar : {};
  const cat = macro.catalyst_schedule && typeof macro.catalyst_schedule === "object" ? macro.catalyst_schedule : {};
  const shock = cat.shock_flag && typeof cat.shock_flag === "object" ? cat.shock_flag : {};
  const spot = num(sf.live_spot_ref);

  const partialReasons = [];
  if (complete === false) partialReasons.push("NAV reports complete: false");
  else if (complete === null) partialReasons.push("NAV missing explicit complete flag");
  if (gaps.length) partialReasons.push(`Declared gaps: ${gaps.join(", ")}`);
  if (badSections.length) partialReasons.push(`Non-OK sections: ${badSections.join(", ")}`);
  if (spot === null) partialReasons.push("Missing spot reference price");

  const secondary = [];
  let status = "OK";
  if (fresh.stale) {
    status = "STALE";
    if (partialReasons.length) secondary.push("PARTIAL");
  } else if (partialReasons.length) {
    status = "PARTIAL";
  }

  const upcoming = [];
  if (Array.isArray(cat.upcoming)) {
    for (const ev of cat.upcoming) {
      if (!ev || typeof ev !== "object") continue;
      const evTs = num(ev.ts) ?? parseIsoUtcTs(ev.timestamp_utc);
      const hrs = isFiniteNum(evTs) ? Math.round(((evTs - nowSec) / 3600) * 10) / 10 : null;
      if (hrs !== null && hrs < -6) continue;
      upcoming.push({
        name: strOrNull(ev.name) || "Unnamed event",
        tier: isFiniteNum(ev.tier) ? Math.trunc(ev.tier) : null,
        ts: evTs,
        utc: fmtUtc(evTs),
        sgt: fmtSgt(evTs),
        hours_from_now: hrs,
      });
    }
    upcoming.sort((a, b) => (a.ts ?? Infinity) - (b.ts ?? Infinity));
  }

  return {
    ...base,
    status,
    secondary_statuses: secondary,
    status_reasons: [...fresh.reasons, ...partialReasons],
    built_ts: builtTs,
    built_utc: fmtUtc(builtTs),
    built_sgt: fmtSgt(builtTs),
    age_h: fresh.ageH,
    median_gap_h: m.build_cadence ? num(m.build_cadence.median_gap_h) : null,
    pack_no: isFiniteNum(m.pack_no) ? Math.trunc(m.pack_no) : null,
    pack_version: strOrNull(m.pack_version),
    complete,
    gaps,
    bad_sections: badSections,
    spot,
    venues_agree: typeof sf.venues_agree === "boolean" ? sf.venues_agree : null,
    venue_spread_pct: num(sf.venue_spread_pct),
    cb_premium_bps: num(sf.coinbase_premium_bps),
    cvd_24h: sf.spot_cvd_btc ? num(sf.spot_cvd_btc["24h"]) : null,
    cvd_7d: sf.spot_cvd_btc ? num(sf.spot_cvd_btc["7d"]) : null,
    cvd_30d: sf.spot_cvd_btc ? num(sf.spot_cvd_btc["30d"]) : null,
    d1: {
      ema21: num(d1.ema21),
      sma200: num(d1.sma200),
      live_dist_ema21_pct: num(d1.live_dist_ema21_pct),
      live_dist_sma200_pct: num(d1.live_dist_sma200_pct),
      rsi14: num(d1.rsi14),
      atr14: num(d1.atr14),
      rv30_pct: num(d1.rv30_pct),
    },
    vp_30d: {
      poc: num(vp.poc),
      vah: num(vp.vah),
      val: num(vp.val),
    },
    dvol: num(opts.dvol),
    dvol_percentile: num(opts.dvol_percentile),
    okx_funding_8h_pct: derivs.funding_8h_pct ? num(derivs.funding_8h_pct.okx) : null,
    etf_flows: {
      d1_usd: num(etf["1d"]),
      d5_usd: num(etf["5d"]),
      d20_usd: num(etf["20d"]),
      window_end: strOrNull(etf.window_20d_end),
    },
    fear_greed: {
      value: isFiniteNum(fg.value) ? Math.trunc(fg.value) : null,
      classification: strOrNull(fg.classification),
    },
    usd_calendar: {
      status: strOrNull(cal.status) ? strOrNull(cal.status).toUpperCase() : null,
      reason: strOrNull(cal.reason),
    },
    catalyst_shock: {
      active: shock.active === true,
      headline: strOrNull(shock.headline),
    },
    catalysts_upcoming: upcoming.slice(0, 5),
    network: m.network && typeof m.network === "object" ? m.network : null,
    cg_global_ref: derivs.coinglass_btc_global && typeof derivs.coinglass_btc_global === "object"
      ? {
          ts: num(derivs.coinglass_btc_global.ts),
          global_oi_usd: num(derivs.coinglass_btc_global.global_oi_usd),
          btc_funding_8h_pct: num(derivs.coinglass_btc_global.btc_funding_8h_pct),
          btc_liq_total_24h_usd: num(derivs.coinglass_btc_global.btc_liq_total_24h_usd),
        }
      : null,
  };
}

function normalizeAnchorClient(raw, livePrice) {
  if (!raw || typeof raw !== "object") return null;
  const price = num(raw.price);
  if (price === null) return null;
  const dist = isFiniteNum(livePrice) && livePrice > 0
    ? Math.round((((price - livePrice) / livePrice) * 100) * 100) / 100
    : null;
  return {
    price,
    date: strOrNull(raw.date),
    tag: strOrNull(raw.tag) || "UNSPECIFIED",
    dist_pct: dist,
  };
}

function normalizeGateClient(pack, metrics, packErr, metricsErr, nowSec, cfg) {
  const meta = cfg.sources.gate;
  const thr = cfg.thresholds;
  const base = {
    id: "gate",
    name: meta.name,
    dashboard_url: meta.dashboard_url,
    status: "OFFLINE",
    secondary_statuses: [],
    status_reasons: [],
    built_ts: null,
    built_utc: null,
    built_sgt: null,
    age_h: null,
    max_age_h: thr.gate_max_age_h,
    complete: null,
    gaps: [],
    live_price: null,
    verdict: null,
    reason: null,
    report_number: null,
    layer_g: null,
    layer_a: null,
    layer_t: null,
    layer_e: null,
    anchors: { resistance: null, support: null, invalidation: null },
  };
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) {
    base.status_reasons = [packErr || "Upstream pack.json unavailable"];
    return base;
  }
  const hasMetrics = metrics && typeof metrics === "object" && !Array.isArray(metrics);
  const packNoFromPack = isFiniteNum(pack.report_number) ? Math.trunc(pack.report_number) : null;
  const metricsPackNo = hasMetrics && isFiniteNum(metrics.pack_no) ? Math.trunc(metrics.pack_no) : null;
  const packEval = strOrNull(pack.evaluated_utc);
  const metricsEval = hasMetrics ? strOrNull(metrics.evaluated_utc) : null;

  const torn = [];
  if (hasMetrics) {
    if (packNoFromPack !== null && metricsPackNo !== null && packNoFromPack !== metricsPackNo) {
      torn.push(`Torn read: pack report_number (${packNoFromPack}) != metrics pack_no (${metricsPackNo})`);
    }
    if (packEval && metricsEval && packEval !== metricsEval) {
      torn.push(`Torn read: pack evaluated_utc (${packEval}) != metrics evaluated_utc (${metricsEval})`);
    }
  }
  if (torn.length) {
    base.status_reasons = torn;
    return base;
  }

  const builtTs = (hasMetrics ? num(metrics.built_ts) : null) ?? parseIsoUtcTs(packEval);
  const fresh = evaluateClientFreshness(builtTs, nowSec, thr.gate_max_age_h, thr.future_skew_s);
  const livePrice = num(pack.live_price) ?? (hasMetrics && metrics.market ? num(metrics.market.live_price) : null);
  const lg = pack.layer_g && typeof pack.layer_g === "object" ? pack.layer_g : {};
  const la = pack.layer_a && typeof pack.layer_a === "object" ? pack.layer_a : {};
  const lt = pack.layer_t && typeof pack.layer_t === "object" ? pack.layer_t : {};
  const le = pack.layer_e && typeof pack.layer_e === "object" ? pack.layer_e : {};
  const anc = pack.anchors && typeof pack.anchors === "object" ? pack.anchors : {};
  const complete = hasMetrics && typeof metrics.complete === "boolean" ? metrics.complete : null;
  const mergedGaps = [...new Set([...(hasMetrics ? strList(metrics.gaps) : []), ...strList(le.data_gaps)])];
  const verdict = strOrNull(pack.verdict) ? strOrNull(pack.verdict).toUpperCase() : null;

  const partialReasons = [];
  if (!hasMetrics) partialReasons.push(`metrics.json unavailable (${metricsErr || "missing"})`);
  if (complete === false) partialReasons.push("GATE reports complete: false");
  if (mergedGaps.length) partialReasons.push(`Declared gaps: ${mergedGaps.join(", ")}`);
  if (!verdict) partialReasons.push("Missing GATE verdict");
  if (livePrice === null) partialReasons.push("Missing GATE live_price");

  const secondary = [];
  let status = "OK";
  if (fresh.stale) {
    status = "STALE";
    if (partialReasons.length) secondary.push("PARTIAL");
  } else if (partialReasons.length) {
    status = "PARTIAL";
  }

  return {
    ...base,
    status,
    secondary_statuses: secondary,
    status_reasons: [...fresh.reasons, ...partialReasons],
    built_ts: builtTs,
    built_utc: fmtUtc(builtTs),
    built_sgt: fmtSgt(builtTs),
    age_h: fresh.ageH,
    complete,
    gaps: mergedGaps,
    live_price: livePrice,
    source_exchange: strOrNull(pack.source),
    last_closed_1d_date: pack.last_closed_1d ? strOrNull(pack.last_closed_1d.date) : null,
    atr14: num(pack.atr14),
    verdict,
    reason: strOrNull(pack.reason),
    report_number: packNoFromPack,
    layer_g: {
      status: (strOrNull(lg.status) || "UNKNOWN").toUpperCase(),
      tier: strOrNull(lg.tier) || "UNKNOWN",
      reason: strOrNull(lg.reason),
      active_events: Array.isArray(lg.active_events) ? lg.active_events : [],
      size_multiplier: num(lg.size_multiplier),
    },
    layer_a: {
      band_status: (strOrNull(la.band_status) || "UNKNOWN").toUpperCase(),
      protective_trim_triggered: typeof la.protective_trim_triggered === "boolean" ? la.protective_trim_triggered : null,
    },
    layer_t: {
      state: (strOrNull(lt.state) || "UNKNOWN").toUpperCase(),
      note: strOrNull(lt.note),
      ema21: num(lt.ema21),
      sma200: num(lt.sma200),
      pct_vs_ema21: num(lt.pct_vs_ema21),
      pct_vs_sma200: num(lt.pct_vs_sma200),
    },
    layer_e: {
      state: (strOrNull(le.state) || "UNKNOWN").toUpperCase(),
      data_gaps: strList(le.data_gaps),
      dxy_value: le.dxy ? num(le.dxy.value) : null,
      dxy_dir: le.dxy ? strOrNull(le.dxy.direction) : null,
      dfii10_value: le.dfii10 ? num(le.dfii10.value) : null,
      dfii10_dir: le.dfii10 ? strOrNull(le.dfii10.direction) : null,
      etf_20d_usd_m: le.etf_flows ? num(le.etf_flows.netflow_20d_usd_m) : null,
      etf_dir: le.etf_flows ? strOrNull(le.etf_flows.direction) : null,
    },
    anchors: {
      resistance: normalizeAnchorClient(anc.resistance, livePrice),
      support: normalizeAnchorClient(anc.support, livePrice),
      invalidation: normalizeAnchorClient(anc.invalidation, livePrice),
    },
  };
}

function normalizeCoinglassClient(payload, err, nowSec, nav, cfg) {
  const meta = (cfg.sources && cfg.sources.coinglass) || DEFAULT_CONFIG.sources.coinglass;
  const thr = cfg.thresholds || DEFAULT_CONFIG.thresholds;
  const maxAgeH = thr.coinglass_max_age_h || 8.0;
  const base = {
    id: "coinglass",
    name: meta.name,
    dashboard_url: meta.dashboard_url,
    status: "OFFLINE",
    secondary_statuses: [],
    status_reasons: [],
    built_ts: null,
    built_utc: null,
    built_sgt: null,
    age_h: null,
    max_age_h: maxAgeH,
    batch: null,
    metrics_ok: null,
    metrics_total: null,
    metrics_failed: [],
    max_onchain_lag_days: null,
    regime: null,
    unique_highlights: [],
    high_pctl_slugs: [],
    crosscheck_vs_nav: null,
  };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    base.status_reasons = [err || "Upstream btc-coinglass-snapshot latest.json unavailable"];
    return base;
  }
  const snap = payload.snapshot && typeof payload.snapshot === "object" ? payload.snapshot : {};
  const builtTs = parseIsoUtcTs(payload.generated) ?? parseIsoUtcTs(snap.run_ts);
  const fresh = evaluateClientFreshness(builtTs, nowSec, maxAgeH, thr.future_skew_s);
  const health = payload.health && typeof payload.health === "object" ? payload.health : {};
  const mOk = isFiniteNum(health.metrics_ok) ? Math.trunc(health.metrics_ok) : null;
  const mTot = isFiniteNum(health.metrics_total) ? Math.trunc(health.metrics_total) : null;
  const mFailed = strList(health.metrics_failed);
  const featured = new Set([
    "bitcoin-miner-netflow",
    "bitcoin-total-miner-exchange-inflows",
    "bitcoin-whale-exchange-deposit-volume",
    "bitcoin-long-term-holder-loss-exchange-inflows",
    "bitcoin-share-of-onchain-volume-in-profit",
  ]);
  const highlights = [];
  const highPctl = [];
  let maxLag = null;
  for (const m of Array.isArray(payload.metrics) ? payload.metrics : []) {
    if (!m || typeof m !== "object") continue;
    const slug = strOrNull(m.slug);
    if (!slug) continue;
    const rawTs = num(m.data_ts);
    const tsS = rawTs && rawTs > 1e11 ? rawTs / 1000 : rawTs;
    let lagD = null;
    let dataDate = null;
    if (tsS && tsS > 0) {
      lagD = Math.max(0, Math.floor((nowSec - tsS) / 86400));
      dataDate = new Date(tsS * 1000).toISOString().slice(0, 10);
      if (maxLag === null || lagD > maxLag) maxLag = lagD;
    }
    const pct = num(m.pct_recent);
    if (pct !== null && pct >= 90) highPctl.push(`${slug} (${pct.toFixed(0)}%)`);
    if (featured.has(slug) || (pct !== null && pct >= 90)) {
      highlights.push({
        slug,
        name: strOrNull(m.name) || slug,
        group: strOrNull(m.group) || "other",
        value: num(m.value),
        unit: strOrNull(m.unit),
        pct_1y: pct !== null ? Math.round(pct * 10) / 10 : null,
        data_date: dataDate,
        data_age_days: lagD,
      });
    }
  }
  let xc = null;
  const cgRef = nav && nav.cg_global_ref ? nav.cg_global_ref : null;
  const cgSrcRaw = num(snap.src_ts);
  const cgSrcS = cgSrcRaw && cgSrcRaw > 1e11 ? cgSrcRaw / 1000 : (cgSrcRaw ?? builtTs);
  if (cgRef && cgSrcS !== null && isFiniteNum(cgRef.ts)) {
    const gapH = Math.abs(cgRef.ts - cgSrcS) / 3600;
    if (gapH <= (thr.cg_crosscheck_max_gap_h || 6.0)) {
      const oiDrift = isFiniteNum(cgRef.global_oi_usd) && cgRef.global_oi_usd > 0 && isFiniteNum(snap.oi)
        ? Math.round((((snap.oi - cgRef.global_oi_usd) / cgRef.global_oi_usd) * 100) * 100) / 100 : null;
      const frDiff = isFiniteNum(cgRef.btc_funding_8h_pct) && isFiniteNum(snap.funding_rate)
        ? Math.round(((snap.funding_rate - cgRef.btc_funding_8h_pct) * 100) * 1000) / 1000 : null;
      const liqDrift = isFiniteNum(cgRef.btc_liq_total_24h_usd) && cgRef.btc_liq_total_24h_usd > 0 && isFiniteNum(snap.liq_total_24h)
        ? Math.round((((snap.liq_total_24h - cgRef.btc_liq_total_24h_usd) / cgRef.btc_liq_total_24h_usd) * 100) * 100) / 100 : null;
      const driftFlag = (oiDrift !== null && Math.abs(oiDrift) >= (thr.cg_oi_drift_warn_pct || 3.0))
        || (frDiff !== null && Math.abs(frDiff) >= (thr.cg_funding_diff_warn_bps || 0.5));
      xc = { ts_gap_h: Math.round(gapH * 100) / 100, oi_usd_drift_pct: oiDrift, funding_8h_diff_bps: frDiff, liq_24h_drift_pct: liqDrift, drift_flag: driftFlag };
    }
  }
  const partialReasons = [];
  if (health.overview_ok === false) partialReasons.push("CoinGlass overview_ok is false");
  if (mFailed.length) partialReasons.push(`Failed metrics: ${mFailed.join(", ")}`);
  else if (mOk !== null && mTot !== null && mOk < mTot) partialReasons.push(`Only ${mOk}/${mTot} on-chain metrics OK`);
  const secondary = [];
  let status = "OK";
  if (fresh.stale) {
    status = "STALE";
    if (partialReasons.length) secondary.push("PARTIAL");
  } else if (partialReasons.length) {
    status = "PARTIAL";
  }
  return {
    ...base,
    status,
    secondary_statuses: secondary,
    status_reasons: [...fresh.reasons, ...partialReasons],
    built_ts: builtTs,
    built_utc: fmtUtc(builtTs),
    built_sgt: fmtSgt(builtTs),
    age_h: fresh.ageH,
    batch: isFiniteNum(payload.batch) ? Math.trunc(payload.batch) : null,
    metrics_ok: mOk,
    metrics_total: mTot,
    metrics_failed: mFailed,
    max_onchain_lag_days: maxLag,
    regime: strOrNull(snap.regime),
    unique_highlights: highlights.slice(0, 8),
    high_pctl_slugs: highPctl,
    crosscheck_vs_nav: xc,
  };
}

function buildConflictsAndBottomLineClient(nav, gate, cortex, thr, coinglass = null) {
  const conflicts = [];
  const add = (severity, source, detail) => conflicts.push({ severity, source, detail });

  for (const [label, layer] of [["NAV", nav], ["GATE", gate]]) {
    if (layer.status === "OFFLINE") add("veto", label, `${label} is OFFLINE: ${(layer.status_reasons || []).join("; ") || "unavailable"}`);
    else if (layer.status === "STALE") add("warn", label, `${label} is STALE: ${(layer.status_reasons || []).join("; ")}`);
    else if (layer.status === "PARTIAL") add("warn", label, `${label} is PARTIAL: ${(layer.status_reasons || []).join("; ")}`);
  }
  if ((nav.gaps || []).length) add("warn", "NAV", `Declared data gaps (not zero): ${nav.gaps.join(", ")}`);
  if ((gate.gaps || []).length) add("warn", "GATE", `Declared data gaps (not zero): ${gate.gaps.join(", ")}`);

  const lg = gate.layer_g || {};
  const gStatus = (lg.status || "").toUpperCase();
  const gEvents = lg.active_events || [];
  if (gate.status !== "OFFLINE") {
    if (gStatus && gStatus !== "CLEAR" && gStatus !== "UNKNOWN") {
      add("veto", "GATE · G", `Event gate ${gStatus} (tier ${lg.tier}): ${lg.reason || "active window"}`);
    } else if (gEvents.length) {
      add("veto", "GATE · G", `${gEvents.length} active calendar event(s) in gate window`);
    } else if (isFiniteNum(lg.size_multiplier) && lg.size_multiplier < 1) {
      add("warn", "GATE · G", `Size multiplier reduced to ${lg.size_multiplier.toFixed(2)}x`);
    }
  }
  const la = gate.layer_a || {};
  if (la.protective_trim_triggered === true) add("veto", "GATE · A", "Protective trim rule triggered at anchor band");
  if (gate.verdict === "PROTECTIVE_TRIM") add("veto", "GATE", `Verdict is PROTECTIVE_TRIM: ${gate.reason || "defensive trim active"}`);
  else if (gate.verdict === "WATCH") add("warn", "GATE", `Verdict is WATCH: ${gate.reason || "approaching OBSERVED anchor"}`);

  const lt = gate.layer_t || {};
  const le = gate.layer_e || {};
  const tState = (lt.state || "").toUpperCase();
  const eState = (le.state || "").toUpperCase();
  if (tState === "BEAR") add("info", "GATE · T", `1D trend is BEAR (${lt.note || "below key moving averages"})`);
  if (eState === "ALL_HOSTILE" || eState === "HOSTILE") add("warn", "GATE · E", `Macro/ETF environment is ${eState}`);
  if (tState === "BEAR" && isFiniteNum(nav.cvd_24h) && nav.cvd_24h > 0) {
    add("info", "NAV ↔ GATE", `Short-term spot CVD 24h is positive (${fmtSignedNum(nav.cvd_24h, 0, " BTC")}) while GATE 1D trend is BEAR`);
  }
  if (nav.venues_agree === false) {
    add("warn", "NAV", `Spot venues disagree${isFiniteNum(nav.venue_spread_pct) ? ` (${nav.venue_spread_pct.toFixed(3)}% spread)` : ""}`);
  }
  let spotDriftPct = null;
  if (isFiniteNum(nav.spot) && isFiniteNum(gate.live_price) && gate.live_price > 0) {
    spotDriftPct = Math.round((((nav.spot - gate.live_price) / gate.live_price) * 100) * 100) / 100;
    if (Math.abs(spotDriftPct) >= thr.spot_drift_warn_pct) {
      add("warn", "NAV ↔ GATE", `Spot snapshot drift ${fmtSignedNum(spotDriftPct, 2, "%")} (NAV ${fmtUsd(nav.spot, 2)} vs GATE ${fmtUsd(gate.live_price, 2)} — different build times)`);
    }
  }
  if (nav.catalyst_shock && nav.catalyst_shock.active === true) {
    add("veto", "NAV · SHOCK", `Shock flag active: ${nav.catalyst_shock.headline || "unspecified catalyst"}`);
  }
  const calStatus = nav.usd_calendar && nav.usd_calendar.status ? nav.usd_calendar.status.toUpperCase() : "";
  if (calStatus && calStatus !== "OK" && calStatus !== "UNKNOWN") {
    add("info", "NAV · CAL", `USD macro calendar ${calStatus}: ${nav.usd_calendar.reason || "feed unavailable"}`);
  }
  let urgentTier1 = false;
  for (const ev of nav.catalysts_upcoming || []) {
    if (!isFiniteNum(ev.hours_from_now) || ev.hours_from_now > thr.catalyst_warn_h) continue;
    if (ev.tier === 1 && ev.hours_from_now <= thr.catalyst_urgent_h) urgentTier1 = true;
    const sev = ev.tier === 1 ? "warn" : "info";
    const when = ev.utc && ev.sgt ? `${ev.utc} / ${ev.sgt}` : "TBD";
    const label = ev.hours_from_now < 0 ? "in progress" : `in ${ev.hours_from_now.toFixed(1)}h`;
    add(sev, `NAV · T${ev.tier ?? "?"}`, `${ev.name} (${label} · ${when})`);
  }
  const tipCanary = nav.network && nav.network.tip_canary ? nav.network.tip_canary : {};
  const tipSplit = tipCanary.split_alert === true;
  if (tipSplit) {
    add("veto", "NAV · L13", `Chain-split canary triggered: mempool.space=${tipCanary.mempool_height} vs blockstream.info=${tipCanary.blockstream_height} (diff=${tipCanary.height_diff}, hashes_match=${tipCanary.hashes_match})`);
  }
  if (coinglass && coinglass.status !== "OFFLINE") {
    if (coinglass.status === "STALE" || coinglass.status === "PARTIAL") {
      add("warn", "COINGLASS", `Internals lane is ${coinglass.status}: ${(coinglass.status_reasons || []).join("; ")}`);
    }
    if (coinglass.crosscheck_vs_nav && coinglass.crosscheck_vs_nav.drift_flag === true) {
      const xc = coinglass.crosscheck_vs_nav;
      add("warn", "CG ↔ NAV", `Cross-check drift: OI ${xc.oi_usd_drift_pct}% · Funding ${xc.funding_8h_diff_bps} bps (gap ${xc.ts_gap_h}h)`);
    }
    if ((coinglass.high_pctl_slugs || []).length) {
      add("info", "COINGLASS", `1Y >=90th pct on-chain: ${coinglass.high_pctl_slugs.slice(0, 4).join(", ")}`);
    }
  } else if (coinglass && coinglass.status === "OFFLINE" && (coinglass.status_reasons || []).length) {
    add("info", "COINGLASS", `Internals lane OFFLINE (optional cross-check): ${coinglass.status_reasons.join("; ")}`);
  }

  if (cortex.status === "LOCAL-ONLY") add("info", "CORTEX", "Local-only smoke alarm (127.0.0.1:8787); Telegram carries remote alerts.");
  else if (["OFFLINE", "STALE", "PARTIAL"].includes(cortex.status)) add("warn", "CORTEX", `Remote smoke-alarm feed is ${cortex.status}; check Telegram.`);

  const navDeg = ["OFFLINE", "STALE", "PARTIAL"].includes(nav.status);
  const gateDeg = ["OFFLINE", "STALE", "PARTIAL"].includes(gate.status);
  const gateVeto = gate.status === "OFFLINE" || gate.verdict === "PROTECTIVE_TRIM" || la.protective_trim_triggered === true
    || (gStatus && gStatus !== "CLEAR" && gStatus !== "UNKNOWN") || gEvents.length > 0 || (nav.catalyst_shock && nav.catalyst_shock.active === true) || tipSplit;
  const amber = navDeg || gateDeg || ["OFFLINE", "STALE", "PARTIAL"].includes(cortex.status)
    || gate.verdict === "WATCH" || urgentTier1 || nav.venues_agree === false
    || (spotDriftPct !== null && Math.abs(spotDriftPct) >= thr.spot_drift_amber_pct);

  let light = "NEUTRAL";
  let headline = `${gate.verdict || "WAIT"} — NAV+GATE fresh · CORTEX on Telegram`;
  if (gateVeto) {
    light = "RED";
    headline = gate.status === "OFFLINE"
      ? "DATA OFFLINE — DO NOT ACT"
      : (tipSplit ? "CHAIN SPLIT / TIP DIVERGENCE — FREEZE ACTIONS" : "VETO / PROTECTIVE ACTION ACTIVE");
  } else if (amber) {
    light = "AMBER";
    headline = navDeg || gateDeg
      ? `CAUTION — STALE/PARTIAL DATA (GATE: ${gate.verdict || "UNKNOWN"})`
      : `CAUTION — CHECK FLAGS (GATE: ${gate.verdict || "UNKNOWN"})`;
  }

  return {
    conflicts,
    bottom_line: {
      light,
      headline,
      nav_informs: nav.status === "OFFLINE"
        ? `OFFLINE (${(nav.status_reasons || []).join("; ")})`
        : `${isFiniteNum(nav.spot) ? "Spot " + fmtUsd(nav.spot, 2) : "Spot N/A"} · ${nav.status}${isFiniteNum(nav.age_h) ? ` (${nav.age_h.toFixed(1)}h old)` : ""}${(nav.gaps || []).length ? ` · gaps: ${nav.gaps.join(", ")}` : ""}`,
      gate_decides: gate.status === "OFFLINE"
        ? `OFFLINE (${(gate.status_reasons || []).join("; ")})`
        : `Verdict ${gate.verdict || "UNKNOWN"} · G:${gStatus || "?"} / A:${la.band_status || "?"} / T:${tState || "?"} / E:${eState || "?"}${isFiniteNum(gate.age_h) ? ` · ${gate.age_h.toFixed(1)}h old` : ""}`,
      cortex_warns: cortex.status === "LOCAL-ONLY"
        ? "LOCAL-ONLY — check Telegram for smoke-alarm alerts."
        : `${cortex.status} — ${cortex.badge || "check Telegram"}`,
    },
  };
}

function renderNav(nav) {
  const badges = document.querySelector("#card-nav .card-badges");
  renderCardBadges("nav-status-pill", "nav-status-text", badges, nav);
  document.getElementById("nav-age").textContent = fmtAge(nav.age_h);
  document.getElementById("nav-link").href = safeHref(nav.dashboard_url, DEFAULT_CONFIG.sources.nav.dashboard_url);
  document.getElementById("nav-desk-link").href = safeHref(nav.desk_url, DEFAULT_CONFIG.sources.nav.desk_url);

  const body = document.getElementById("nav-body");
  if (nav.status === "OFFLINE") {
    clearAndAppend(
      body,
      el("p", { className: "callout callout-bad" }, `NAV feed OFFLINE: ${(nav.status_reasons || []).join("; ") || "unavailable"}`)
    );
    return;
  }

  const vp = nav.vp_30d || {};
  const d1 = nav.d1 || {};
  const etf = nav.etf_flows || {};
  const fg = nav.fear_greed || {};
  const nodes = [];

  if ((nav.status_reasons || []).length) {
    nodes.push(el("p", { className: "callout callout-warn" }, nav.status_reasons.join(" · ")));
  }

  const grid = el(
    "dl",
    { className: "metrics-grid" },
    buildMetricTile(
      "Spot Ref",
      fmtUsd(nav.spot, 2),
      nav.venues_agree === false ? "Venues disagree" : isFiniteNum(nav.cb_premium_bps) ? `CB ${fmtSignedNum(nav.cb_premium_bps, 1, " bps")}` : null
    ),
    buildMetricTile(
      "30D VP (POC)",
      fmtUsd(vp.poc, 0),
      `VAH ${fmtUsd(vp.vah, 0)} · VAL ${fmtUsd(vp.val, 0)}`
    ),
    buildMetricTile(
      "Spot CVD 24h",
      fmtSignedNum(nav.cvd_24h, 0, " BTC"),
      `7d ${fmtSignedNum(nav.cvd_7d, 0)} · 30d ${fmtSignedNum(nav.cvd_30d, 0)}`
    ),
    buildMetricTile(
      "DVOL",
      isFiniteNum(nav.dvol) ? nav.dvol.toFixed(2) : "N/A",
      isFiniteNum(nav.dvol_percentile) ? `${nav.dvol_percentile.toFixed(1)}th pct` : null
    ),
    buildMetricTile(
      "US ETF Flow",
      fmtSignedUsdM(etf.d1_usd),
      `5d ${fmtSignedUsdM(etf.d5_usd)} · 20d ${fmtSignedUsdM(etf.d20_usd)}`
    ),
    buildMetricTile(
      "1D Structure",
      isFiniteNum(d1.rsi14) ? `RSI ${d1.rsi14.toFixed(1)}` : "RSI N/A",
      `vs EMA21 ${fmtSignedNum(d1.live_dist_ema21_pct, 1, "%")} · RV30 ${isFiniteNum(d1.rv30_pct) ? d1.rv30_pct.toFixed(1) + "%" : "N/A"}`
    )
  );
  nodes.push(grid);

  const metaBits = [];
  if (isFiniteNum(nav.okx_funding_8h_pct)) metaBits.push(`OKX funding 8h: ${fmtSignedNum(nav.okx_funding_8h_pct, 4, "%")}`);
  if (isFiniteNum(fg.value)) metaBits.push(`Fear & Greed: ${fg.value}${fg.classification ? " (" + fg.classification + ")" : ""}`);
  if (isFiniteNum(nav.median_gap_h)) metaBits.push(`7d median build gap: ${nav.median_gap_h.toFixed(1)}h (limit ${nav.max_age_h.toFixed(1)}h)`);
  if (metaBits.length) nodes.push(el("p", { className: "muted small" }, metaBits.join(" · ")));

  const gapText = (nav.gaps || []).length ? nav.gaps.join(", ") : "None declared";
  const completeText = nav.complete === false ? "complete: false" : nav.complete === true ? "complete: true" : "complete: missing";
  nodes.push(el("p", { className: (nav.gaps || []).length || nav.complete === false ? "callout callout-warn" : "callout" }, `Integrity: ${completeText} · Gaps: ${gapText}`));
  nodes.push(el("p", { className: "source-stamp" }, `NAV built: ${nav.built_utc || "N/A"} / ${nav.built_sgt || "N/A"}`));

  clearAndAppend(body, ...nodes);
}

function renderGate(gate) {
  const badges = document.querySelector("#card-gate .card-badges");
  renderCardBadges("gate-status-pill", "gate-status-text", badges, gate);
  document.getElementById("gate-age").textContent = fmtAge(gate.age_h);
  document.getElementById("gate-link").href = safeHref(gate.dashboard_url, DEFAULT_CONFIG.sources.gate.dashboard_url);

  const body = document.getElementById("gate-body");
  if (gate.status === "OFFLINE") {
    clearAndAppend(
      body,
      el("p", { className: "callout callout-bad" }, `GATE feed OFFLINE: ${(gate.status_reasons || []).join("; ") || "unavailable"}`)
    );
    return;
  }

  const lg = gate.layer_g || {};
  const la = gate.layer_a || {};
  const lt = gate.layer_t || {};
  const le = gate.layer_e || {};
  const anc = gate.anchors || {};
  const nodes = [];

  if ((gate.status_reasons || []).length) {
    nodes.push(el("p", { className: "callout callout-warn" }, gate.status_reasons.join(" · ")));
  }

  nodes.push(
    el(
      "div",
      { className: "verdict-box" },
      el("div", {}, el("span", { className: "card-kicker" }, "GATE Verdict"), el("p", { className: "verdict-value" }, gate.verdict || "UNKNOWN")),
      el("p", { className: "muted small" }, gate.reason || "No reason string provided")
    )
  );

  nodes.push(
    el(
      "div",
      { className: "gate-strip" },
      el("div", { className: "gate-cell" }, el("span", { className: "gate-cell-label" }, "G · Event"), el("span", { className: "gate-cell-state" }, lg.status || "?")),
      el("div", { className: "gate-cell" }, el("span", { className: "gate-cell-label" }, "A · Anchor"), el("span", { className: "gate-cell-state" }, la.band_status || "?")),
      el("div", { className: "gate-cell" }, el("span", { className: "gate-cell-label" }, "T · Trend"), el("span", { className: "gate-cell-state" }, lt.state || "?")),
      el("div", { className: "gate-cell" }, el("span", { className: "gate-cell-label" }, "E · Env"), el("span", { className: "gate-cell-state" }, le.state || "?"))
    )
  );

  const row = (label, a) => {
    if (!a) {
      return el("tr", {}, el("th", { scope: "row" }, label), el("td", { className: "num" }, "NONE"), el("td", { className: "num" }, "—"), el("td", {}, "—"));
    }
    return el(
      "tr",
      {},
      el("th", { scope: "row" }, label),
      el("td", { className: "num" }, fmtUsd(a.price, 1)),
      el("td", { className: "num" }, isFiniteNum(a.dist_pct) ? fmtSignedNum(a.dist_pct, 2, "%") : "N/A"),
      el("td", {}, el("span", { className: "src-tag" }, a.tag || "?"), a.date ? el("span", { className: "src-date" }, a.date) : null)
    );
  };

  nodes.push(
    el(
      "div",
      { className: "table-scroll", role: "region", "aria-label": "OBSERVED anchor levels", tabindex: "0" },
      el(
        "table",
        { className: "levels-table" },
        el("caption", {}, `3 OBSERVED levels vs live ${fmtUsd(gate.live_price, 1)} (${gate.source_exchange || "spot"})`),
        el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Level"), el("th", { scope: "col" }, "Price"), el("th", { scope: "col" }, "Dist"), el("th", { scope: "col" }, "Source"))),
        el("tbody", {}, row("Resistance", anc.resistance), row("Support", anc.support), row("Invalidation", anc.invalidation))
      )
    )
  );

  const envBits = [];
  if (isFiniteNum(le.dxy_value)) envBits.push(`DXY ${le.dxy_value.toFixed(2)} (${le.dxy_dir || "?"})`);
  if (isFiniteNum(le.dfii10_value)) envBits.push(`DFII10 ${le.dfii10_value.toFixed(2)}% (${le.dfii10_dir || "?"})`);
  if (isFiniteNum(le.etf_20d_usd_m)) envBits.push(`ETF 20d ${fmtSignedNum(le.etf_20d_usd_m, 1, "M")}`);
  if (envBits.length) nodes.push(el("p", { className: "muted small" }, envBits.join(" · ")));

  nodes.push(el("p", { className: "source-stamp" }, `GATE built: ${gate.built_utc || "N/A"} / ${gate.built_sgt || "N/A"}${gate.report_number ? " · Pack #" + gate.report_number : ""}`));
  clearAndAppend(body, ...nodes);
}

function renderCortex(cortex) {
  const pill = document.getElementById("cortex-status-pill");
  const text = document.getElementById("cortex-status-text");
  const st = GLYPHS[cortex.status] ? cortex.status : "LOCAL-ONLY";
  pill.setAttribute("data-status", st);
  const glyph = pill.querySelector(".pill-glyph");
  if (glyph) glyph.textContent = GLYPHS[st];
  text.textContent = st;

  const body = document.getElementById("cortex-body");
  const nodes = [
    el("p", { className: "alarm-callout" }, cortex.badge || "LOCAL-ONLY / CHECK TELEGRAM"),
  ];
  if (cortex.remote_feed_configured && cortex.remote_summary) {
    nodes.push(
      el(
        "p",
        {},
        `Remote sanitized sentinel: ${cortex.remote_summary.alarm_state || "UNKNOWN"}`,
        cortex.remote_summary.summary ? ` — ${cortex.remote_summary.summary}` : ""
      )
    );
    nodes.push(
      el(
        "p",
        { className: "source-stamp" },
        `Sentinel feed (non-price, separate from local 1s CORTEX daemon): ${cortex.built_utc || "N/A"} / ${cortex.built_sgt || "N/A"}`
      )
    );
  } else {
    nodes.push(
      el(
        "p",
        {},
        "Snapshot server stays bound to ",
        el("code", {}, "127.0.0.1:8787"),
        " with ",
        el("code", {}, "X-Token"),
        " auth on your laptop — never exposed publicly. Away from home, rely on Telegram alerts."
      )
    );
    if ((cortex.status_reasons || []).length > 2) {
      nodes.push(el("p", { className: "callout callout-warn" }, cortex.status_reasons[cortex.status_reasons.length - 1]));
    }
  }
  clearAndAppend(body, ...nodes);
}

function renderConflicts(conflicts) {
  const list = conflicts || [];
  document.getElementById("conflicts-count").textContent = `${list.length} flag${list.length === 1 ? "" : "s"}`;
  const body = document.getElementById("conflicts-body");
  if (!list.length) {
    clearAndAppend(body, el("p", { className: "callout" }, "No conflicts, vetoes, or declared gaps."));
    return;
  }
  const ul = el("ul", { className: "conflict-list" });
  for (const c of list) {
    const sev = ["veto", "warn", "info"].includes(c.severity) ? c.severity : "info";
    const prefix = sev === "veto" ? "■ VETO" : sev === "warn" ? "▲ WARN" : "ℹ NOTE";
    ul.appendChild(
      el(
        "li",
        { className: "conflict-item", "data-severity": sev },
        el("span", { className: "conflict-head" }, `${prefix} · ${c.source || "SYSTEM"}`),
        el("span", {}, c.detail || "")
      )
    );
  }
  clearAndAppend(body, ul);
}

function renderBottomLine(bottom) {
  const card = document.getElementById("card-bottom");
  const badge = document.getElementById("bottom-light");
  const light = LIGHT_META[bottom.light] ? bottom.light : "AMBER";
  card.setAttribute("data-light", light);
  badge.setAttribute("data-light", light);
  const meta = LIGHT_META[light];
  badge.replaceChildren(
    el("span", { "aria-hidden": "true" }, meta.glyph),
    document.createTextNode(` ${meta.label}`)
  );

  const body = document.getElementById("bottom-body");
  clearAndAppend(
    body,
    el("p", { className: "bottom-headline" }, bottom.headline || "Status unavailable"),
    el(
      "ul",
      { className: "bottom-list" },
      el("li", {}, el("strong", {}, "NAV informs: "), bottom.nav_informs || "N/A"),
      el("li", {}, el("strong", {}, "GATE decides: "), bottom.gate_decides || "N/A"),
      el("li", {}, el("strong", {}, "CORTEX warns: "), bottom.cortex_warns || "LOCAL-ONLY / CHECK TELEGRAM")
    )
  );
}

function renderInternals(nav, cg) {
  const cgObj = cg || { status: "OFFLINE", status_reasons: ["Not configured"], age_h: null };
  const badges = document.querySelector("#card-internals .card-badges");
  renderCardBadges("cg-status-pill", "cg-status-text", badges, cgObj);
  document.getElementById("cg-age").textContent = fmtAge(cgObj.age_h);
  document.getElementById("cg-link").href = safeHref(cgObj.dashboard_url, DEFAULT_CONFIG.sources.coinglass.dashboard_url);

  const body = document.getElementById("internals-body");
  const nodes = [];
  const net = nav && nav.network ? nav.network : null;
  if (net && (net.status === "OK" || net.status === "PARTIAL")) {
    const fees = net.fees_sat_vb || {};
    const mp = net.mempool || {};
    const mn = net.mining || {};
    const tc = net.tip_canary || {};
    const tipText = tc.split_alert === true
      ? `SPLIT ALERT (${tc.mempool_height} vs ${tc.blockstream_height})`
      : tc.split_alert === false
        ? (tc.hashes_match ? `MATCH #${tc.mempool_height}` : `DIFF ${tc.height_diff} (#${tc.mempool_height})`)
        : "PARTIAL";
    nodes.push(
      el(
        "dl",
        { className: "metrics-grid" },
        buildMetricTile("Mempool Fees", isFiniteNum(fees.fastest) ? `${fees.fastest} / ${fees.hour} sat/vB` : "N/A", isFiniteNum(mp.tx_count) ? `${mp.tx_count.toLocaleString("en-US")} txs · ${fmtPlainNum(mp.vsize_mb, 1, " vMB")}` : null),
        buildMetricTile("Hashrate", isFiniteNum(mn.hashrate_eh_s_latest) ? `${mn.hashrate_eh_s_latest.toFixed(1)} EH/s` : "N/A", isFiniteNum(mn.hashrate_eh_s_30d_change_pct) ? `30d ${fmtSignedNum(mn.hashrate_eh_s_30d_change_pct, 1, "%")} · retarget ${fmtSignedNum(mn.difficulty_est_change_pct, 1, "%")}` : null),
        buildMetricTile("L13 Tip Canary", tipText, isFiniteNum(mn.difficulty_progress_pct) ? `epoch ${mn.difficulty_progress_pct.toFixed(1)}% · ${mn.difficulty_remaining_blocks ?? "?"} blk left` : "mempool vs blockstream")
      )
    );
    if (tc.split_alert === true) {
      nodes.push(el("p", { className: "callout callout-bad" }, "L13 Tip Canary divergence detected — verify chain status before acting."));
    }
  } else {
    nodes.push(el("p", { className: "muted small" }, "Bitcoin network telemetry (mempool.space + L13 tip canary) not yet present in current NAV pack."));
  }

  if (cgObj.status === "OFFLINE") {
    nodes.push(el("p", { className: "callout" }, `CoinGlass lane OFFLINE: ${(cgObj.status_reasons || []).join("; ") || "unavailable"}`));
  } else {
    const xc = cgObj.crosscheck_vs_nav;
    const xcTxt = xc
      ? `OI ${fmtSignedNum(xc.oi_usd_drift_pct, 2, "%")} · Fund ${fmtSignedNum(xc.funding_8h_diff_bps, 2, " bps")} (gap ${xc.ts_gap_h}h)${xc.drift_flag ? " · DRIFT FLAG" : ""}`
      : "No timing-matched NAV overlap (<=6h)";
    nodes.push(
      el("p", { className: xc && xc.drift_flag ? "callout callout-warn" : "callout" },
        `CoinGlass Batch #${cgObj.batch ?? "?"} · ${cgObj.metrics_ok ?? "?"}/${cgObj.metrics_total ?? "?"} slugs · max lag ${cgObj.max_onchain_lag_days ?? "?"}d · Cross-check: ${xcTxt}`
      )
    );
    const hl = cgObj.unique_highlights || [];
    if (hl.length) {
      const tbody = el("tbody");
      for (const h of hl) {
        const valTxt = isFiniteNum(h.value) ? h.value.toLocaleString("en-US", { maximumFractionDigits: 3 }) : "N/A";
        tbody.appendChild(
          el("tr", {},
            el("th", { scope: "row" }, h.name),
            el("td", { className: "num" }, h.unit ? `${valTxt} ${h.unit}` : valTxt),
            el("td", { className: "num" }, isFiniteNum(h.pct_1y) ? `${h.pct_1y.toFixed(1)}%` : "—"),
            el("td", {}, el("span", { className: "src-date" }, `${h.data_date || "?"}${isFiniteNum(h.data_age_days) ? " (" + h.data_age_days + "d lag)" : ""}`))
          )
        );
      }
      nodes.push(
        el("div", { className: "table-scroll", role: "region", "aria-label": "CoinGlass unique on-chain metrics", tabindex: "0" },
          el("table", { className: "levels-table" },
            el("caption", {}, "Unique daily on-chain metrics (1Y percentile · per-row lag)"),
            el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Metric"), el("th", { scope: "col" }, "Value"), el("th", { scope: "col" }, "1Y Pctl"), el("th", { scope: "col" }, "Date"))),
            tbody
          )
        )
      );
    }
    nodes.push(el("p", { className: "source-stamp" }, `CoinGlass built: ${cgObj.built_utc || "N/A"} / ${cgObj.built_sgt || "N/A"}`));
  }
  clearAndAppend(body, ...nodes);
}

function renderSnapshot(snapshot, modeLabel) {
  lastSnapshot = snapshot;
  lastModeLabel = modeLabel;
  const builtTs = num(snapshot.built_ts);
  document.getElementById("ts-utc").textContent = fmtUtc(builtTs) || snapshot.built_utc || "Unavailable";
  document.getElementById("ts-sgt").textContent = fmtSgt(builtTs) || snapshot.built_sgt || "Unavailable";

  const cg = snapshot.coinglass_lane || { status: "OFFLINE", status_reasons: ["Not loaded"], age_h: null };
  setPill(document.getElementById("pill-nav"), "NAV", snapshot.nav.status);
  setPill(document.getElementById("pill-gate"), "GATE", snapshot.gate.status);
  setPill(document.getElementById("pill-cortex"), "CORTEX", snapshot.cortex.status);
  const pillCg = document.getElementById("pill-cg");
  if (pillCg) setPill(pillCg, "CG", cg.status);

  renderNav(snapshot.nav);
  renderGate(snapshot.gate);
  renderCortex(snapshot.cortex);
  renderInternals(snapshot.nav, cg);
  renderConflicts(snapshot.conflicts);
  renderBottomLine(snapshot.bottom_line);

  document.getElementById("footer-mode").textContent =
    `Source mode: ${modeLabel}. All timestamps pinned to UTC and SGT (UTC+8).`;
}

function applyLiveAgeCheck(snapshot) {
  const nowSec = Date.now() / 1000;
  const thr = activeConfig.thresholds;
  const nav = { ...snapshot.nav };
  const gate = { ...snapshot.gate };
  const cortex = { ...snapshot.cortex };

  if (nav.status !== "OFFLINE" && isFiniteNum(nav.built_ts)) {
    const f = evaluateClientFreshness(nav.built_ts, nowSec, nav.max_age_h || thr.nav_max_age_h, thr.future_skew_s);
    nav.age_h = f.ageH;
    if (f.stale && nav.status !== "STALE") {
      if (nav.status === "PARTIAL") nav.secondary_statuses = [...new Set([...(nav.secondary_statuses || []), "PARTIAL"])];
      nav.status = "STALE";
      nav.status_reasons = [...new Set([...(nav.status_reasons || []), ...f.reasons])];
    }
  }
  if (gate.status !== "OFFLINE" && isFiniteNum(gate.built_ts)) {
    const f = evaluateClientFreshness(gate.built_ts, nowSec, gate.max_age_h || thr.gate_max_age_h, thr.future_skew_s);
    gate.age_h = f.ageH;
    if (f.stale && gate.status !== "STALE") {
      if (gate.status === "PARTIAL") gate.secondary_statuses = [...new Set([...(gate.secondary_statuses || []), "PARTIAL"])];
      gate.status = "STALE";
      gate.status_reasons = [...new Set([...(gate.status_reasons || []), ...f.reasons])];
    }
  }
  if (cortex.remote_feed_configured && cortex.status !== "OFFLINE" && isFiniteNum(cortex.built_ts)) {
    cortex.age_h = recomputeAge(cortex, nowSec);
  }
  const cg = snapshot.coinglass_lane ? { ...snapshot.coinglass_lane } : null;
  if (cg && cg.status !== "OFFLINE" && isFiniteNum(cg.built_ts)) {
    const f = evaluateClientFreshness(cg.built_ts, nowSec, cg.max_age_h || thr.coinglass_max_age_h || 8.0, thr.future_skew_s);
    cg.age_h = f.ageH;
    if (f.stale && cg.status !== "STALE") {
      if (cg.status === "PARTIAL") cg.secondary_statuses = [...new Set([...(cg.secondary_statuses || []), "PARTIAL"])];
      cg.status = "STALE";
      cg.status_reasons = [...new Set([...(cg.status_reasons || []), ...f.reasons])];
    }
  }
  const { conflicts, bottom_line } = buildConflictsAndBottomLineClient(nav, gate, cortex, thr, cg);
  return { ...snapshot, nav, gate, cortex, coinglass_lane: cg, conflicts, bottom_line };
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const resp = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    if (!resp.ok) return { data: null, error: `HTTP ${resp.status}` };
    const data = await resp.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { data: null, error: "Expected JSON object" };
    }
    return { data, error: null };
  } catch (err) {
    return { data: null, error: err && err.name === "AbortError" ? "Timeout" : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function loadInitialSnapshot() {
  const res = await fetchJson("./data/cockpit.json");
  if (!res.data || !res.data.nav || !res.data.gate || !res.data.cortex) {
    const nowSec = Date.now() / 1000;
    const offlineNav = normalizeNavClient(null, res.error || "cockpit.json unavailable", nowSec, activeConfig);
    const offlineGate = normalizeGateClient(null, null, res.error || "cockpit.json unavailable", null, nowSec, activeConfig);
    const cortex = {
      id: "cortex",
      status: "LOCAL-ONLY",
      badge: "LOCAL-ONLY / CHECK TELEGRAM",
      remote_feed_configured: false,
      status_reasons: [],
    };
    const { conflicts, bottom_line } = buildConflictsAndBottomLineClient(offlineNav, offlineGate, cortex, activeConfig.thresholds);
    renderSnapshot({ built_ts: nowSec, nav: offlineNav, gate: offlineGate, cortex, conflicts, bottom_line }, "OFFLINE (snapshot missing)");
    announce("Cockpit snapshot failed to load.");
    return;
  }
  if (res.data.sources && res.data.thresholds) {
    activeConfig = { sources: res.data.sources, thresholds: res.data.thresholds };
  }
  const adjusted = applyLiveAgeCheck(res.data);
  renderSnapshot(adjusted, "GitHub Actions snapshot (./data/cockpit.json)");
}

async function refreshLive() {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  const src = activeConfig.sources;
  const nowSec = Date.now() / 1000;

  const cgUrl = (src.coinglass && src.coinglass.latest_url) || DEFAULT_CONFIG.sources.coinglass.latest_url;
  const [navRes, gatePackRes, gateMetricsRes, cgRes] = await Promise.all([
    fetchJson(src.nav.metrics_url),
    fetchJson(src.gate.pack_url),
    fetchJson(src.gate.metrics_url),
    fetchJson(cgUrl),
  ]);

  const nav = normalizeNavClient(navRes.data, navRes.error, nowSec, activeConfig);
  const gate = normalizeGateClient(gatePackRes.data, gateMetricsRes.data, gatePackRes.error, gateMetricsRes.error, nowSec, activeConfig);
  const coinglass = normalizeCoinglassClient(cgRes.data, cgRes.error, nowSec, nav, activeConfig);
  const cortex = (lastSnapshot && lastSnapshot.cortex) ? lastSnapshot.cortex : {
    id: "cortex",
    status: "LOCAL-ONLY",
    badge: "LOCAL-ONLY / CHECK TELEGRAM",
    remote_feed_configured: false,
    status_reasons: [],
  };
  const { conflicts, bottom_line } = buildConflictsAndBottomLineClient(nav, gate, cortex, activeConfig.thresholds, coinglass);
  renderSnapshot(
    { built_ts: nowSec, nav, gate, cortex, coinglass_lane: coinglass, conflicts, bottom_line },
    `Live CORS refresh (${fmtUtc(nowSec)} / ${fmtSgt(nowSec)})`
  );
  announce(`Live feeds refreshed. NAV ${nav.status}, GATE ${gate.status}, CORTEX ${cortex.status}, CG ${coinglass.status}.`);
  btn.disabled = false;
  btn.textContent = "Refresh live feeds";
}

function fmtPlainNum(v, decimals = 0, suffix = "") {
  if (!isFiniteNum(v)) return "N/A";
  return `${v.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}${suffix}`;
}

function fmtAnchorPacketLine(label, a) {
  if (!a) return `- ${label}: NONE`;
  const dist = isFiniteNum(a.dist_pct) ? fmtSignedNum(a.dist_pct, 2, "%") : "N/A";
  return `- ${label}: ${fmtUsd(a.price, 1)} (${dist} vs live) · ${a.tag || "UNSPECIFIED"}${a.date ? " · " + a.date : ""}`;
}

function formatAiDataPacket(snapshot) {
  const nowSec = Date.now() / 1000;
  const nav = snapshot.nav || {};
  const gate = snapshot.gate || {};
  const cortex = snapshot.cortex || {};
  const bottom = snapshot.bottom_line || {};
  const conflicts = snapshot.conflicts || [];
  const vp = nav.vp_30d || {};
  const d1 = nav.d1 || {};
  const etf = nav.etf_flows || {};
  const fg = nav.fear_greed || {};
  const lg = gate.layer_g || {};
  const la = gate.layer_a || {};
  const lt = gate.layer_t || {};
  const le = gate.layer_e || {};
  const anc = gate.anchors || {};

  const navSecStatus = (nav.secondary_statuses || []).length ? ` + ${nav.secondary_statuses.join(" + ")}` : "";
  const gateSecStatus = (gate.secondary_statuses || []).length ? ` + ${gate.secondary_statuses.join(" + ")}` : "";

  const lines = [
    "# BTC Trio Cockpit — AI Data Packet",
    `- Copied: ${fmtUtc(nowSec)} / ${fmtSgt(nowSec)}`,
    `- Snapshot Built: ${fmtUtc(num(snapshot.built_ts)) || snapshot.built_utc || "N/A"} / ${fmtSgt(num(snapshot.built_ts)) || snapshot.built_sgt || "N/A"}`,
    `- Source Mode: ${lastModeLabel}`,
    "- Rule: NAV informs -> GATE decides -> CORTEX warns (no blended score)",
    "",
    "## Health Summary",
    `- NAV (Eyes): ${nav.status || "OFFLINE"}${navSecStatus} · ${fmtAge(nav.age_h)} (limit ${fmtPlainNum(nav.max_age_h, 1, "h")})`,
    `- GATE (Brakes): ${gate.status || "OFFLINE"}${gateSecStatus} · ${fmtAge(gate.age_h)} (limit ${fmtPlainNum(gate.max_age_h, 1, "h")})`,
    `- CORTEX (Smoke Alarm): ${cortex.badge || cortex.status || "LOCAL-ONLY / CHECK TELEGRAM"}`,
    "",
    "## 1. Eyes — BTC-AI-Navigator",
  ];

  if (nav.status === "OFFLINE") {
    lines.push(`- OFFLINE: ${(nav.status_reasons || []).join("; ") || "unavailable"}`);
  } else {
    lines.push(
      `- Built: ${nav.built_utc || "N/A"} / ${nav.built_sgt || "N/A"}${nav.pack_no ? ` · Pack #${nav.pack_no}` : ""}`,
      `- Complete: ${nav.complete === false ? "false" : nav.complete === true ? "true" : "missing"} · Declared gaps: ${(nav.gaps || []).length ? nav.gaps.join(", ") : "none"}`,
      `- Spot Ref: ${fmtUsd(nav.spot, 2)} · CB Prem: ${fmtSignedNum(nav.cb_premium_bps, 2, " bps")} · Venues agree: ${nav.venues_agree === false ? "NO" : nav.venues_agree === true ? "YES" : "N/A"}${isFiniteNum(nav.venue_spread_pct) ? ` (spread ${nav.venue_spread_pct.toFixed(3)}%)` : ""}`,
      `- 30D VP: POC ${fmtUsd(vp.poc, 0)} · VAH ${fmtUsd(vp.vah, 0)} · VAL ${fmtUsd(vp.val, 0)}`,
      `- Spot CVD (BTC): 24h ${fmtSignedNum(nav.cvd_24h, 0)} · 7d ${fmtSignedNum(nav.cvd_7d, 0)} · 30d ${fmtSignedNum(nav.cvd_30d, 0)}`,
      `- 1D Structure: EMA21 ${fmtUsd(d1.ema21, 0)} (live ${fmtSignedNum(d1.live_dist_ema21_pct, 2, "%")}) · SMA200 ${fmtUsd(d1.sma200, 0)} (live ${fmtSignedNum(d1.live_dist_sma200_pct, 2, "%")}) · RSI14 ${fmtPlainNum(d1.rsi14, 1)} · ATR14 ${fmtUsd(d1.atr14, 0)} · RV30 ${fmtPlainNum(d1.rv30_pct, 1, "%")}`,
      `- Derivs: DVOL ${fmtPlainNum(nav.dvol, 2)} (${fmtPlainNum(nav.dvol_percentile, 1, "th pct")}) · OKX funding 8h ${fmtSignedNum(nav.okx_funding_8h_pct, 4, "%")}`,
      `- US Spot ETF Flows: 1d ${fmtSignedUsdM(etf.d1_usd)} · 5d ${fmtSignedUsdM(etf.d5_usd)} · 20d ${fmtSignedUsdM(etf.d20_usd)}${etf.window_end ? ` (to ${etf.window_end})` : ""}`,
      `- Fear & Greed: ${isFiniteNum(fg.value) ? `${fg.value}${fg.classification ? " (" + fg.classification + ")" : ""}` : "N/A"}`
    );
    if ((nav.status_reasons || []).length) {
      lines.push(`- Status notes: ${nav.status_reasons.join("; ")}`);
    }
  }

  lines.push("", "## 2. Brakes — BTC-GATE-Protocol v1.2");
  if (gate.status === "OFFLINE") {
    lines.push(`- OFFLINE: ${(gate.status_reasons || []).join("; ") || "unavailable"}`);
  } else {
    lines.push(
      `- Built: ${gate.built_utc || "N/A"} / ${gate.built_sgt || "N/A"}${gate.report_number ? ` · Pack #${gate.report_number}` : ""}`,
      `- Verdict: ${gate.verdict || "UNKNOWN"} — ${gate.reason || "no reason"}`,
      `- Layers: G=${lg.status || "?"} (tier ${lg.tier || "?"}) · A=${la.band_status || "?"} · T=${lt.state || "?"} · E=${le.state || "?"}`,
      `- Live Price: ${fmtUsd(gate.live_price, 1)} (${gate.source_exchange || "spot"}) · ATR14 ${fmtUsd(gate.atr14, 1)}${gate.last_closed_1d_date ? ` · Last closed 1D ${gate.last_closed_1d_date}` : ""}`,
      fmtAnchorPacketLine("Resistance", anc.resistance),
      fmtAnchorPacketLine("Support", anc.support),
      fmtAnchorPacketLine("Invalidation", anc.invalidation),
      `- Macro/Env: DXY ${fmtPlainNum(le.dxy_value, 2)} (${le.dxy_dir || "?"}) · DFII10 ${fmtPlainNum(le.dfii10_value, 2, "%")} (${le.dfii10_dir || "?"}) · ETF 20d ${isFiniteNum(le.etf_20d_usd_m) ? fmtSignedNum(le.etf_20d_usd_m, 2, "M") : "N/A"}`,
      `- Complete: ${gate.complete === false ? "false" : gate.complete === true ? "true" : "missing"} · Declared gaps: ${(gate.gaps || []).length ? gate.gaps.join(", ") : "none"}`
    );
  }

  lines.push("", "## 3. Smoke Alarm — CORTEX-BTC v2.7.1");
  if (cortex.remote_feed_configured && cortex.remote_summary) {
    lines.push(
      `- Status: ${cortex.status} · Alarm: ${cortex.remote_summary.alarm_state || "UNKNOWN"}${cortex.remote_summary.summary ? ` — ${cortex.remote_summary.summary}` : ""}`,
      `- Feed built: ${cortex.built_utc || "N/A"} / ${cortex.built_sgt || "N/A"}`
    );
  } else {
    lines.push("- LOCAL-ONLY / CHECK TELEGRAM (127.0.0.1:8787 laptop-only, token-gated — never exposed remotely; rely on Telegram alerts away from home)");
  }

  const cg = snapshot.coinglass_lane || null;
  if (nav.network || cg) {
    lines.push("", "## 3B. Network & Internals (mempool.space + CoinGlass Cross-Check)");
    if (nav.network && nav.network.status) {
      const f = nav.network.fees_sat_vb || {};
      const mn = nav.network.mining || {};
      const tc = nav.network.tip_canary || {};
      lines.push(`- Network: fees ${f.fastest ?? "?"}/${f.hour ?? "?"} sat/vB · hashrate ${fmtPlainNum(mn.hashrate_eh_s_latest, 1, " EH/s")} · L13 tip_canary split_alert=${tc.split_alert}`);
    }
    if (cg) {
      const xc = cg.crosscheck_vs_nav;
      lines.push(`- CoinGlass Lane: ${cg.status} (batch #${cg.batch ?? "?"}, max lag ${cg.max_onchain_lag_days ?? "?"}d) · cross-check: ${xc ? `OI ${fmtSignedNum(xc.oi_usd_drift_pct, 2, "%")}, funding ${fmtSignedNum(xc.funding_8h_diff_bps, 2, " bps")}, drift=${xc.drift_flag}` : "N/A"}`);
    }
  }

  lines.push("", "## 4. Conflicts, Vetoes & Gaps");
  if (!conflicts.length) {
    lines.push("- None");
  } else {
    for (const c of conflicts) {
      const tag = c.severity === "veto" ? "VETO" : c.severity === "warn" ? "WARN" : "NOTE";
      lines.push(`- [${tag}] ${c.source || "SYSTEM"}: ${c.detail || ""}`);
    }
  }

  lines.push(
    "",
    "## 5. Plain-English Bottom Line",
    `- Light: ${bottom.light || "AMBER"} — ${bottom.headline || "Status unavailable"}`,
    `- NAV informs: ${bottom.nav_informs || "N/A"}`,
    `- GATE decides: ${bottom.gate_decides || "N/A"}`,
    `- CORTEX warns: ${bottom.cortex_warns || "LOCAL-ONLY / CHECK TELEGRAM"}`,
    "",
    "## Analysis Instructions",
    "- Analyze this snapshot strictly using the data above. Do not fabricate missing/gap fields or invent a 0-100 composite score.",
    "- Flag stale/partial sources explicitly and obey: NAV informs -> GATE decides -> CORTEX warns.",
    "- Report all timestamps using UTC and SGT (UTC+8) only."
  );
  return lines.join("\n");
}

function legacyCopy(text) {
  const prevFocus = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.appendChild(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (prevFocus && typeof prevFocus.focus === "function") {
      prevFocus.focus({ preventScroll: true });
    }
  }
}

function reportCopyStatus(btn, ok, customMsg) {
  const tip = btn.nextElementSibling;
  clearTimeout(copyTimers.get(btn));
  btn.removeAttribute("data-copied");
  btn.removeAttribute("data-failed");
  let msg = customMsg || (ok ? "Copied" : "Copy failed");
  if (msg === lastCopyMessage) msg += "\u00A0";
  lastCopyMessage = msg;
  if (tip) tip.textContent = "";
  void btn.offsetWidth;
  btn.setAttribute(ok ? "data-copied" : "data-failed", "");
  btn.textContent = ok ? "✓ Packet copied" : "✕ Copy failed";
  requestAnimationFrame(() => {
    if (tip) tip.textContent = msg;
  });
  copyTimers.set(btn, setTimeout(() => {
    btn.removeAttribute("data-copied");
    btn.removeAttribute("data-failed");
    btn.textContent = "Copy data packet";
    if (tip) tip.textContent = "";
  }, 2200));
}

async function copyDataPacket() {
  const btn = document.getElementById("copy-packet-btn");
  if (!lastSnapshot) {
    reportCopyStatus(btn, false, "No snapshot yet");
    return;
  }
  const text = formatAiDataPacket(lastSnapshot);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
    } else if (!legacyCopy(text)) {
      throw new Error("Clipboard unavailable");
    }
    reportCopyStatus(btn, true, "Copied");
  } catch {
    if (legacyCopy(text)) {
      reportCopyStatus(btn, true, "Copied");
    } else {
      reportCopyStatus(btn, false, "Copy failed");
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("refresh-btn").addEventListener("click", refreshLive);
  document.getElementById("copy-packet-btn").addEventListener("click", copyDataPacket);
  loadInitialSnapshot();
});
