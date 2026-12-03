/**
 * universe.ts — разбиение рынка BingX на списки A и B (ТЗ 1.2, п. 5–7).
 * Топ-N считается теми же правилами, что и скринер бота (Liquidity Scout Desk,
 * src/lib/screener.ts): XXX-USDT, без BTC/ETH/синтетики/1000x, сортировка по quoteVolume.
 * A — вне топ-N, B — внутри, поэтому списки не пересекаются.
 */
import type { SentinelConfig } from "./config.js";

export interface MarketTicker {
  symbol: string;
  lastPrice: number;
  quoteVolume: number;   // оборот 24ч, USDT
  priceChangePercent: number;
  bidPrice: number;
  askPrice: number;
}

export interface UniverseRejection {
  symbol: string;
  list: "A" | "B" | "-";
  reason: string;
}

export interface Universe {
  topSymbols: Set<string>;
  listA: MarketTicker[];
  listB: MarketTicker[];
  rejections: UniverseRejection[];
}

// Копия правил бота (src/lib/screener.ts) — только для расчёта границы топ-N.
const BOT_EXCLUDED_BASES = new Set([
  "BTC", "ETH",
  "GOLD", "SILVER", "XAU", "XAG", "EUR", "OIL", "USOIL", "UKOIL", "BRENT", "WTI", "NATGAS", "COPPER",
  "XAUT", "PAXG",
]);

export function isScreenerCandidate(symbol: string): boolean {
  if (typeof symbol !== "string" || !symbol.endsWith("-USDT")) return false;
  const base = symbol.slice(0, -"-USDT".length);
  if (!/^[A-Z0-9]{2,15}$/.test(base)) return false;
  if (BOT_EXCLUDED_BASES.has(base)) return false;
  if (base.startsWith("1000")) return false;
  if (/^NC(?:CO|SK|FX|IX|SI)/.test(base) || /^NC[A-Z]{2}[A-Z0-9]*USD$/.test(base)) return false;
  return true;
}

export function spreadPct(t: Pick<MarketTicker, "bidPrice" | "askPrice">): number | undefined {
  const { bidPrice: bid, askPrice: ask } = t;
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask < bid) return undefined;
  const mid = (bid + ask) / 2;
  return ((ask - bid) / mid) * 100;
}

function isValid(t: MarketTicker): boolean {
  return (
    !!t &&
    Number.isFinite(t.quoteVolume) && t.quoteVolume > 0 &&
    Number.isFinite(t.lastPrice) && t.lastPrice > 0 &&
    Number.isFinite(t.priceChangePercent)
  );
}

/** Топ-N по правилам бота. */
export function selectTopByVolume(tickers: readonly MarketTicker[], limit: number): MarketTicker[] {
  return tickers
    .filter((t) => isValid(t) && isScreenerCandidate(t.symbol))
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, limit);
}

export function buildUniverse(tickers: readonly MarketTicker[], cfg: SentinelConfig): Universe {
  const top = selectTopByVolume(tickers, cfg.topN);
  const topSymbols = new Set(top.map((t) => t.symbol));
  const blacklist = new Set(cfg.blacklist);
  const listA: MarketTicker[] = [];
  const listB: MarketTicker[] = [];
  const rejections: UniverseRejection[] = [];

  for (const t of tickers) {
    if (!isValid(t) || !isScreenerCandidate(t.symbol)) continue;
    const base = t.symbol.slice(0, -"-USDT".length);
    if (blacklist.has(base)) continue;

    const inTop = topSymbols.has(t.symbol);
    const list: "A" | "B" = inTop ? "B" : "A";
    const minVol = inTop ? cfg.listB.minVolumeUsd : cfg.listA.minVolumeUsd;
    const maxSpread = inTop ? cfg.listB.maxSpreadPct : cfg.listA.maxSpreadPct;

    if (t.quoteVolume < minVol) {
      // Для A это основная масса мелочи — в лог не пишем, чтобы не засорять.
      if (inTop) rejections.push({ symbol: t.symbol, list, reason: `объём 24ч $${Math.round(t.quoteVolume)} < $${minVol}` });
      continue;
    }
    const spread = spreadPct(t);
    if (spread === undefined) {
      rejections.push({ symbol: t.symbol, list, reason: "нет данных спреда" });
      continue;
    }
    if (spread > maxSpread) {
      rejections.push({ symbol: t.symbol, list, reason: `спред ${spread.toFixed(3)}% > ${maxSpread}%` });
      continue;
    }
    (inTop ? listB : listA).push(t);
  }

  return { topSymbols, listA, listB, rejections };
}
