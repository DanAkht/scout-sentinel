/**
 * SCOUT SENTINEL — ACCUMULATION & UPSIDE RADAR
 * 
 * Модуль обнаружения монет в фазе завершения накопления и выхода в трендовый импульс.
 * Чистый TypeScript (Zero-Dependency), типизированный и покрытый тестами.
 */

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime?: number | undefined;
}

export type SetupRating = 'A' | 'B' | 'C';

export type VetoReason =
  | 'UPPER_WICK_TOO_LONG'
  | 'OI_DROPPING'
  | 'FUNDING_OVERHEATED'
  | 'SPOT_CVD_NEGATIVE'
  | 'NO_ACCUMULATION_BASE'
  | 'INSUFFICIENT_RVOL'
  | 'INSUFFICIENT_RR';

export interface AccumulationRadarInput {
  symbol: string;
  currentPrice: number;
  candles1h: readonly Candle[];
  candles1d: readonly Candle[];
  candles4h?: readonly Candle[] | undefined;
  deltaOiPercent?: number | undefined;
  fundingRate?: number | undefined;
  spotCvdStatus?: 'positive' | 'neutral' | 'negative' | undefined;
  now?: number | undefined;
}

export interface AccumulationBase {
  durationDays: number;
  high: number;
  low: number;
  rangePercent: number;
  isCompressed: boolean;
}

export interface IgnitionMetrics {
  breakoutCandle: Candle;
  rvol: number;
  upperWickPercent: number;
  deltaOiPercent?: number | undefined;
  fundingRate?: number | undefined;
  spotCvdStatus?: 'positive' | 'neutral' | 'negative' | undefined;
}

export interface UpsideTarget {
  price: number;
  label: string;
  distancePercent: number;
  rewardRisk: number;
  description: string;
}

export interface AccumulationRadarResult {
  passed: boolean;
  vetoReason?: VetoReason | undefined;
  vetoDetail?: string | undefined;
  symbol: string;
  currentPrice: number;
  rating?: SetupRating | undefined;
  base?: AccumulationBase | undefined;
  ignition?: IgnitionMetrics | undefined;
  invalidation?: {
    level: number;
    rule: string;
    riskPercent: number;
  } | undefined;
  pullbackBuyZone?: {
    min: number;
    max: number;
    description: string;
  } | undefined;
  targets?: {
    tp1: UpsideTarget;
    tp2?: UpsideTarget | undefined;
    overallRR: number;
  } | undefined;
  telegramCard?: string | undefined;
}

/* ========================================================================== */
/* Константы и пороговые значения                                              */
/* ========================================================================== */
const MIN_BASE_DAYS = 5;
const MAX_BASE_DAYS = 20;
const MAX_BASE_RANGE_PERCENT = 22.0; // Макс. ширина диапазона базы (22%)
const MIN_RVOL = 2.5;                // Минимальный RVOL для импульса
const MAX_UPPER_WICK_PERCENT = 35.0; // Фитиль >= 35% -> VETO
const MAX_FUNDING_RATE = 0.00035;    // +0.035% -> VETO
const MIN_REWARD_RISK = 2.5;         // Минимальный R:R до TP1

function filterClosed(candles: readonly Candle[], now: number): Candle[] {
  return candles.filter((c) => (c.closeTime !== undefined ? c.closeTime <= now : c.timestamp < now));
}

function decimalsFor(price: number): number {
  if (price >= 1000) return 2;
  if (price >= 10) return 3;
  if (price >= 1) return 4;
  if (price >= 0.01) return 5;
  return 6;
}

function formatPercent(val: number): string {
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

/**
 * Расчет SMA объема за N баров (исключая текущую свечу)
 */
export function calculateVolumeSMA(candles: readonly Candle[], period: number = 20): number {
  if (candles.length < period) return 0;
  const slice = candles.slice(-period);
  const sum = slice.reduce((acc, c) => acc + c.volume, 0);
  return sum / period;
}

/**
 * Проверка базы накопления по закрытым 1D свечам
 */
export function detectAccumulationBase(
  dailyCandles: readonly Candle[],
  minDays: number = MIN_BASE_DAYS,
  maxDays: number = MAX_BASE_DAYS,
  maxRangePercent: number = MAX_BASE_RANGE_PERCENT
): AccumulationBase | null {
  if (dailyCandles.length < minDays) return null;

  // Ищем оптимальное окно консолидации от minDays до maxDays перед последним баром
  let bestBase: AccumulationBase | null = null;

  for (let days = minDays; days <= Math.min(maxDays, dailyCandles.length); days++) {
    const window = dailyCandles.slice(-days);
    const highs = window.map((c) => c.high);
    const lows = window.map((c) => c.low);
    const high = Math.max(...highs);
    const low = Math.min(...lows);

    if (low <= 0) continue;

    const rangePercent = ((high - low) / low) * 100;

    if (rangePercent <= maxRangePercent) {
      bestBase = {
        durationDays: days,
        high,
        low,
        rangePercent,
        isCompressed: rangePercent <= 15.0,
      };
    }
  }

  return bestBase;
}

/**
 * Расчет процента верхней тени свечи
 */
export function calculateUpperWickPercent(c: Candle): number {
  const fullRange = c.high - c.low;
  if (fullRange <= 0) return 0;
  const upperBody = Math.max(c.open, c.close);
  const upperWick = c.high - upperBody;
  return (upperWick / fullRange) * 100;
}

/**
 * Генератор текста карточки Telegram
 */
function buildTelegramCard(res: {
  symbol: string;
  rating: SetupRating;
  currentPrice: number;
  base: AccumulationBase;
  ignition: IgnitionMetrics;
  invalidationLevel: number;
  riskPercent: number;
  pullbackMin: number;
  pullbackMax: number;
  tp1: UpsideTarget;
  tp2?: UpsideTarget | undefined;
  overallRR: number;
}): string {
  const dec = decimalsFor(res.currentPrice);
  const f = (n: number) => n.toFixed(dec);

  const oiStr = res.ignition.deltaOiPercent !== undefined
    ? `${res.ignition.deltaOiPercent >= 0 ? '+' : ''}${res.ignition.deltaOiPercent.toFixed(1)}%`
    : 'N/A';

  const fundingStr = res.ignition.fundingRate !== undefined
    ? `${res.ignition.fundingRate >= 0 ? '+' : ''}${(res.ignition.fundingRate * 100).toFixed(4)}%`
    : 'нейтрален';

  const tp2Str = res.tp2
    ? `• TP2 (${res.tp2.label}): <code>${f(res.tp2.price)}</code> ➔ [${formatPercent(res.tp2.distancePercent)} | ${res.tp2.rewardRisk.toFixed(1)}R]
`
    : '';

  return [
    `🔎 <b>[SCOUT RADAR | ACCUMULATION BREAKOUT]</b>`,
    `Пара: <b>${res.symbol}</b> | Рейтинг сетапа: <b>${res.rating}</b>`,
    `Текущая цена: <code>${f(res.currentPrice)}</code>`,
    ``,
    `📊 <b>Метрики импульса:</b>`,
    `• База накопления: ${res.base.durationDays} дней (коридор ${res.base.rangePercent.toFixed(1)}%)`,
    `• RVOL (1H): <b>${res.ignition.rvol.toFixed(2)}x</b> (порог ≥${MIN_RVOL}x)`,
    `• Динамика OI: <b>${oiStr}</b>`,
    `• Funding Rate: <code>${fundingStr}</code>`,
    `• Форма пробойного бара: тень ${res.ignition.upperWickPercent.toFixed(1)}% (лимит <${MAX_UPPER_WICK_PERCENT}%)`,
    ``,
    `🛡 <b>Veto-фильтры:</b> ПРОЙДЕНЫ (Шортокрыл исключен, фандинг норма)`,
    ``,
    `📐 <b>Структурные уровни:</b>`,
    `• Зона инвалидации (Лой базы): <code>${f(res.invalidationLevel)}</code> (Риск: -${res.riskPercent.toFixed(1)}%)`,
    `• Зона подбора на откате: <code>[${f(res.pullbackMin)} — ${f(res.pullbackMax)}]</code>`,
    ``,
    `🏁 <b>Оценка потенциала роста (Upside Targets):</b>`,
    `• TP1 (${res.tp1.label}): <code>${f(res.tp1.price)}</code> ➔ [${formatPercent(res.tp1.distancePercent)} | ${res.tp1.rewardRisk.toFixed(1)}R]`,
    tp2Str.trimEnd(),
    `• Итоговый потенциал R:R: <b>${res.overallRR.toFixed(1)}R</b>`,
    ``,
    `⚠️ <i>Радарный сетап Scout Sentinel. Вход рекомендуется лимиткой на откате в зону подбора, не маркет-ордером!</i>`,
  ].filter(Boolean).join('\n');
}

/**
 * Главная функция оценки сетапа
 */
export function evaluateAccumulationRadar(
  input: AccumulationRadarInput
): AccumulationRadarResult {
  const now = input.now ?? Date.now();
  const current = input.currentPrice;

  // 1. Фильтрация свечей
  const candles1h = filterClosed(input.candles1h, now);
  const candles1d = filterClosed(input.candles1d, now);

  if (candles1h.length < 21) {
    return {
      passed: false,
      vetoReason: 'INSUFFICIENT_RVOL',
      vetoDetail: `Недостаточно 1H свечей для расчета RVOL (получено ${candles1h.length}, нужно минимум 21)`,
      symbol: input.symbol,
      currentPrice: current,
    };
  }

  // 2. ЭТАП 1: Проверка базы накопления (по дневным свечам до импульса)
  // Исключаем текущий/последний импульсный день при оценке базы
  const baseDaily = candles1d.slice(0, -1);
  const base = detectAccumulationBase(baseDaily);

  if (!base) {
    return {
      passed: false,
      vetoReason: 'NO_ACCUMULATION_BASE',
      vetoDetail: 'Не обнаружен устойчивый коридор консолидации от 5 до 20 дней с шириной <= 22%',
      symbol: input.symbol,
      currentPrice: current,
    };
  }

  // 3. ЭТАП 2: Детектор пробуждения (Ignition) на последней 1H свече
  const breakoutCandle = candles1h[candles1h.length - 1];
  const prior1h = candles1h.slice(0, -1);
  const avgVolume20 = calculateVolumeSMA(prior1h, 20);
  const rvol = avgVolume20 > 0 ? breakoutCandle.volume / avgVolume20 : 0;

  if (rvol < MIN_RVOL) {
    return {
      passed: false,
      vetoReason: 'INSUFFICIENT_RVOL',
      vetoDetail: `RVOL ${rvol.toFixed(2)}x ниже минимального порога ${MIN_RVOL}x`,
      symbol: input.symbol,
      currentPrice: current,
      base,
    };
  }

  // 4. ЭТАП 3: ЖЕСТКИЕ VETO-ФИЛЬТРЫ
  const upperWickPercent = calculateUpperWickPercent(breakoutCandle);

  // Veto 1: Верхняя тень >= 35%
  if (upperWickPercent >= MAX_UPPER_WICK_PERCENT) {
    return {
      passed: false,
      vetoReason: 'UPPER_WICK_TOO_LONG',
      vetoDetail: `Верхняя тень свечи ${upperWickPercent.toFixed(1)}% >= ${MAX_UPPER_WICK_PERCENT}% (признак сброса ликвидности)`,
      symbol: input.symbol,
      currentPrice: current,
      base,
      ignition: { breakoutCandle, rvol, upperWickPercent },
    };
  }

  // Veto 2: Падение OI
  if (input.deltaOiPercent !== undefined && input.deltaOiPercent < 0) {
    return {
      passed: false,
      vetoReason: 'OI_DROPPING',
      vetoDetail: `Отрицательная дельта OI (${input.deltaOiPercent.toFixed(1)}%) — признак шортокрыла, а не набора позиций`,
      symbol: input.symbol,
      currentPrice: current,
      base,
      ignition: { breakoutCandle, rvol, upperWickPercent, deltaOiPercent: input.deltaOiPercent },
    };
  }

  // Veto 3: Перегретый фандинг (> +0.035%)
  if (input.fundingRate !== undefined && input.fundingRate > MAX_FUNDING_RATE) {
    return {
      passed: false,
      vetoReason: 'FUNDING_OVERHEATED',
      vetoDetail: `Фандинг ${(input.fundingRate * 100).toFixed(4)}% превышает лимит ${MAX_FUNDING_RATE * 100}% (перекос лонгов)`,
      symbol: input.symbol,
      currentPrice: current,
      base,
      ignition: { breakoutCandle, rvol, upperWickPercent, fundingRate: input.fundingRate },
    };
  }

  // Veto 4: Spot CVD в глубоком минусе
  if (input.spotCvdStatus === 'negative') {
    return {
      passed: false,
      vetoReason: 'SPOT_CVD_NEGATIVE',
      vetoDetail: 'Спотовый CVD в отрицательной зоне — фьючерсный памп не поддержан спотовыми покупками',
      symbol: input.symbol,
      currentPrice: current,
      base,
      ignition: { breakoutCandle, rvol, upperWickPercent, spotCvdStatus: input.spotCvdStatus },
    };
  }

  // 5. ЭТАП 4: ОЦЕНКА ПОТЕНЦИАЛА (UPSIDE SCORING)
  // Инвалидация: лой базы или лой пробойной свечи
  const invalidationLevel = Math.min(base.low, breakoutCandle.low);
  const riskAmount = current - invalidationLevel;

  if (riskAmount <= 0) {
    return {
      passed: false,
      vetoReason: 'INSUFFICIENT_RR',
      vetoDetail: 'Текущая цена находится ниже уровня инвалидации',
      symbol: input.symbol,
      currentPrice: current,
    };
  }

  const riskPercent = (riskAmount / current) * 100;

  // Зона подбора: между 50% пробойной свечи и верхней границей базы
  const candleMid = (breakoutCandle.low + breakoutCandle.high) / 2;
  const pullbackMin = Math.min(base.high, candleMid);
  const pullbackMax = Math.max(base.high, candleMid);

  // Поиск целей сверху (PWH, EQH или проекция диапазона)
  // 1) Previous Week High (PWH) из дневных свечей (последние 7 дней)
  const last7d = candles1d.slice(-8, -1);
  const pwh = last7d.length > 0 ? Math.max(...last7d.map((c) => c.high)) : base.high * 1.1;

  // 2) Если PWH выше текущей цены — используем как TP1, иначе берем расширение 1.5x высоты базы
  const baseHeight = base.high - base.low;
  const projectedTarget = base.high + baseHeight * 1.5;

  let tp1Price = pwh > current ? pwh : projectedTarget;
  let tp1Label = pwh > current ? 'PWH (Хай прошлой недели)' : '1.5x Base Expansion';

  let tp1DistancePercent = ((tp1Price - current) / current) * 100;
  let tp1RR = (tp1Price - current) / riskAmount;

  // Если до TP1 R:R меньше 2.5R — проверяем более дальнюю цель (30D High)
  if (tp1RR < MIN_REWARD_RISK) {
    const daily30d = candles1d.slice(-30);
    const max30d = Math.max(...daily30d.map((c) => c.high));

    if (max30d > current && (max30d - current) / riskAmount >= MIN_REWARD_RISK) {
      tp1Price = max30d;
      tp1Label = '30D Major Swing High';
      tp1DistancePercent = ((tp1Price - current) / current) * 100;
      tp1RR = (tp1Price - current) / riskAmount;
    }
  }

  // Фильтр минимального R:R >= 2.5R
  if (tp1RR < MIN_REWARD_RISK) {
    return {
      passed: false,
      vetoReason: 'INSUFFICIENT_RR',
      vetoDetail: `Потенциал R:R (${tp1RR.toFixed(2)}R) ниже минимального порога ${MIN_REWARD_RISK}R`,
      symbol: input.symbol,
      currentPrice: current,
      base,
      ignition: {
        breakoutCandle,
        rvol,
        upperWickPercent,
        deltaOiPercent: input.deltaOiPercent,
        fundingRate: input.fundingRate,
        spotCvdStatus: input.spotCvdStatus,
      },
    };
  }

  // TP2: Расширенная цель (2.5x высоты базы над пробоем)
  const tp2Price = base.high + baseHeight * 2.5;
  const tp2: UpsideTarget | undefined = tp2Price > tp1Price
    ? {
        price: tp2Price,
        label: '2.5x Base Target',
        distancePercent: ((tp2Price - current) / current) * 100,
        rewardRisk: (tp2Price - current) / riskAmount,
        description: 'Расширенная цель по выходу из диапазона накопления',
      }
    : undefined;

  const tp1: UpsideTarget = {
    price: tp1Price,
    label: tp1Label,
    distancePercent: tp1DistancePercent,
    rewardRisk: tp1RR,
    description: 'Ближайший неснятый пул ликвидности',
  };

  // Скоринг сетапа
  const rating: SetupRating = tp1RR >= 3.0 && rvol >= 3.0 ? 'A' : 'B';

  const telegramCard = buildTelegramCard({
    symbol: input.symbol,
    rating,
    currentPrice: current,
    base,
    ignition: {
      breakoutCandle,
      rvol,
      upperWickPercent,
      deltaOiPercent: input.deltaOiPercent,
      fundingRate: input.fundingRate,
      spotCvdStatus: input.spotCvdStatus,
    },
    invalidationLevel,
    riskPercent,
    pullbackMin,
    pullbackMax,
    tp1,
    tp2,
    overallRR: tp1RR,
  });

  return {
    passed: true,
    symbol: input.symbol,
    currentPrice: current,
    rating,
    base,
    ignition: {
      breakoutCandle,
      rvol,
      upperWickPercent,
      deltaOiPercent: input.deltaOiPercent,
      fundingRate: input.fundingRate,
      spotCvdStatus: input.spotCvdStatus,
    },
    invalidation: {
      level: invalidationLevel,
      rule: `Уход ниже ${invalidationLevel.toFixed(decimalsFor(current))} отменяет сценарий накопления`,
      riskPercent,
    },
    pullbackBuyZone: {
      min: pullbackMin,
      max: pullbackMax,
      description: 'Зона ретеста пробоя и 50% импульсной свечи',
    },
    targets: {
      tp1,
      tp2,
      overallRR: tp1RR,
    },
    telegramCard,
  };
}
