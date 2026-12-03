/**
 * indicators.ts — общие расчёты по свечам. Только закрытые свечи.
 */
import { calculateATR } from "./sentinel-levels.js";

export interface Candle {
  timestamp: number; // open time, UTC ms
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime?: number | undefined;
}

export const MIN_MS = 60_000;
export const H1_MS = 60 * MIN_MS;
export const H4_MS = 4 * H1_MS;
export const D1_MS = 24 * H1_MS;

/** Дедуп по timestamp, сортировка, только закрытые: timestamp + interval <= now. */
export function closedCandles(raw: readonly Candle[], intervalMs: number, now: number): Candle[] {
  const map = new Map<number, Candle>();
  for (const c of raw) {
    if (
      c &&
      Number.isFinite(c.timestamp) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.low > 0 &&
      c.low <= c.high
    ) {
      map.set(c.timestamp, c);
    }
  }
  return [...map.values()]
    .sort((a, b) => a.timestamp - b.timestamp)
    .filter((c) => c.timestamp + intervalMs <= now);
}

export function sma(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
}

/** Wilder ATR(period) по закрытым свечам (переиспользует sentinel-levels). */
export function atr(candles: readonly Candle[], period = 14): number {
  return calculateATR(candles, period);
}

/** Ряд значений Wilder ATR: элемент i соответствует свече period + i. */
export function atrSeries(candles: readonly Candle[], period = 14): number[] {
  const out: number[] = [];
  if (candles.length < period + 1) return out;
  let sum = 0;
  let value = 0;
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i]!;
    const prevClose = candles[i - 1]!.close;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prevClose), Math.abs(cur.low - prevClose));
    if (i <= period) {
      sum += tr;
      if (i === period) {
        value = sum / period;
        out.push(value);
      }
    } else {
      value = (value * (period - 1) + tr) / period;
      out.push(value);
    }
  }
  return out;
}

export type Trend = "UP" | "DOWN" | "NEUTRAL";

/**
 * Тренд по закрытым свечам: UP, если close > SMA20 и SMA20 выше, чем 5 свечей назад;
 * DOWN — зеркально; иначе NEUTRAL.
 */
export function trendOf(candles: readonly Candle[], period = 20, slopeBars = 5): Trend {
  if (candles.length < period + slopeBars) return "NEUTRAL";
  const closes = candles.map((c) => c.close);
  const smaNow = sma(closes.slice(-period));
  const smaPrev = sma(closes.slice(-period - slopeBars, -slopeBars));
  const last = closes[closes.length - 1]!;
  if (last > smaNow && smaNow > smaPrev) return "UP";
  if (last < smaNow && smaNow < smaPrev) return "DOWN";
  return "NEUTRAL";
}

export function upperWickPct(c: Candle): number {
  const range = c.high - c.low;
  if (range <= 0) return 0;
  return ((c.high - Math.max(c.open, c.close)) / range) * 100;
}

export function pct(from: number, to: number): number {
  return ((to - from) / from) * 100;
}
