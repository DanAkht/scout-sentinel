/**
 * sentinel-levels.ts
 * Zero-dependency модуль: уровни ликвидности (триггер / инвалидация / цели) по свечам 1D и 4H.
 *
 * Допущения:
 *  - Свечи могут приходить в любом порядке; дубликаты по timestamp схлопываются (побеждает последняя).
 *  - Формирующаяся (ещё не закрытая) свеча отбрасывается: timestamp + интервал <= now.
 *  - Все проверки "достаточно свечей" выполняются по ЗАКРЫТЫМ свечам.
 */
/* ========================================================================== */
/* Типы                                                                       */
/* ========================================================================== */
export interface Candle {
  timestamp: number; // UTC ms open time
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
export type SetupBias = "LONG" | "SHORT";
export interface SentinelLevelsInput {
  symbol: string;
  currentPrice: number;
  bias: SetupBias;
  dailyCandles: Candle[]; // минимум 14 закрытых 1D
  fourHourCandles: Candle[]; // минимум 20 закрытых 4H (рекомендуется 42+)
  atr4h?: number; // ATR(14) на 4H; если не передан, считается внутри
}
export interface LiquidityLevel {
  price: number;
  label: string;
  type: "TRIGGER" | "INVALIDATION" | "TARGET" | "EQUILIBRIUM";
  distancePercent: number; // от текущей цены, со знаком
  description: string;
}
export interface SentinelCardLevels {
  symbol: string;
  bias: SetupBias;
  currentPrice: number;
  trigger: {
    level: number;
    label: string;
    zoneMin: number;
    zoneMax: number;
    description: string;
  };
  invalidation: {
    level: number;
    rule: string;
  };
  targets: {
    equilibrium: number;
    tp1: LiquidityLevel;
    tp2: LiquidityLevel;
  };
  telegramSnippet: string;
}
export interface SentinelLevelsOptions {
  /** Текущее время в ms (для детерминированных тестов). По умолчанию Date.now(). */
  now?: number;
}
export type ExtremeKind = "low" | "high";
export interface SwingPoint {
  index: number;
  timestamp: number;
  price: number;
}
export interface PreviousDayLevels {
  timestamp: number;
  high: number;
  low: number;
}
/* ========================================================================== */
/* Ошибки                                                                     */
/* ========================================================================== */
export class InsufficientCandlesError extends Error {
  readonly timeframe: string;
  readonly required: number;
  readonly actual: number;
  constructor(timeframe: string, required: number, actual: number) {
    super(`Недостаточно закрытых свечей ${timeframe}: нужно минимум ${required}, получено ${actual}`);
    this.name = "InsufficientCandlesError";
    this.timeframe = timeframe;
    this.required = required;
    this.actual = actual;
    Object.setPrototypeOf(this, InsufficientCandlesError.prototype);
  }
}
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
    Object.setPrototypeOf(this, InvalidInputError.prototype);
  }
}
/** Данные валидны, но подходящего уровня (триггера или цели) в допустимых границах нет. */
export class NoLiquidityLevelError extends Error {
  readonly stage: "trigger" | "target";
  constructor(stage: "trigger" | "target", message: string) {
    super(message);
    this.name = "NoLiquidityLevelError";
    this.stage = stage;
    Object.setPrototypeOf(this, NoLiquidityLevelError.prototype);
  }
}
/* ========================================================================== */
/* Константы                                                                  */
/* ========================================================================== */
const HOUR_MS = 60 * 60 * 1000;
const H4_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const MIN_DAILY = 14;
const MIN_4H = 20;
const ATR_PERIOD = 14;
const FRACTAL_SIDE = 2; // фрактал 2-2
const SWING_LOOKBACK = 30; // свечей 4H для поиска триггеров
const RANGE_CANDLES = 42; // 7 дней * 6 свечей 4H
const DAILY_EXTENDED = 30; // запасная цель по дневному диапазону
const EQ_TOLERANCE = 0.0015; // 0.15%
const MIN_TRIGGER_DISTANCE = 0.003; // 0.3%
const MAX_TRIGGER_DISTANCE = 0.04; // 4.0%
const ZONE_ATR_MULT = 0.25;
const INVALIDATION_ATR_MULT = 0.8;
/* ========================================================================== */
/* Внутренние утилиты                                                         */
/* ========================================================================== */
/** Безопасный доступ по индексу (совместим с noUncheckedIndexedAccess). */
function at<T>(arr: readonly T[], index: number): T {
  const v = arr[index];
  if (v === undefined) throw new RangeError(`Индекс ${index} вне массива длиной ${arr.length}`);
  return v;
}
const extremeOf = (c: Candle, kind: ExtremeKind): number => (kind === "low" ? c.low : c.high);
const signedPercent = (price: number, reference: number): number => ((price - reference) / reference) * 100;
function formatPercent(value: number): string {
  const rounded = value.toFixed(1);
  const num = Number(rounded);
  if (num === 0) return "0.0%";
  return `${num > 0 ? "+" : ""}${rounded}%`;
}
/** Количество знаков после запятой по порядку цены (для BTC 2, для ~1.8 это 4 и т.д.). */
function decimalsFor(price: number): number {
  if (price >= 1000) return 2;
  if (price >= 100) return 3;
  if (price >= 1) return 4;
  if (price >= 0.1) return 5;
  if (price >= 0.01) return 6;
  if (price >= 0.001) return 7;
  return 8;
}
/** Валидирует, дедуплицирует, сортирует по времени и оставляет только ЗАКРЫТЫЕ свечи. */
function prepareCandles(
  raw: readonly Candle[],
  name: string,
  intervalMs: number,
  now: number
): Candle[] {
  if (!Array.isArray(raw)) throw new InvalidInputError(`${name}: ожидался массив свечей`);
  const byTimestamp = new Map<number, Candle>();
  for (let i = 0; i < raw.length; i++) {
    const c = at(raw, i);
    const ok =
      !!c &&
      Number.isFinite(c.timestamp) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.low > 0 &&
      c.low <= c.high;
    if (!ok) throw new InvalidInputError(`${name}[${i}]: некорректная свеча`);
    byTimestamp.set(c.timestamp, c);
  }
  return Array.from(byTimestamp.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .filter((c) => c.timestamp + intervalMs <= now);
}
/** Уровень "снят", если после sinceTimestamp какая-то свеча зашла за него. */
function isSwept(
  candles: readonly Candle[],
  sinceTimestamp: number,
  price: number,
  kind: ExtremeKind
): boolean {
  return candles.some(
    (c) => c.timestamp > sinceTimestamp && (kind === "low" ? c.low < price : c.high > price)
  );
}
/* ========================================================================== */
/* ATR                                                                        */
/* ========================================================================== */
/**
 * Классический ATR по Уайлдеру: первое значение = SMA(TR, period), далее
 * ATR = (prevATR * (period - 1) + TR) / period.
 * Нужно минимум period + 1 свечей.
 */
export function calculateATR(candles: readonly Candle[], period: number = ATR_PERIOD): number {
  if (!Number.isInteger(period) || period < 1) {
    throw new InvalidInputError("ATR: period должен быть целым числом >= 1");
  }
  if (candles.length < period + 1) {
    throw new InsufficientCandlesError("ATR", period + 1, candles.length);
  }
  let sum = 0;
  let atr = 0;
  for (let i = 1; i < candles.length; i++) {
    const cur = at(candles, i);
    const prevClose = at(candles, i - 1).close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    if (i <= period) {
      sum += tr;
      if (i === period) atr = sum / period;
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
  }
  return atr;
}
/* ========================================================================== */
/* Свинг-фракталы и PDH/PDL                                                   */
/* ========================================================================== */
/**
 * Фрактал 2-2: экстремум свечи строго лучше экстремумов двух соседних свечей
 * слева и двух справа. Для "low" - строго ниже, для "high" - строго выше.
 * fromIndex ограничивает индекс центральной свечи (соседи берутся из всего массива).
 */
export function findSwingFractals(
  candles: readonly Candle[],
  kind: ExtremeKind,
  fromIndex: number = 0
): SwingPoint[] {
  const out: SwingPoint[] = [];
  const start = Math.max(FRACTAL_SIDE, fromIndex);
  const end = candles.length - 1 - FRACTAL_SIDE;
  for (let i = start; i <= end; i++) {
    const center = at(candles, i);
    const v = extremeOf(center, kind);
    let isFractal = true;
    for (let k = 1; k <= FRACTAL_SIDE && isFractal; k++) {
      const left = extremeOf(at(candles, i - k), kind);
      const right = extremeOf(at(candles, i + k), kind);
      isFractal = kind === "low" ? left > v && right > v : left < v && right < v;
    }
    if (isFractal) out.push({ index: i, timestamp: center.timestamp, price: v });
  }
  return out;
}
/** High/Low последней ЗАКРЫТОЙ дневной свечи (PDH/PDL). */
export function getPreviousDayLevels(
  dailyCandles: readonly Candle[],
  now: number = Date.now()
): PreviousDayLevels {
  const closed = prepareCandles(dailyCandles, "dailyCandles", DAY_MS, now);
  if (closed.length === 0) throw new InsufficientCandlesError("1D", 1, 0);
  const last = at(closed, closed.length - 1);
  return { timestamp: last.timestamp, high: last.high, low: last.low };
}
/* ========================================================================== */
/* Кандидаты уровней                                                          */
/* ========================================================================== */
interface LevelCandidate {
  price: number;
  label: string;
  description: string;
  /** Приоритет при равной цене: меньше = важнее (EQ < PDL/PDH < swing). */
  rank: number;
}
function collectTriggerCandidates(
  kind: ExtremeKind,
  h4: readonly Candle[],
  prevDay: PreviousDayLevels
): LevelCandidate[] {
  const isLong = kind === "low";
  const candidates: LevelCandidate[] = [];
  // 1) PDL / PDH (если ещё не снят 4H-свечами после закрытия вчерашнего дня)
  const pdPrice = isLong ? prevDay.low : prevDay.high;
  if (!isSwept(h4, prevDay.timestamp + DAY_MS - 1, pdPrice, kind)) {
    candidates.push({
      price: pdPrice,
      label: isLong ? "Previous Day Low (PDL)" : "Previous Day High (PDH)",
      description: isLong
        ? "Лой вчерашнего дня PDL — скопление стопов розницы"
        : "Хай вчерашнего дня PDH — скопление стопов розницы",
      rank: 1,
    });
  }
  // 2) Свинги 4H (фрактал 2-2) в окне последних SWING_LOOKBACK свечей
  const swings = findSwingFractals(h4, kind, Math.max(0, h4.length - SWING_LOOKBACK));
  // 3) Equal Lows / Equal Highs: пара свингов с разницей цен <= 0.15%.
  //    Пара заменяет своих участников: уровень = самый дальний экстремум пары
  //    (стопы лежат за обоими, значит, свип должен пройти за самый дальний).
  const clustered = new Set<number>();
  for (let a = 0; a < swings.length; a++) {
    for (let b = a + 1; b < swings.length; b++) {
      const sa = at(swings, a);
      const sb = at(swings, b);
      const relDiff = Math.abs(sa.price - sb.price) / Math.max(sa.price, sb.price);
      if (relDiff > EQ_TOLERANCE) continue;
      clustered.add(a);
      clustered.add(b);
      const level = isLong ? Math.min(sa.price, sb.price) : Math.max(sa.price, sb.price);
      if (!isSwept(h4, Math.max(sa.timestamp, sb.timestamp), level, kind)) {
        candidates.push({
          price: level,
          label: isLong ? "Equal Lows (EQL)" : "Equal Highs (EQH)",
          description: isLong
            ? "Равные минимумы 4H (двойное дно) — самое плотное скопление стопов розницы"
            : "Равные максимумы 4H (двойная вершина) — самое плотное скопление стопов розницы",
          rank: 0,
        });
      }
    }
  }
  // 4) Одиночные неснятые свинги
  swings.forEach((s, i) => {
    if (clustered.has(i) || isSwept(h4, s.timestamp, s.price, kind)) return;
    candidates.push({
      price: s.price,
      label: isLong ? "4H Swing Low" : "4H Swing High",
      description: isLong
        ? "Свинг-лой 4H (фрактал 2-2) — стопы лонгистов под локальным минимумом"
        : "Свинг-хай 4H (фрактал 2-2) — стопы шортистов над локальным максимумом",
      rank: 2,
    });
  });
  return candidates;
}
function pickByDistance(
  list: readonly LevelCandidate[],
  reference: number,
  mode: "nearest" | "farthest"
): LevelCandidate | undefined {
  let best: LevelCandidate | undefined;
  for (const c of list) {
    if (!best) {
      best = c;
      continue;
    }
    const d = Math.abs(c.price - reference);
    const bd = Math.abs(best.price - reference);
    if (mode === "nearest" ? d < bd : d > bd) best = c;
  }
  return best;
}
interface TargetPlan {
  tp1: LevelCandidate;
  tp2: LevelCandidate;
  equilibrium: number;
}
function planTargets(
  isLong: boolean,
  h4: readonly Candle[],
  daily: readonly Candle[],
  prevDay: PreviousDayLevels,
  current: number
): TargetPlan {
  const targetKind: ExtremeKind = isLong ? "high" : "low";
  const isAhead = (p: number): boolean => (isLong ? p > current : p < current);
  const isBeyond = (p: number, ref: number): boolean => (isLong ? p > ref : p < ref);
  // Диапазон 7 дней (до 42 свечей 4H) и его баланс
  const range = h4.slice(-RANGE_CANDLES);
  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  for (const c of range) {
    if (c.high > rangeHigh) rangeHigh = c.high;
    if (c.low < rangeLow) rangeLow = c.low;
  }
  const equilibrium = (rangeHigh + rangeLow) / 2;
  // Неснятые противоположные свинги 4H впереди цены
  const swingCandidates: LevelCandidate[] = findSwingFractals(
    h4,
    targetKind,
    Math.max(0, h4.length - RANGE_CANDLES)
  )
    .filter((s) => isAhead(s.price) && !isSwept(h4, s.timestamp, s.price, targetKind))
    .map((s) => ({
      price: s.price,
      label: isLong ? "4H Swing High" : "4H Swing Low",
      description: isLong
        ? "Ближайший неснятый 4H Swing High — первая цель после сбора стопов"
        : "Ближайший неснятый 4H Swing Low — первая цель после сбора стопов",
      rank: 0,
    }));
  // PDH/PDL и экстремум 7-дневного диапазона
  const majorCandidates: LevelCandidate[] = [];
  const pdPrice = isLong ? prevDay.high : prevDay.low;
  if (isAhead(pdPrice) && !isSwept(h4, prevDay.timestamp + DAY_MS - 1, pdPrice, targetKind)) {
    majorCandidates.push({
      price: pdPrice,
      label: isLong ? "Previous Day High (PDH)" : "Previous Day Low (PDL)",
      description: isLong
        ? "Хай вчерашнего дня — неснятая ликвидность над рынком"
        : "Лой вчерашнего дня — неснятая ликвидность под рынком",
      rank: 1,
    });
  }
  const rangePrice = isLong ? rangeHigh : rangeLow;
  if (isAhead(rangePrice)) {
    majorCandidates.push({
      price: rangePrice,
      label: isLong ? "7D Range High" : "7D Range Low",
      description: isLong
        ? "Максимум 7-дневного диапазона — главный пул ликвидности над рынком"
        : "Минимум 7-дневного диапазона — главный пул ликвидности под рынком",
      rank: 2,
    });
  }
  // TP1: ближайший неснятый свинг, иначе ближайший из PDH/PDL и границы диапазона
  const tp1 =
    pickByDistance(swingCandidates, current, "nearest") ??
    pickByDistance(majorCandidates, current, "nearest");
  if (!tp1) {
    throw new NoLiquidityLevelError(
      "target",
      `Нет целей ${isLong ? "выше" : "ниже"} текущей цены ${current}: цена вышла за диапазон`
    );
  }
  // TP2: самый дальний из PDH/PDL и границы диапазона, что дальше TP1;
  // иначе экстремум дневного диапазона; иначе совпадает с TP1.
  const tier1 = majorCandidates.filter((c) => isBeyond(c.price, tp1.price));
  const dailyWindow = daily.slice(-DAILY_EXTENDED);
  const dailyPrice = isLong
    ? Math.max(...dailyWindow.map((c) => c.high))
    : Math.min(...dailyWindow.map((c) => c.low));
  const tier2: LevelCandidate[] =
    isAhead(dailyPrice) && isBeyond(dailyPrice, tp1.price)
      ? [
          {
            price: dailyPrice,
            label: `${dailyWindow.length}D ${isLong ? "High" : "Low"}`,
            description: "Экстремум дневного диапазона — расширенная цель",
            rank: 3,
          },
        ]
      : [];
  const tp2: LevelCandidate = pickByDistance(tier1, current, "farthest") ??
    pickByDistance(tier2, current, "farthest") ?? {
      ...tp1,
      description: "Более дальних неснятых целей в данных нет — TP2 совпадает с TP1",
    };
  return { tp1, tp2, equilibrium };
}
/* ========================================================================== */
/* Главная функция                                                            */
/* ========================================================================== */
function buildSnippet(args: {
  currentPrice: number;
  isLong: boolean;
  triggerLevel: number;
  zoneMin: number;
  zoneMax: number;
  triggerDescription: string;
  invalidationLevel: number;
  equilibrium: number;
  tp1: LiquidityLevel;
  tp2: LiquidityLevel;
}): string {
  const dec = decimalsFor(args.currentPrice);
  const f = (n: number): string => n.toFixed(dec);
  const side = args.isLong ? "ниже" : "выше";
  return [
    "📍 Ключевые уровни ликвидности (1D / 4H):",
    `• Пул стопов (Trigger): ${f(args.triggerLevel)} [${f(args.zoneMin)} — ${f(args.zoneMax)}] (${formatPercent(
      signedPercent(args.triggerLevel, args.currentPrice)
    )})`,
    `  (${args.triggerDescription})`,
    `• Инвалидация: ${f(args.invalidationLevel)} (закрытие 4H ${side} уровня отменяет сетап)`,
    `• Баланс диапазона (EQ): ${f(args.equilibrium)}`,
    `• Цели выноса: TP1 ${f(args.tp1.price)} (${formatPercent(args.tp1.distancePercent)}) | TP2 ${f(
      args.tp2.price
    )} (${formatPercent(args.tp2.distancePercent)})`,
  ].join("\n");
}
export function calculateSentinelLevels(
  input: SentinelLevelsInput,
  options: SentinelLevelsOptions = {}
): SentinelCardLevels {
  if (!input || typeof input !== "object") throw new InvalidInputError("input обязателен");
  const current = input.currentPrice;
  if (!Number.isFinite(current) || current <= 0) {
    throw new InvalidInputError("currentPrice должен быть положительным конечным числом");
  }
  if (input.bias !== "LONG" && input.bias !== "SHORT") {
    throw new InvalidInputError(`bias должен быть "LONG" или "SHORT", получено: ${String(input.bias)}`);
  }
  const now = options.now ?? Date.now();
  const daily = prepareCandles(input.dailyCandles, "dailyCandles", DAY_MS, now);
  const h4 = prepareCandles(input.fourHourCandles, "fourHourCandles", H4_MS, now);
  if (daily.length < MIN_DAILY) throw new InsufficientCandlesError("1D", MIN_DAILY, daily.length);
  if (h4.length < MIN_4H) throw new InsufficientCandlesError("4H", MIN_4H, h4.length);
  const atr = input.atr4h ?? calculateATR(h4);
  if (!Number.isFinite(atr) || atr <= 0) {
    throw new InvalidInputError(`ATR(4H) должен быть положительным, получено: ${atr}`);
  }
  const isLong = input.bias === "LONG";
  const kind: ExtremeKind = isLong ? "low" : "high";
  const lastDaily = at(daily, daily.length - 1);
  const prevDay: PreviousDayLevels = {
    timestamp: lastDaily.timestamp,
    high: lastDaily.high,
    low: lastDaily.low,
  };
  // --- Триггер: ближайший уровень в полосе [0.3%; 4.0%] от цены, с нужной стороны ---
  const inBand = collectTriggerCandidates(kind, h4, prevDay)
    .map((c) => ({
      c,
      d: isLong ? (current - c.price) / current : (c.price - current) / current,
    }))
    .filter((x) => x.d >= MIN_TRIGGER_DISTANCE && x.d <= MAX_TRIGGER_DISTANCE)
    .sort((a, b) => a.d - b.d || a.c.rank - b.c.rank);
  const best = inBand[0];
  if (!best) {
    throw new NoLiquidityLevelError(
      "trigger",
      `Нет уровня ликвидности ${isLong ? "ниже" : "выше"} цены ${current} в полосе ` +
        `${MIN_TRIGGER_DISTANCE * 100}%–${MAX_TRIGGER_DISTANCE * 100}%`
    );
  }
  const triggerLevel = best.c.price;
  const zoneMin = isLong ? triggerLevel - ZONE_ATR_MULT * atr : triggerLevel;
  const zoneMax = isLong ? triggerLevel : triggerLevel + ZONE_ATR_MULT * atr;
  // --- Инвалидация ---
  const invalidationLevel = isLong
    ? triggerLevel - INVALIDATION_ATR_MULT * atr
    : triggerLevel + INVALIDATION_ATR_MULT * atr;
  const dec = decimalsFor(current);
  const rule = isLong
    ? `Закрытие 4H свечи ниже ${invalidationLevel.toFixed(dec)} отменяет лонг`
    : `Закрытие 4H свечи выше ${invalidationLevel.toFixed(dec)} отменяет шорт`;
  // --- Цели ---
  const plan = planTargets(isLong, h4, daily, prevDay, current);
  const toTarget = (c: LevelCandidate): LiquidityLevel => ({
    price: c.price,
    label: c.label,
    type: "TARGET",
    distancePercent: signedPercent(c.price, current),
    description: c.description,
  });
  const tp1 = toTarget(plan.tp1);
  const tp2 = toTarget(plan.tp2);
  const telegramSnippet = buildSnippet({
    currentPrice: current,
    isLong,
    triggerLevel,
    zoneMin,
    zoneMax,
    triggerDescription: best.c.description,
    invalidationLevel,
    equilibrium: plan.equilibrium,
    tp1,
    tp2,
  });
  return {
    symbol: input.symbol,
    bias: input.bias,
    currentPrice: current,
    trigger: {
      level: triggerLevel,
      label: best.c.label,
      zoneMin,
      zoneMax,
      description: best.c.description,
    },
    invalidation: { level: invalidationLevel, rule },
    targets: { equilibrium: plan.equilibrium, tp1, tp2 },
    telegramSnippet,
  };
}