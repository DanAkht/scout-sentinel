/**
 * config.ts — конфигурация Scout Sentinel (ТЗ 1.2).
 * Все пороги списков A/B вынесены в env; значения по умолчанию = ТЗ 1.2.
 * Funding задаётся в долях: 0.0001 = 0.01%.
 */

export interface ListAConfig {
  minVolumeUsd: number;      // объём 24ч, USDT
  includeTop: boolean;       // v4.1: A смотрит и топ-N (пересечение с B снимается в брифе)
  thinVolumeUsd: number;     // ниже — флаг «тонкий рынок»
  maxSpreadPct: number;      // %
  minAgeDays: number;        // торгуется не меньше N дней (закрытые 1D)
  baseMinDays: number;
  baseMaxDays: number;
  baseMaxWidthPct: number;
  minRvol1h: number;         // RVOL последней закрытой 1H к SMA20
  vol24Mult: number;         // объём 24ч к среднему за 7 дней
  fundingMin: number;
  fundingMax: number;        // выше — veto
  maxWickPct: number;        // верхняя тень свечи пробоя, veto
  maxExtensionPct: number;   // цена выше хая базы, veto
  minRR: number;             // R:R до TP1
  maxStopPct: number;        // стоп до инвалидации, % (ТЗ v2.1: 🟢 только при ≤)
  ttlHours: number;
  maxCards: number;
}

export interface ListBConfig {
  minVolumeUsd: number;
  maxSpreadPct: number;
  levelAtrMult: number;        // цена в пределах N ATR(4H) от уровня
  sweepLookbackBars: number;   // снятие ищется в последних N закрытых свечах 4H/1H
  invalidationAtrMult: number; // буфер за экстремумом снятия, ATR(1H)
  atrMedianDays: number;       // медиана ATR(4H) за N дней
  fundingMin: number;
  fundingMax: number;
  minRR: number;
  maxStopPct: number;
  ttlHours: number;
  maxCards: number;
}

export interface BriefConfig {
  hourMsk: number;           // время утреннего брифа, час по Москве (ТЗ v2.1: 07:00)
  watchPerList: number;      // максимум 🟡 на список
  maxWatchFailed: number;    // 🟡 = не пройдено 1..N фильтров
  repeatGapHours: number;    // монета считается «повтором», если прошлое появление было не раньше N ч назад
  maxMessageChars: number;   // разбиение длинного брифа на сообщения Telegram
}

export interface SentinelConfig {
  bingxBaseUrl: string;
  binanceBaseUrl: string;

  telegramEnabled: boolean;
  telegramChatId: string;
  telegramBotToken?: string | undefined;
  lovableApiKey?: string | undefined;
  telegramApiKey?: string | undefined;
  gatewayUrl: string;

  topN: number;                 // граница между списками (как у бота)
  blacklist: string[];          // базовые активы, исключаемые из обоих списков
  oiWindowHours: number;
  priceDivergencePct: number;   // Binance vs BingX, выше — флаг «уровни сверить на BingX»

  listA: ListAConfig;
  listB: ListBConfig;
  brief: BriefConfig;

  journalPath: string;
  scanIntervalSec: number;      // режим loop
  dedupeHours: number;          // повтор той же карточки (монета+список+направление) не чаще, ч
  checkIntervalSec: number;     // режим loop

  concurrency: number;
  delayBetweenBatchesMs: number;
  circuitBreakerThreshold: number;
  heartbeatEveryCycles: number;
}

const DEFAULT_BLACKLIST = "USDT,USDC,FDUSD,TUSD,USDE,DAI,USD1,PYUSD,BUSD,USDD,RLUSD,EUR,XAUT,PAXG,BTC,ETH";

function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`Переменная ${key}="${raw}" должна быть числом`);
  return v;
}

function list(env: NodeJS.ProcessEnv, key: string, def: string): string[] {
  return (env[key] ?? def)
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SentinelConfig {
  return {
    bingxBaseUrl: env.BINGX_BASE_URL ?? "https://open-api.bingx.com",
    binanceBaseUrl: env.BINANCE_BASE_URL ?? "https://fapi.binance.com",

    telegramEnabled: env.TELEGRAM_ENABLED !== "false",
    telegramChatId: env.TELEGRAM_CHAT_ID ?? "",
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || undefined,
    lovableApiKey: env.LOVABLE_API_KEY || undefined,
    telegramApiKey: env.TELEGRAM_API_KEY || undefined,
    gatewayUrl: env.GATEWAY_URL ?? "https://connector-gateway.lovable.dev/telegram",

    topN: num(env, "TOP_N", 30),
    blacklist: list(env, "BLACKLIST", DEFAULT_BLACKLIST),
    oiWindowHours: num(env, "OI_WINDOW_HOURS", 4),
    priceDivergencePct: num(env, "PRICE_DIVERGENCE_PCT", 0.5),

    listA: {
      minVolumeUsd: num(env, "A_MIN_VOLUME_USD", 2_000_000),
      includeTop: env.A_INCLUDE_TOP !== "false",
      thinVolumeUsd: num(env, "A_THIN_VOLUME_USD", 5_000_000),
      maxSpreadPct: num(env, "A_MAX_SPREAD_PCT", 0.15),
      minAgeDays: num(env, "A_MIN_AGE_DAYS", 30),
      baseMinDays: num(env, "A_BASE_MIN_DAYS", 5),
      baseMaxDays: num(env, "A_BASE_MAX_DAYS", 20),
      baseMaxWidthPct: num(env, "A_BASE_MAX_WIDTH_PCT", 22),
      minRvol1h: num(env, "A_MIN_RVOL_1H", 2.5),
      vol24Mult: num(env, "A_VOL24_MULT", 2),
      fundingMin: num(env, "A_FUNDING_MIN", -0.0001),
      fundingMax: num(env, "A_FUNDING_MAX", 0.00035),
      maxWickPct: num(env, "A_MAX_WICK_PCT", 35),
      maxExtensionPct: num(env, "A_MAX_EXTENSION_PCT", 15),
      minRR: num(env, "A_MIN_RR", 2.0),
      maxStopPct: num(env, "A_MAX_STOP_PCT", 8),
      ttlHours: num(env, "A_TTL_HOURS", 72),
      maxCards: num(env, "A_MAX_CARDS", 5),
    },
    listB: {
      minVolumeUsd: num(env, "B_MIN_VOLUME_USD", 10_000_000),
      maxSpreadPct: num(env, "B_MAX_SPREAD_PCT", 0.05),
      levelAtrMult: num(env, "B_LEVEL_ATR_MULT", 1),
      sweepLookbackBars: num(env, "B_SWEEP_LOOKBACK_BARS", 3),
      invalidationAtrMult: num(env, "B_INVALIDATION_ATR_MULT", 0.3),
      atrMedianDays: num(env, "B_ATR_MEDIAN_DAYS", 30),
      fundingMin: num(env, "B_FUNDING_MIN", -0.0002),
      fundingMax: num(env, "B_FUNDING_MAX", 0.0003),
      minRR: num(env, "B_MIN_RR", 2.5),
      maxStopPct: num(env, "B_MAX_STOP_PCT", 8),
      ttlHours: num(env, "B_TTL_HOURS", 48),
      maxCards: num(env, "B_MAX_CARDS", 5),
    },
    brief: {
      hourMsk: num(env, "BRIEF_HOUR_MSK", 7),
      watchPerList: num(env, "BRIEF_WATCH_PER_LIST", 3),
      maxWatchFailed: num(env, "BRIEF_MAX_WATCH_FAILED", 2),
      repeatGapHours: num(env, "BRIEF_REPEAT_GAP_HOURS", 36),
      maxMessageChars: num(env, "BRIEF_MAX_MESSAGE_CHARS", 3800),
    },

    journalPath: env.JOURNAL_PATH ?? "./data/journal.json",
    scanIntervalSec: num(env, "SCAN_INTERVAL_SEC", 300),
    dedupeHours: num(env, "CARD_DEDUPE_TTL_HOURS", 4),
    checkIntervalSec: num(env, "CHECK_INTERVAL_SEC", 3600),

    concurrency: num(env, "THROTTLE_CONCURRENCY", 3),
    delayBetweenBatchesMs: num(env, "THROTTLE_DELAY_MS", 250),
    circuitBreakerThreshold: num(env, "CIRCUIT_BREAKER_FAILURES", 3),
    heartbeatEveryCycles: num(env, "HEARTBEAT_EVERY_CYCLES", 24),
  };
}
