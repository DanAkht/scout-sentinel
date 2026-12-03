/**
 * rockets.ts — список A «Ракеты до разгона» (ТЗ 1.2, п. 6). Только LONG.
 * Чистая функция: на входе свечи/метрики, на выходе карточка или причина отказа.
 */
import type { ListAConfig } from "./config.js";
import { fmtPrice, riskReward, type SentinelCard } from "./card.js";
import { findSwingFractals } from "./sentinel-levels.js";
import { detectAccumulationBase } from "./accumulation-radar.js";
import { atr, closedCandles, D1_MS, H1_MS, pct, sma, upperWickPct, type Candle } from "./indicators.js";
import type { MarketTicker } from "./universe.js";

export interface RocketInput {
  ticker: MarketTicker;
  candles1d: readonly Candle[];
  candles1h: readonly Candle[];
  deltaOiPct?: number | undefined;
  fundingRate?: number | undefined;
  candleSource: string;          // «Binance» | «BingX»
  oiSource?: string | undefined; // «Binance OI» | «BingX OI (трекер)»
  priceDivergencePct?: number | undefined;
  divergenceThresholdPct: number;
  now: number;
}

export type EvalOutcome =
  | { symbol: string; passed: true; card: SentinelCard }
  | { symbol: string; passed: false; kind: "reject" | "veto"; reason: string };

export interface RocketBase {
  days: number;
  high: number;
  low: number;
  widthPct: number;
}

/** Самое длинное окно minDays..maxDays, заканчивающееся последней свечой, с шириной <= maxWidthPct. */
/** База по закрытым 1D: переиспользуем detectAccumulationBase (ТЗ п.3), ширина — из env. */
export function detectBase(
  daily: readonly Candle[],
  minDays: number,
  maxDays: number,
  maxWidthPct: number
): RocketBase | null {
  const b = detectAccumulationBase(daily, minDays, maxDays, maxWidthPct);
  return b ? { days: b.durationDays, high: b.high, low: b.low, widthPct: b.rangePercent } : null;
}

const fail = (symbol: string, kind: "reject" | "veto", reason: string): EvalOutcome => ({ symbol, passed: false, kind, reason });

interface DailyStage {
  d1: Candle[];
  base: RocketBase;
}

function dailyStage(ticker: MarketTicker, candles1d: readonly Candle[], cfg: ListAConfig, now: number): EvalOutcome | DailyStage {
  const sym = ticker.symbol;
  const price = ticker.lastPrice;
  const d1 = closedCandles(candles1d, D1_MS, now);
  if (d1.length < cfg.minAgeDays) return fail(sym, "reject", `торгуется ${d1.length} дн. < ${cfg.minAgeDays}`);

  // База: окно до последнего закрытого дня; если нет — без последнего дня (вчерашний пробой).
  let base = detectBase(d1, cfg.baseMinDays, cfg.baseMaxDays, cfg.baseMaxWidthPct);
  if (!base) base = detectBase(d1.slice(0, -1), cfg.baseMinDays, cfg.baseMaxDays, cfg.baseMaxWidthPct);
  if (!base) return fail(sym, "reject", `нет базы ${cfg.baseMinDays}–${cfg.baseMaxDays} дн. шириной ≤ ${cfg.baseMaxWidthPct}%`);
  if (price < base.low) return fail(sym, "reject", "цена ниже базы");

  const extension = pct(base.high, price);
  if (extension > cfg.maxExtensionPct) {
    return fail(sym, "veto", `цена на ${extension.toFixed(1)}% выше хая базы (> ${cfg.maxExtensionPct}%) — поздно`);
  }
  return { d1, base };
}

/**
 * Дешёвая предпроверка по 1D (возраст, база, вынос цены) — чтобы не тянуть 1H и OI
 * по сотням пар. null = можно идти дальше.
 */
export function rocketDailyPrecheck(ticker: MarketTicker, candles1d: readonly Candle[], cfg: ListAConfig, now: number): EvalOutcome | null {
  const st = dailyStage(ticker, candles1d, cfg, now);
  return "passed" in st ? st : null;
}

export function evaluateRocket(input: RocketInput, cfg: ListAConfig): EvalOutcome {
  const { ticker, now } = input;
  const sym = ticker.symbol;
  const price = ticker.lastPrice;

  const st = dailyStage(ticker, input.candles1d, cfg, now);
  if ("passed" in st) return st;
  const { d1, base } = st;
  const mid = (base.high + base.low) / 2;
  const height = base.high - base.low;

  const h1 = closedCandles(input.candles1h, H1_MS, now);
  if (h1.length < 25) return fail(sym, "reject", `нет данных: 1H свечей ${h1.length} < 25`);

  // Пробуждение объёма
  const last = h1[h1.length - 1]!;
  const avg20 = sma(h1.slice(-21, -1).map((c) => c.volume));
  const rvol = avg20 > 0 ? last.volume / avg20 : 0;
  const vol24 = h1.slice(-24).reduce((s, c) => s + c.volume, 0);
  const prev7 = d1.slice(-8, -1);
  const avg7 = prev7.length === 7 ? sma(prev7.map((c) => c.volume)) : 0;
  const volMult = avg7 > 0 ? vol24 / avg7 : 0;
  if (rvol < cfg.minRvol1h && volMult < cfg.vol24Mult) {
    return fail(sym, "reject", `объём не проснулся: RVOL 1H ${rvol.toFixed(2)}x, объём 24ч ${volMult.toFixed(2)}x от 7д`);
  }

  // Funding
  const f = input.fundingRate;
  if (f === undefined) return fail(sym, "reject", "нет данных funding");
  if (f > cfg.fundingMax) return fail(sym, "veto", `funding ${(f * 100).toFixed(4)}% > ${(cfg.fundingMax * 100).toFixed(3)}% (толпа в лонгах)`);
  if (f < cfg.fundingMin) return fail(sym, "reject", `funding ${(f * 100).toFixed(4)}% < ${(cfg.fundingMin * 100).toFixed(3)}%`);

  // ΔOI
  const dOi = input.deltaOiPct;
  if (dOi === undefined) return fail(sym, "reject", "нет данных OI");
  const ref = h1.length >= 5 ? h1[h1.length - 5]!.close : h1[0]!.close;
  const priceRising = price > ref;
  if (dOi < 0 && priceRising) return fail(sym, "veto", `ΔOI 4ч ${dOi.toFixed(2)}% на росте цены`);
  if (dOi <= 0) return fail(sym, "reject", `ΔOI 4ч ${dOi.toFixed(2)}% — позиции не набирают`);

  // Статус и свеча пробоя
  const triggered = last.close > base.high;
  if (triggered) {
    const recent = h1.slice(-25);
    for (let i = recent.length - 1; i >= 1; i--) {
      const c = recent[i]!;
      if (c.close > base.high && recent[i - 1]!.close <= base.high) {
        const wick = upperWickPct(c);
        if (wick >= cfg.maxWickPct) return fail(sym, "veto", `верхняя тень свечи пробоя ${wick.toFixed(1)}% ≥ ${cfg.maxWickPct}%`);
        break;
      }
    }
  }

  const entry = triggered ? price : base.high;
  if (entry <= mid) return fail(sym, "reject", "цена у инвалидации (ниже середины базы)");

  // Цели
  const swingsAbove = findSwingFractals(d1, "high")
    .map((s) => s.price)
    .filter((p) => p > entry)
    .sort((a, b) => a - b);
  const historyHigh = Math.max(...d1.map((c) => c.high));
  let tp1: { price: number; label: string };
  let tp2: { price: number; label: string };
  if (swingsAbove.length === 0) {
    const mm1 = base.high + height;
    tp1 = { price: mm1, label: "measured move" };
    tp2 = { price: mm1 + height, label: "measured move ×2" };
  } else {
    tp1 = { price: swingsAbove[0]!, label: "1D свинг" };
    const next = swingsAbove.find((p) => p > tp1.price * 1.003);
    if (next !== undefined) tp2 = { price: next, label: "1D свинг" };
    else if (historyHigh > tp1.price * 1.003) tp2 = { price: historyHigh, label: `макс. за ${d1.length} дн.` };
    else tp2 = { price: tp1.price + height, label: "TP1 + высота базы" };
  }

  const rr1 = riskReward("LONG", entry, mid, tp1.price);
  if (rr1 < cfg.minRR) return fail(sym, "veto", `R:R до TP1 ${rr1.toFixed(2)} < ${cfg.minRR}`);

  const atr1d = atr(d1, 14);
  const flags: string[] = [];
  if (ticker.quoteVolume < cfg.thinVolumeUsd) flags.push("тонкий рынок");
  if (input.priceDivergencePct !== undefined && Math.abs(input.priceDivergencePct) > input.divergenceThresholdPct) {
    flags.push("уровни сверить на BingX");
  }
  flags.push("события проверить вручную");

  const card: SentinelCard = {
    id: `A:${sym}:${now}`,
    list: "A",
    symbol: sym,
    direction: "LONG",
    status: triggered ? "TRIGGERED" : "WAITING",
    createdAt: now,
    expiresAt: now + cfg.ttlHours * H1_MS,
    price,
    entry,
    trigger: { level: base.high, rule: `закрытие 1H > ${fmtPrice(base.high)} (хай базы)` },
    invalidation: { level: mid, rule: "ниже середины базы" },
    stopPct: ((entry - mid) / entry) * 100,
    stopAtr: atr1d > 0 ? (entry - mid) / atr1d : 0,
    atrLabel: "ATR 1D",
    tp1,
    tp2,
    rr1,
    metrics: [
      `База: ${base.days} дн, ширина ${base.widthPct.toFixed(1)}%`,
      `RVOL 1H ${rvol.toFixed(2)}x`,
      `объём 24ч ${volMult.toFixed(2)}x от 7д`,
      `ΔOI 4ч ${dOi >= 0 ? "+" : ""}${dOi.toFixed(2)}%`,
      `Funding ${(f * 100).toFixed(4)}%`,
      `Оборот BingX $${(ticker.quoteVolume / 1e6).toFixed(2)}M`,
    ],
    flags,
    sources: `свечи ${input.candleSource}, ${input.oiSource ?? "OI —"}, funding BingX`,
    sortKey: rvol,
    sortKey2: base.widthPct,
  };
  return { symbol: sym, passed: true, card };
}
