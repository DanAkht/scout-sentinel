/**
 * rockets.ts — список A «Ракеты до разгона» (ТЗ 1.2, п. 6; ТЗ v2.1 — полная проверка). Только LONG.
 * Чистая функция: на входе свечи/метрики, на выходе оценка по всем фильтрам (+ карточка с уровнями).
 */
import type { ListAConfig } from "./config.js";
import { fmtPrice, riskReward, type SentinelCard } from "./card.js";
import { findSwingFractals } from "./sentinel-levels.js";
import { detectAccumulationBase } from "./accumulation-radar.js";
import { atr, closedCandles, D1_MS, H1_MS, pct, sma, upperWickPct, type Candle } from "./indicators.js";
import type { MarketTicker } from "./universe.js";
import { toOutcome, type Assessment, type Check, type EvalOutcome } from "./assess.js";

export type { EvalOutcome } from "./assess.js";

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

export interface RocketBase {
  days: number;
  high: number;
  low: number;
  widthPct: number;
}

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

const pctStr = (f: number, d = 4) => `${(f * 100).toFixed(d)}%`;

interface DailyStage {
  d1: Candle[];
  base: RocketBase;
  checks: Check[];
}

/** Дневной этап: возраст, база, положение цены. Возвращает либо прерванную оценку, либо базу. */
function dailyStage(ticker: MarketTicker, candles1d: readonly Candle[], cfg: ListAConfig, now: number): Assessment | DailyStage {
  const symbol = ticker.symbol;
  const price = ticker.lastPrice;
  const checks: Check[] = [];
  const stop = (reason: string, kind: "reject" | "veto" = "reject"): Assessment =>
    ({ symbol, list: "A", checks, hardStop: { reason, kind } });

  const d1 = closedCandles(candles1d, D1_MS, now);
  if (d1.length < cfg.minAgeDays) return stop(`торгуется ${d1.length} дн. < ${cfg.minAgeDays}`);

  // База: окно до последнего закрытого дня; если нет — без последнего дня (вчерашний пробой).
  let base = detectBase(d1, cfg.baseMinDays, cfg.baseMaxDays, cfg.baseMaxWidthPct);
  if (!base) base = detectBase(d1.slice(0, -1), cfg.baseMinDays, cfg.baseMaxDays, cfg.baseMaxWidthPct);
  if (!base) return stop(`нет базы ${cfg.baseMinDays}–${cfg.baseMaxDays} дн. шириной ≤ ${cfg.baseMaxWidthPct}%`);
  checks.push({
    name: "База",
    ok: true,
    fact: `база ${base.days} дн, ширина ${base.widthPct.toFixed(1)}%`,
    need: `${cfg.baseMinDays}–${cfg.baseMaxDays} дн, ≤${cfg.baseMaxWidthPct}%`,
  });
  if (price < base.low) return stop("цена ниже базы");

  const extension = pct(base.high, price);
  const extOk = extension <= cfg.maxExtensionPct;
  checks.push({
    name: "Вынос над базой",
    ok: extOk,
    veto: true,
    fact: `цена ${extension > 0 ? "+" : ""}${extension.toFixed(1)}% к хаю базы`,
    need: `≤${cfg.maxExtensionPct}%`,
    reason: `цена на ${extension.toFixed(1)}% выше хая базы (> ${cfg.maxExtensionPct}%) — поздно`,
  });
  if (!extOk) return { symbol, list: "A", checks };
  return { d1, base, checks };
}

/**
 * Дешёвая предпроверка по 1D (возраст, база, вынос цены) — чтобы не тянуть 1H и OI
 * по сотням пар. null = можно идти дальше.
 */
export function rocketDailyPrecheck(ticker: MarketTicker, candles1d: readonly Candle[], cfg: ListAConfig, now: number): EvalOutcome | null {
  const st = dailyStage(ticker, candles1d, cfg, now);
  return "symbol" in st ? toOutcome(st) : null;
}

/** То же, но в виде оценки (для брифа). null = можно идти дальше. */
export function rocketDailyAssess(ticker: MarketTicker, candles1d: readonly Candle[], cfg: ListAConfig, now: number): Assessment | null {
  const st = dailyStage(ticker, candles1d, cfg, now);
  return "symbol" in st ? st : null;
}

export function assessRocket(input: RocketInput, cfg: ListAConfig): Assessment {
  const { ticker, now } = input;
  const symbol = ticker.symbol;
  const price = ticker.lastPrice;

  const st = dailyStage(ticker, input.candles1d, cfg, now);
  if ("symbol" in st) return st;
  const { d1, base, checks } = st;
  const stop = (reason: string): Assessment => ({ symbol, list: "A", checks, hardStop: { reason, kind: "reject" } });
  const mid = (base.high + base.low) / 2;
  const height = base.high - base.low;

  const h1 = closedCandles(input.candles1h, H1_MS, now);
  if (h1.length < 25) return stop(`нет данных: 1H свечей ${h1.length} < 25`);

  // Пробуждение объёма (один фильтр: RVOL 1H ИЛИ объём 24ч к 7д)
  const last = h1[h1.length - 1]!;
  const avg20 = sma(h1.slice(-21, -1).map((c) => c.volume));
  const rvol = avg20 > 0 ? last.volume / avg20 : 0;
  const vol24 = h1.slice(-24).reduce((s, c) => s + c.volume, 0);
  const prev7 = d1.slice(-8, -1);
  const avg7 = prev7.length === 7 ? sma(prev7.map((c) => c.volume)) : 0;
  const volMult = avg7 > 0 ? vol24 / avg7 : 0;
  checks.push({
    name: "Объём",
    ok: rvol >= cfg.minRvol1h || volMult >= cfg.vol24Mult,
    fact: `RVOL 1H ${rvol.toFixed(2)}x, объём 24ч ${volMult.toFixed(2)}x от 7д`,
    need: `RVOL ≥${cfg.minRvol1h}x или 24ч ≥${cfg.vol24Mult}x`,
    reason: `объём не проснулся: RVOL 1H ${rvol.toFixed(2)}x, объём 24ч ${volMult.toFixed(2)}x от 7д`,
  });

  // Funding: выше максимума — veto, ниже минимума — фильтр
  const f = input.fundingRate;
  if (f === undefined) return stop("нет данных funding");
  const range = `${pctStr(cfg.fundingMin, 3)}…+${pctStr(cfg.fundingMax, 3)}`;
  if (f > cfg.fundingMax) {
    checks.push({
      name: "Funding", ok: false, veto: true, fact: `funding ${pctStr(f)}`, need: range,
      reason: `funding ${pctStr(f)} > ${pctStr(cfg.fundingMax, 3)} (толпа в лонгах)`,
    });
  } else {
    checks.push({
      name: "Funding", ok: f >= cfg.fundingMin, fact: `funding ${pctStr(f)}`, need: range,
      reason: `funding ${pctStr(f)} < ${pctStr(cfg.fundingMin, 3)}`,
    });
  }

  // ΔOI: падает на росте — veto, не растёт — фильтр
  const dOi = input.deltaOiPct;
  if (dOi === undefined) return stop("нет данных OI");
  const ref = h1.length >= 5 ? h1[h1.length - 5]!.close : h1[0]!.close;
  const priceRising = price > ref;
  const oiFact = `ΔOI 4ч ${dOi >= 0 ? "+" : ""}${dOi.toFixed(2)}%`;
  if (dOi < 0 && priceRising) {
    checks.push({ name: "ΔOI", ok: false, veto: true, fact: `${oiFact} на росте цены`, need: ">0", reason: `ΔOI 4ч ${dOi.toFixed(2)}% на росте цены` });
  } else {
    checks.push({ name: "ΔOI", ok: dOi > 0, fact: oiFact, need: ">0", reason: `ΔOI 4ч ${dOi.toFixed(2)}% — позиции не набирают` });
  }

  // Статус и свеча пробоя
  const triggered = last.close > base.high;
  if (triggered) {
    const recent = h1.slice(-25);
    for (let i = recent.length - 1; i >= 1; i--) {
      const c = recent[i]!;
      if (c.close > base.high && recent[i - 1]!.close <= base.high) {
        const wick = upperWickPct(c);
        checks.push({
          name: "Тень пробоя", ok: wick < cfg.maxWickPct, veto: true,
          fact: `верхняя тень пробоя ${wick.toFixed(1)}%`, need: `<${cfg.maxWickPct}%`,
          reason: `верхняя тень свечи пробоя ${wick.toFixed(1)}% ≥ ${cfg.maxWickPct}%`,
        });
        break;
      }
    }
  }

  const entry = triggered ? price : base.high;
  if (entry <= mid) return stop("цена у инвалидации (ниже середины базы)");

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
  checks.push({
    name: "R:R", ok: rr1 >= cfg.minRR, fact: `R:R до TP1 ${rr1.toFixed(2)}`, need: `≥${cfg.minRR}`,
    reason: `R:R до TP1 ${rr1.toFixed(2)} < ${cfg.minRR}`,
  });
  const stopPct = ((entry - mid) / entry) * 100;
  checks.push({
    name: "Стоп", ok: stopPct <= cfg.maxStopPct, fact: `стоп ${stopPct.toFixed(2)}%`, need: `≤${cfg.maxStopPct}%`,
    reason: `стоп ${stopPct.toFixed(2)}% > ${cfg.maxStopPct}%`,
  });

  const atr1d = atr(d1, 14);
  const flags: string[] = [];
  if (ticker.quoteVolume < cfg.thinVolumeUsd) flags.push("тонкий рынок");
  if (input.priceDivergencePct !== undefined && Math.abs(input.priceDivergencePct) > input.divergenceThresholdPct) {
    flags.push("уровни сверить на BingX");
  }
  flags.push("события проверить вручную");

  const card: SentinelCard = {
    id: `A:${symbol}:${now}`,
    list: "A",
    symbol,
    direction: "LONG",
    status: triggered ? "TRIGGERED" : "WAITING",
    createdAt: now,
    expiresAt: now + cfg.ttlHours * H1_MS,
    price,
    entry,
    trigger: { level: base.high, rule: `закрытие 1H > ${fmtPrice(base.high)} (хай базы)` },
    invalidation: { level: mid, rule: "ниже середины базы" },
    stopPct,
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
      `Funding ${pctStr(f)}`,
      `Оборот BingX $${(ticker.quoteVolume / 1e6).toFixed(2)}M`,
    ],
    flags,
    sources: `свечи ${input.candleSource}, ${input.oiSource ?? "OI —"}, funding BingX`,
    sortKey: rvol,
    sortKey2: base.widthPct,
  };
  return { symbol, list: "A", checks, card };
}

/** Прежний интерфейс для `scan`: карточка, только если пройдены все фильтры. */
export function evaluateRocket(input: RocketInput, cfg: ListAConfig): EvalOutcome {
  return toOutcome(assessRocket(input, cfg));
}
