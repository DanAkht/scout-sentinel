/**
 * test-fixtures.ts — синтетические свечи и конфиг для тестов (не используется в рабочем коде).
 */
import { loadConfig, type SentinelConfig } from "./config.js";
import { D1_MS, H1_MS, H4_MS, type Candle } from "./indicators.js";
import type { MarketTicker } from "./universe.js";

export const NOW = Date.UTC(2026, 11, 3, 12, 30, 0); // 03.12.2026 12:30 UTC
export const DAY0 = Math.floor(NOW / D1_MS) * D1_MS; // начало текущего (формирующегося) дня
export const HOUR0 = Math.floor(NOW / H1_MS) * H1_MS; // начало формирующегося часа
export const H4_0 = Math.floor(NOW / H4_MS) * H4_MS;

export function testConfig(env: Record<string, string> = {}): SentinelConfig {
  // Фикстура A: база 1.00–1.20, стоп до середины 8.33%. Лимит стопа (ТЗ v2.1, 8%) отдельно проверяется в brief.test.ts;
  // здесь 10%, чтобы прежние тесты логики списков проверяли то же, что и раньше.
  return loadConfig({ JOURNAL_PATH: "/tmp/sentinel-test/journal.json", TELEGRAM_ENABLED: "false", A_MAX_STOP_PCT: "10", ...env });
}

export function ticker(symbol: string, quoteVolume: number, lastPrice = 1, spreadPct = 0.02): MarketTicker {
  const half = (lastPrice * spreadPct) / 100 / 2;
  return { symbol, lastPrice, quoteVolume, priceChangePercent: 0, bidPrice: lastPrice - half, askPrice: lastPrice + half };
}

export function c(timestamp: number, open: number, high: number, low: number, close: number, volume = 1000): Candle {
  return { timestamp, open, high, low, close, volume };
}

/** Последние n закрытых свечей интервала, заканчивающиеся перед start (формирующейся). */
export function series(n: number, intervalMs: number, start: number, make: (i: number, ts: number) => Candle): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const ts = start - (n - i) * intervalMs;
    out.push(make(i, ts));
  }
  return out;
}

/* ---------------- Список A: монета в базе 1.00–1.20 ---------------- */
export interface RocketFixtureOptions {
  days?: number;               // всего закрытых дней (по умолчанию 60)
  swingHighAbove?: number | null; // свинг-хай в старой части (по умолчанию 2.0, null — нет)
  lastHour?: Partial<Candle>;  // перезапись последней закрытой 1H свечи
  prevHourClose?: number;
  hourVolume?: number;         // объём фоновых 1H
  lastHourVolume?: number;
}

export function rocketCandles(o: RocketFixtureOptions = {}): { d1: Candle[]; h1: Candle[] } {
  const days = o.days ?? 60;
  const baseDays = Math.min(20, days);
  const swing = o.swingHighAbove === undefined ? 2.0 : o.swingHighAbove;
  const oldLevel = swing === null ? 0.95 : Math.min(1.6, swing - 0.3);
  const d1 = series(days, D1_MS, DAY0, (i, ts) => {
    if (i >= days - baseDays) return c(ts, 1.1, 1.2, 1.0, 1.1, 24_000);
    const isSwing = swing !== null && i === days - baseDays - 10;
    const hi = isSwing ? swing : oldLevel + 0.05;
    return c(ts, oldLevel, hi, oldLevel - 0.1, oldLevel, 24_000);
  });
  const vol = o.hourVolume ?? 1000;
  const h1 = series(60, H1_MS, HOUR0, (_i, ts) => c(ts, 1.14, 1.16, 1.12, 1.15, vol));
  if (o.prevHourClose !== undefined) h1[h1.length - 2] = { ...h1[h1.length - 2]!, close: o.prevHourClose };
  const last = h1[h1.length - 1]!;
  h1[h1.length - 1] = { ...last, open: 1.15, high: 1.19, low: 1.14, close: 1.18, volume: o.lastHourVolume ?? 3000, ...o.lastHour };
  return { d1, h1 };
}

/* ---------------- Список B: аптренд, снятие 4H-свинга ---------------- */
export interface SwingFixtureOptions {
  targetHigh?: number;     // несобранный 4H свинг-хай (цель), по умолчанию 2.3
  dailyDown?: boolean;     // 1D в даунтренде
  quietRecent?: boolean;   // последние свечи 4H тише медианы
  btcBreakdown?: boolean;  // BTC закрылся под последним свингом
}

export function swingCandles(o: SwingFixtureOptions = {}) {
  const N4 = 250;
  const target = o.targetHigh ?? 2.3;
  const h4close = (i: number) => 1.0 + i * 0.0035; // ~1.0 → ~1.87
  const h4 = series(N4, H4_MS, H4_0, (i, ts) => {
    const cl = h4close(i);
    const recent = i >= N4 - 30;
    const r = o.quietRecent ? (recent ? 0.01 : 0.05) : recent ? 0.05 : 0.03;
    let hi = cl + r;
    let lo = cl - r;
    if (i === 205) hi = target;               // цель
    if (i === N4 - 7) lo = 1.78;              // свинг-лоу
    if (i === N4 - 2) lo = 1.77;              // снятие
    return c(ts, cl - 0.001, hi, lo, cl);
  });
  const lastClose = h4close(N4 - 1);
  const sweepTs = h4[N4 - 2]!.timestamp;
  const h1 = series(100, H1_MS, HOUR0, (i, ts) => {
    const cl = lastClose - (99 - i) * 0.0009;
    let lo = cl - 0.02;
    if (ts === sweepTs) lo = 1.77;
    return c(ts, cl - 0.001, cl + 0.02, lo, cl);
  });
  const d1 = series(100, D1_MS, DAY0, (i, ts) => {
    const cl = o.dailyDown ? 2.9 - i * 0.01 : 0.9 + i * 0.0098;
    return c(ts, cl, cl + 0.02, cl - 0.02, cl);
  });
  const btc4h = series(60, H4_MS, H4_0, (i, ts) => {
    const cl = 50_000 + i * 50;
    let lo = cl - 100;
    if (i === 40) lo = cl - 600; // свинг-лоу BTC ≈ 51 400
    const close = o.btcBreakdown && i === 59 ? 51_000 : cl;
    return c(ts, cl, cl + 100, Math.min(lo, close - 50), close);
  });
  return { d1, h4, h1, btc4h, price: lastClose + 0.003 };
}
