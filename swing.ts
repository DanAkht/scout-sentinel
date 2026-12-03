/**
 * swing.ts — список B «Ликвидные свинг-сетапы» (ТЗ 1.2, п. 7). LONG и SHORT.
 */
import type { ListBConfig } from "./config.js";
import { fmtPrice, riskReward, type Direction, type SentinelCard } from "./card.js";
import { findSwingFractals } from "./sentinel-levels.js";
import {
  atr, atrSeries, closedCandles, D1_MS, H1_MS, H4_MS, median, trendOf, type Candle, type Trend,
} from "./indicators.js";
import type { EvalOutcome } from "./rockets.js";
import type { MarketTicker } from "./universe.js";

export interface SwingInput {
  ticker: MarketTicker;
  candles1d: readonly Candle[];
  candles4h: readonly Candle[];
  candles1h: readonly Candle[];
  btc4h: readonly Candle[];
  fundingRate?: number | undefined;
  candleSource: string;
  priceDivergencePct?: number | undefined;
  divergenceThresholdPct: number;
  now: number;
}

export interface KeyLevel {
  price: number;
  kind: "low" | "high";
  label: string;        // «4H свинг», «1D свинг», «EQL 4H» …
  confirmedAt: number;  // время, когда фрактал подтверждён (закрылись 2 свечи справа)
  tf: "1D" | "4H";
}

const EQ_TOLERANCE = 0.0015;      // 0.15%
const MIN_TARGET_GAP = 0.003;     // 0.3%
const D1_LOOKBACK = 60;
const H4_LOOKBACK = 120;

function levelsFrom(candles: readonly Candle[], tf: "1D" | "4H", intervalMs: number, lookback: number): KeyLevel[] {
  const from = Math.max(0, candles.length - lookback);
  const out: KeyLevel[] = [];
  for (const kind of ["low", "high"] as const) {
    const swings = findSwingFractals(candles, kind, from).map((s) => ({
      price: s.price,
      kind,
      label: `${tf} свинг`,
      confirmedAt: s.timestamp + 3 * intervalMs,
      tf,
    }));
    out.push(...swings);
    // Равные экстремумы (EQH/EQL)
    for (let i = 0; i < swings.length; i++) {
      for (let j = i + 1; j < swings.length; j++) {
        const a = swings[i]!;
        const b = swings[j]!;
        if (Math.abs(a.price - b.price) / a.price <= EQ_TOLERANCE) {
          out.push({
            price: (a.price + b.price) / 2,
            kind,
            label: `${kind === "low" ? "EQL" : "EQH"} ${tf}`,
            confirmedAt: Math.max(a.confirmedAt, b.confirmedAt),
            tf,
          });
        }
      }
    }
  }
  return out;
}

export function collectKeyLevels(d1: readonly Candle[], h4: readonly Candle[]): KeyLevel[] {
  return [...levelsFrom(d1, "1D", D1_MS, D1_LOOKBACK), ...levelsFrom(h4, "4H", H4_MS, H4_LOOKBACK)];
}

/** Заходила ли цена за уровень в свечах с timestamp в [from, to). */
function touchedBetween(candles: readonly Candle[], from: number, to: number, level: number, kind: "low" | "high"): boolean {
  return candles.some((c) => c.timestamp >= from && c.timestamp < to && (kind === "low" ? c.low < level : c.high > level));
}

export interface SweepEvent {
  level: KeyLevel;
  candle: Candle;
  tf: "4H" | "1H";
  direction: Direction;
}

/** Снятие пула: свеча из последних N закрытых 4H/1H зашла за уровень и закрылась обратно. */
export function findSweeps(
  levels: readonly KeyLevel[],
  h4: readonly Candle[],
  h1: readonly Candle[],
  lookback: number
): SweepEvent[] {
  const out: SweepEvent[] = [];
  const frames: Array<["4H" | "1H", readonly Candle[]]> = [["4H", h4], ["1H", h1]];
  for (const [tf, candles] of frames) {
    for (const c of candles.slice(-lookback)) {
      for (const lv of levels) {
        if (lv.confirmedAt > c.timestamp) continue;
        const swept = lv.kind === "low" ? c.low < lv.price && c.close > lv.price : c.high > lv.price && c.close < lv.price;
        if (!swept) continue;
        // Уровень не должен быть снят раньше (после подтверждения и до этой свечи).
        if (touchedBetween(h1, lv.confirmedAt, c.timestamp, lv.price, lv.kind)) continue;
        out.push({ level: lv, candle: c, tf, direction: lv.kind === "low" ? "LONG" : "SHORT" });
      }
    }
  }
  return out;
}

/** BTC против направления: последнее закрытие 4H за последним подтверждённым 4H-свингом против сделки. */
export function btcAgainst(btc4h: readonly Candle[], direction: Direction): boolean | undefined {
  if (btc4h.length < 10) return undefined;
  const last = btc4h[btc4h.length - 1]!;
  const kind = direction === "LONG" ? "low" : "high";
  const swings = findSwingFractals(btc4h, kind);
  const lastSwing = swings[swings.length - 1];
  if (!lastSwing) return undefined;
  return direction === "LONG" ? last.close < lastSwing.price : last.close > lastSwing.price;
}

const fail = (symbol: string, kind: "reject" | "veto", reason: string): EvalOutcome => ({ symbol, passed: false, kind, reason });

const trendName = (t: Trend) => (t === "UP" ? "вверх" : t === "DOWN" ? "вниз" : "нейтр.");

export function evaluateSwing(input: SwingInput, cfg: ListBConfig): EvalOutcome {
  const { ticker, now } = input;
  const sym = ticker.symbol;
  const price = ticker.lastPrice;

  const d1 = closedCandles(input.candles1d, D1_MS, now);
  const h4 = closedCandles(input.candles4h, H4_MS, now);
  const h1 = closedCandles(input.candles1h, H1_MS, now);
  const needH4 = 15 + cfg.atrMedianDays * 6;
  if (d1.length < 25) return fail(sym, "reject", `нет данных: 1D свечей ${d1.length} < 25`);
  if (h4.length < needH4) return fail(sym, "reject", `нет данных: 4H свечей ${h4.length} < ${needH4}`);
  if (h1.length < 20) return fail(sym, "reject", `нет данных: 1H свечей ${h1.length} < 20`);

  // Живой рынок
  const atr4 = atr(h4, 14);
  const atrMed = median(atrSeries(h4, 14).slice(-cfg.atrMedianDays * 6));
  if (atr4 < atrMed) return fail(sym, "reject", `ATR 4H ниже медианы за ${cfg.atrMedianDays} дн.`);
  const atr1 = atr(h1, 14);

  // Уровень + снятие + близость цены
  const levels = collectKeyLevels(d1, h4);
  const sweeps = findSweeps(levels, h4, h1, cfg.sweepLookbackBars).filter(
    (s) => Math.abs(price - s.level.price) <= cfg.levelAtrMult * atr4
  );
  if (sweeps.length === 0) return fail(sym, "reject", "нет снятого пула ликвидности рядом с ценой");
  sweeps.sort((a, b) => b.candle.timestamp - a.candle.timestamp || Math.abs(price - a.level.price) - Math.abs(price - b.level.price));
  const sw = sweeps[0]!;
  const dir = sw.direction;
  const level = sw.level.price;

  // Тренд
  const t1d = trendOf(d1);
  const t4h = trendOf(h4);
  const want: Trend = dir === "LONG" ? "UP" : "DOWN";
  if (t1d !== want || t4h !== want) {
    return fail(sym, "reject", `тренд не в сторону ${dir}: 1D ${trendName(t1d)}, 4H ${trendName(t4h)}`);
  }

  // Funding
  const f = input.fundingRate;
  if (f === undefined) return fail(sym, "reject", "нет данных funding");
  if (f < cfg.fundingMin || f > cfg.fundingMax) {
    return fail(sym, "reject", `funding ${(f * 100).toFixed(4)}% вне ${(cfg.fundingMin * 100).toFixed(2)}…+${(cfg.fundingMax * 100).toFixed(2)}%`);
  }

  // BTC
  const btc = btcAgainst(closedCandles(input.btc4h, H4_MS, now), dir);
  if (btc === undefined) return fail(sym, "reject", "нет данных BTC 4H");
  if (btc) return fail(sym, "veto", `BTC против ${dir}: 4H-закрытие за последним свингом`);

  // Статус, вход, инвалидация
  const last1h = h1[h1.length - 1]!;
  const triggered = dir === "LONG" ? last1h.close > level : last1h.close < level;
  const entry = triggered ? price : level;
  const after = h1.filter((c) => c.timestamp >= sw.candle.timestamp);
  const extreme = dir === "LONG"
    ? Math.min(sw.candle.low, ...after.map((c) => c.low))
    : Math.max(sw.candle.high, ...after.map((c) => c.high));
  const invalidation = dir === "LONG" ? extreme - cfg.invalidationAtrMult * atr1 : extreme + cfg.invalidationAtrMult * atr1;
  if (dir === "LONG" ? entry <= invalidation : entry >= invalidation) return fail(sym, "reject", "цена за инвалидацией");

  // Цели: несобранные пулы в сторону сделки
  const targetKind = dir === "LONG" ? "high" : "low";
  const targets = levels
    .filter((lv) => lv.kind === targetKind)
    .filter((lv) => (dir === "LONG" ? lv.price > entry * (1 + MIN_TARGET_GAP) : lv.price < entry * (1 - MIN_TARGET_GAP)))
    .filter((lv) => {
      const series = lv.tf === "1D" ? d1 : h4;
      return !touchedBetween(series, lv.confirmedAt, Number.POSITIVE_INFINITY, lv.price, lv.kind) &&
        !touchedBetween(h1, lv.confirmedAt, Number.POSITIVE_INFINITY, lv.price, lv.kind);
    })
    .sort((a, b) => (dir === "LONG" ? a.price - b.price : b.price - a.price));
  const t1 = targets[0];
  if (!t1) return fail(sym, "reject", "нет несобранного пула для цели");
  const t2 = targets.find((lv) => (dir === "LONG" ? lv.price > t1.price * (1 + MIN_TARGET_GAP) : lv.price < t1.price * (1 - MIN_TARGET_GAP)));

  const rr1 = riskReward(dir, entry, invalidation, t1.price);
  if (rr1 < cfg.minRR) return fail(sym, "veto", `R:R до TP1 ${rr1.toFixed(2)} < ${cfg.minRR}`);

  const risk = Math.abs(entry - invalidation);
  const flags: string[] = [];
  if (input.priceDivergencePct !== undefined && Math.abs(input.priceDivergencePct) > input.divergenceThresholdPct) {
    flags.push("уровни сверить на BingX");
  }
  flags.push("события проверить вручную");

  const card: SentinelCard = {
    id: `B:${sym}:${now}`,
    list: "B",
    symbol: sym,
    direction: dir,
    status: triggered ? "TRIGGERED" : "WAITING",
    createdAt: now,
    expiresAt: now + cfg.ttlHours * H1_MS,
    price,
    entry,
    trigger: {
      level,
      rule: `закрытие 1H ${dir === "LONG" ? ">" : "<"} ${fmtPrice(level)} (возврат за ${sw.level.label})`,
    },
    invalidation: {
      level: invalidation,
      rule: `за экстремумом снятия ${fmtPrice(extreme)} + ${cfg.invalidationAtrMult} ATR 1H`,
    },
    stopPct: (risk / entry) * 100,
    stopAtr: atr4 > 0 ? risk / atr4 : 0,
    atrLabel: "ATR 4H",
    tp1: { price: t1.price, label: t1.label },
    tp2: t2 ? { price: t2.price, label: t2.label } : undefined,
    rr1,
    metrics: [
      `Снятие ${sw.tf} ${new Date(sw.candle.timestamp).toISOString().slice(5, 16).replace("T", " ")} UTC`,
      `Тренд 1D/4H ${trendName(t1d)}`,
      `ATR 4H / медиана ${(atr4 / atrMed).toFixed(2)}x`,
      `Funding ${(f * 100).toFixed(4)}%`,
      `Оборот BingX $${(ticker.quoteVolume / 1e6).toFixed(1)}M`,
    ],
    flags,
    sources: `свечи ${input.candleSource}, BTC 4H, funding BingX`,
    sortKey: rr1,
  };
  return { symbol: sym, passed: true, card };
}
