/**
 * scan.ts — один проход по спискам A и B (ТЗ 1.2, п. 9 `scan`). Только чтение.
 */
import type { SentinelConfig } from "./config.js";
import type { SentinelCard } from "./card.js";
import { MarketData, mapThrottled } from "./market-data.js";
import { assessRocket, rocketDailyAssess } from "./rockets.js";
import { assessSwing } from "./swing.js";
import { toOutcome, type Assessment, type EvalOutcome } from "./assess.js";
import { buildUniverse, type MarketTicker } from "./universe.js";
import { toBinanceSymbol } from "./binance-adapter.js";
import type { Candle } from "./indicators.js";

export interface ScanRejection {
  symbol: string;
  list: "A" | "B" | "-";
  kind: "universe" | "reject" | "veto" | "error";
  reason: string;
}

export interface ScanReport {
  at: number;
  tickers: number;
  universeA: number;
  universeB: number;
  cardsA: SentinelCard[];
  cardsB: SentinelCard[];
  overflowA: number; // прошли, но не влезли в лимит
  overflowB: number;
  rejections: ScanRejection[];
  /** Полные оценки по всем фильтрам (ТЗ v2.1) — из них собирается бриф. */
  assessmentsA: Assessment[];
  assessmentsB: Assessment[];
  durationMs: number;
}

function divergence(t: MarketTicker, binancePrices: Map<string, number>, source: string): number | undefined {
  if (source !== "Binance") return undefined;
  const bin = toBinanceSymbol(t.symbol);
  const p = bin ? binancePrices.get(bin) : undefined;
  if (!p || p <= 0) return undefined;
  return ((t.lastPrice - p) / p) * 100;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runScan(cfg: SentinelConfig, md: MarketData, now: number = Date.now()): Promise<ScanReport> {
  const started = Date.now();
  const tickers = await md.fetchTickers();
  const uni = buildUniverse(tickers, cfg);
  const rejections: ScanRejection[] = uni.rejections.map((r) => ({ ...r, kind: "universe" as const }));

  let funding = new Map<string, number>();
  try {
    funding = await md.fetchFundingMap();
  } catch (e) {
    rejections.push({ symbol: "*", list: "-", kind: "error", reason: `funding недоступен: ${errMsg(e)}` });
  }
  let binancePrices = new Map<string, number>();
  try {
    binancePrices = await md.fetchBinancePrices();
  } catch {
    /* без сверки цен: флаг расхождения не ставится */
  }

  const record = (list: "A" | "B", o: EvalOutcome) => {
    if (!o.passed) rejections.push({ symbol: o.symbol, list, kind: o.kind, reason: o.reason });
  };
  const assessmentsA: Assessment[] = [];
  const assessmentsB: Assessment[] = [];

  // ---------- Список A ----------
  const passedA: SentinelCard[] = [];
  await mapThrottled(uni.listA, cfg.concurrency, cfg.delayBetweenBatchesMs, async (t) => {
    try {
      const d1 = await md.candles(t.symbol, "1d", 200, now);
      const pre = rocketDailyAssess(t, d1.candles, cfg.listA, now);
      if (pre) {
        assessmentsA.push(pre);
        return record("A", toOutcome(pre));
      }
      const h1 = await md.candles(t.symbol, "1h", 60, now);
      const oi = await md.deltaOi(t.symbol, now);
      const a = assessRocket(
        {
          ticker: t,
          candles1d: d1.candles,
          candles1h: h1.candles,
          deltaOiPct: oi.deltaPct,
          oiSource: oi.source,
          fundingRate: funding.get(t.symbol),
          candleSource: d1.source,
          priceDivergencePct: divergence(t, binancePrices, d1.source),
          divergenceThresholdPct: cfg.priceDivergencePct,
          now,
        },
        cfg.listA
      );
      assessmentsA.push(a);
      const res = toOutcome(a);
      if (res.passed) passedA.push(res.card);
      else record("A", res);
    } catch (e) {
      rejections.push({ symbol: t.symbol, list: "A", kind: "error", reason: `ошибка данных: ${errMsg(e)}` });
    }
  });

  // ---------- Список B ----------
  const passedB: SentinelCard[] = [];
  let btc4h: Candle[] = [];
  try {
    btc4h = (await md.candles("BTC-USDT", "4h", 120, now)).candles;
  } catch (e) {
    rejections.push({ symbol: "BTC-USDT", list: "B", kind: "error", reason: `BTC 4H недоступен: ${errMsg(e)}` });
  }
  const h4Limit = 15 + cfg.listB.atrMedianDays * 6 + 20;
  await mapThrottled(uni.listB, cfg.concurrency, cfg.delayBetweenBatchesMs, async (t) => {
    try {
      const d1 = await md.candles(t.symbol, "1d", 100, now);
      const h4 = await md.candles(t.symbol, "4h", h4Limit, now);
      const h1 = await md.candles(t.symbol, "1h", 100, now);
      const a = assessSwing(
        {
          ticker: t,
          candles1d: d1.candles,
          candles4h: h4.candles,
          candles1h: h1.candles,
          btc4h,
          fundingRate: funding.get(t.symbol),
          candleSource: d1.source,
          priceDivergencePct: divergence(t, binancePrices, d1.source),
          divergenceThresholdPct: cfg.priceDivergencePct,
          now,
        },
        cfg.listB
      );
      assessmentsB.push(a);
      const res = toOutcome(a);
      if (res.passed) passedB.push(res.card);
      else record("B", res);
    } catch (e) {
      rejections.push({ symbol: t.symbol, list: "B", kind: "error", reason: `ошибка данных: ${errMsg(e)}` });
    }
  });

  // Сортировка и лимиты (п. 11)
  passedA.sort((a, b) => b.sortKey - a.sortKey || (a.sortKey2 ?? 0) - (b.sortKey2 ?? 0));
  passedB.sort((a, b) => b.sortKey - a.sortKey);

  return {
    at: now,
    tickers: tickers.length,
    universeA: uni.listA.length,
    universeB: uni.listB.length,
    cardsA: passedA.slice(0, cfg.listA.maxCards),
    cardsB: passedB.slice(0, cfg.listB.maxCards),
    overflowA: Math.max(0, passedA.length - cfg.listA.maxCards),
    overflowB: Math.max(0, passedB.length - cfg.listB.maxCards),
    rejections,
    assessmentsA,
    assessmentsB,
    durationMs: Date.now() - started,
  };
}

/** Короткая сводка причин отказа: топ причин по каждому списку. */
export function summarizeRejections(rej: readonly ScanRejection[], top = 5): string {
  const lines: string[] = [];
  for (const list of ["A", "B"] as const) {
    const counts = new Map<string, number>();
    for (const r of rej.filter((x) => x.list === list)) {
      const key = `${r.kind === "veto" ? "VETO " : ""}${r.reason.replace(/[-+]?\d+([.,]\d+)?/g, "#")}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, top);
    lines.push(`Список ${list}: ` + (sorted.length ? sorted.map(([k, n]) => `${k} — ${n}`).join("; ") : "отказов нет"));
  }
  return lines.join("\n");
}
