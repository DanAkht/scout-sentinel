/**
 * sentinel-runner.ts
 * 
 * Автономный оркестратор Scout Sentinel:
 * - Скрининг пар BingX + ядро (SUI, SEI, TIA)
 * - Пакетное получение ставок фандинга (Funding Rate) через /premiumIndex
 * - Сбор и трекинг открытого интереса (Open Interest) с расчетом ΔOI через OpenInterestTracker
 * - Свечи 1D/1H через Binance Futures (с фолбэком на BingX)
 * - Оценка сетапов через Accumulation Breakout Radar (с Veto по OI, Funding, фитилю, CVD)
 * - Дедупликация и отправка карточек в Telegram
 * - Rate limiting, Circuit Breaker и graceful shutdown
 */

import {
  evaluateAccumulationRadar,
  type AccumulationRadarResult,
  type Candle,
} from "./accumulation-radar.js";
import { OpenInterestTracker } from "./oi-tracker.js";
import {
  fetchBinanceCandles,
  SymbolNotOnBinanceError,
} from "./binance-adapter.js";

/* ========================================================================== */
/* Типы данных и конфигурация                                                 */
/* ========================================================================== */

export interface ScreenerItem {
  symbol: string;
  lastPrice: number;
  volume24h: number;
  priceChangePercent: number;
  highPrice: number;
  lowPrice: number;
}

export interface RunnerConfig {
  bingxBaseUrl: string;
  binanceBaseUrl: string;
  telegramChatId: string;
  telegramEnabled: boolean;
  telegramBotToken?: string | undefined;
  lovableApiKey?: string | undefined;
  telegramApiKey?: string | undefined;
  gatewayUrl: string;

  scanIntervalSec: number;
  coreSymbols: string[];
  maxPoolSize: number;
  blacklist: string[];

  oiWindowHours: number;
  concurrency: number;
  delayBetweenBatchesMs: number;
  circuitBreakerThreshold: number;
  rateLimitCooldownSec: number;
  heartbeatEveryCycles: number;
  cardDedupeTtlHours: number;
}

export interface CycleReport {
  cycle: number;
  poolSymbols: string[];
  fundingRates: Record<string, number>;
  deltaOiMap: Record<string, number | undefined>;
  radarResults: AccumulationRadarResult[];
  cardsSent: string[];
  vetoCount: number;
  durationMs: number;
}

export function loadConfigFromEnv(): RunnerConfig {
  const env = process.env;

  const coreSymbols = (env.CORE_SYMBOLS ?? "SUI-USDT,SEI-USDT,TIA-USDT")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const blacklist = (env.BLACKLIST ?? "USDC,FDUSD,XAUT,EUR,BTC,ETH")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  return {
    bingxBaseUrl: env.BINGX_BASE_URL ?? "https://open-api.bingx.com",
    binanceBaseUrl: env.BINANCE_BASE_URL ?? "https://fapi.binance.com",
    telegramChatId: env.TELEGRAM_CHAT_ID ?? "",
    telegramEnabled: env.TELEGRAM_ENABLED !== "false",
    telegramBotToken: env.TELEGRAM_BOT_TOKEN,
    lovableApiKey: env.LOVABLE_API_KEY,
    telegramApiKey: env.TELEGRAM_API_KEY,
    gatewayUrl: env.GATEWAY_URL ?? "https://connector-gateway.lovable.dev/telegram",

    scanIntervalSec: Number(env.SCAN_INTERVAL_SEC ?? 300),
    coreSymbols,
    maxPoolSize: Number(env.MAX_POOL_SIZE ?? 15),
    blacklist,

    oiWindowHours: Number(env.OI_WINDOW_HOURS ?? 4),
    concurrency: Number(env.THROTTLE_CONCURRENCY ?? 3),
    delayBetweenBatchesMs: Number(env.THROTTLE_DELAY_MS ?? 250),
    circuitBreakerThreshold: Number(env.CIRCUIT_BREAKER_FAILURES ?? 3),
    rateLimitCooldownSec: Number(env.RATE_LIMIT_COOLDOWN_SEC ?? 60),
    heartbeatEveryCycles: Number(env.HEARTBEAT_EVERY_CYCLES ?? 12),
    cardDedupeTtlHours: Number(env.CARD_DEDUPE_TTL_HOURS ?? 4),
  };
}

/* ========================================================================== */
/* Клиент Telegram                                                            */
/* ========================================================================== */

export class TelegramNotifier {
  constructor(
    private readonly config: RunnerConfig,
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  async sendMessage(text: string, parseMode: "HTML" | "Markdown" = "HTML"): Promise<boolean> {
    if (!this.config.telegramEnabled || !this.config.telegramChatId) {
      console.log(`[TG Disabled / No ChatID] ${text.slice(0, 80)}...`);
      return false;
    }

    try {
      let url = "";
      const headers: Record<string, string> = { "Content-Type": "application/json" };

      if (this.config.telegramBotToken) {
        url = `https://api.telegram.org/bot${this.config.telegramBotToken}/sendMessage`;
      } else if (this.config.lovableApiKey && this.config.telegramApiKey) {
        url = `${this.config.gatewayUrl}/sendMessage`;
        headers["Authorization"] = `Bearer ${this.config.lovableApiKey}`;
        headers["X-Connection-Api-Key"] = this.config.telegramApiKey;
      } else {
        console.warn("[TelegramNotifier] Нет bot token или шлюзовых ключей. Карточка:\n" + text);
        return false;
      }

      const res = await this.fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          chat_id: this.config.telegramChatId,
          text,
          parse_mode: parseMode,
          disable_web_page_preview: true,
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        console.error(`[TelegramNotifier] Ошибка HTTP ${res.status}: ${errText}`);
        return false;
      }

      return true;
    } catch (e) {
      console.error(`[TelegramNotifier] Сбой сети: ${(e as Error).message}`);
      return false;
    }
  }
}

/* ========================================================================== */
/* BingX HTTP Клиент                                                          */
/* ========================================================================== */

export class BingxHttpClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  /**
   * Запрос тикеров BingX для скрининга
   */
  async fetchScreener(): Promise<ScreenerItem[]> {
    const url = `${this.baseUrl}/openApi/swap/v2/quote/ticker`;
    const res = await this.fetchFn(url);
    if (!res.ok) {
      throw new Error(`BingX Screener HTTP ${res.status}: ${await res.text()}`);
    }

    const json = (await res.json()) as { code: number; msg?: string; data?: unknown[] };
    if (json.code !== 0 || !Array.isArray(json.data)) {
      throw new Error(`BingX Screener API error ${json.code}: ${json.msg ?? "unknown"}`);
    }

    return (json.data as Record<string, unknown>[]).map((item) => ({
      symbol: String(item.symbol ?? ""),
      lastPrice: Number(item.lastPrice ?? 0),
      volume24h: Number(item.volume ?? 0),
      priceChangePercent: Number(item.priceChangePercent ?? 0),
      highPrice: Number(item.highPrice ?? 0),
      lowPrice: Number(item.lowPrice ?? 0),
    }));
  }

  /**
   * Пакетный запрос ставок финансирования (Funding Rate) по всем парам в 1 вызов
   */
  async fetchAllFundingRates(): Promise<Map<string, number>> {
    const url = `${this.baseUrl}/openApi/swap/v2/quote/premiumIndex`;
    const res = await this.fetchFn(url);
    if (!res.ok) {
      throw new Error(`BingX Funding Rates HTTP ${res.status}: ${await res.text()}`);
    }

    const json = (await res.json()) as { code: number; msg?: string; data?: unknown };
    if (json.code !== 0) {
      throw new Error(`BingX Funding API error ${json.code}: ${json.msg ?? "unknown"}`);
    }

    const map = new Map<string, number>();

    if (Array.isArray(json.data)) {
      for (const item of json.data as Record<string, unknown>[]) {
        const symbol = String(item.symbol ?? "").trim().toUpperCase();
        const rate = parseFloat(String(item.lastFundingRate ?? "0"));
        if (symbol && Number.isFinite(rate)) {
          map.set(symbol, rate);
        }
      }
    } else if (json.data && typeof json.data === "object") {
      const item = json.data as Record<string, unknown>;
      const symbol = String(item.symbol ?? "").trim().toUpperCase();
      const rate = parseFloat(String(item.lastFundingRate ?? "0"));
      if (symbol && Number.isFinite(rate)) {
        map.set(symbol, rate);
      }
    }

    return map;
  }

  /**
   * Точечный запрос ставки финансирования по конкретному символу
   */
  async fetchFundingRate(symbol: string): Promise<number | undefined> {
    const url = `${this.baseUrl}/openApi/swap/v2/quote/premiumIndex?symbol=${encodeURIComponent(symbol)}`;
    try {
      const res = await this.fetchFn(url);
      if (!res.ok) return undefined;
      const json = (await res.json()) as { code: number; data?: Record<string, unknown> };
      if (json.code === 0 && json.data) {
        const rate = parseFloat(String(json.data.lastFundingRate ?? "0"));
        return Number.isFinite(rate) ? rate : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Запрос текущего открытого интереса (Open Interest) по символу
   */
  async fetchOpenInterest(symbol: string): Promise<number | undefined> {
    const url = `${this.baseUrl}/openApi/swap/v2/quote/openInterest?symbol=${encodeURIComponent(symbol)}`;
    try {
      const res = await this.fetchFn(url);
      if (!res.ok) return undefined;
      const json = (await res.json()) as {
        code: number;
        data?: { openInterest?: string | number; symbol?: string; time?: number };
      };

      if (json.code === 0 && json.data?.openInterest !== undefined) {
        const oi = typeof json.data.openInterest === "number"
          ? json.data.openInterest
          : parseFloat(String(json.data.openInterest));
        return Number.isFinite(oi) ? oi : undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Запрос свечей с BingX (резервный источник)
   */
  async fetchBingxKlines(symbol: string, interval: string, limit: number): Promise<Candle[]> {
    const url = new URL(`${this.baseUrl}/openApi/swap/v3/quote/klines`);
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("limit", String(limit));

    const res = await this.fetchFn(url.toString());
    if (!res.ok) {
      throw new Error(`BingX Klines HTTP ${res.status}: ${await res.text()}`);
    }

    const json = (await res.json()) as { code: number; msg?: string; data?: unknown[] };
    if (json.code !== 0 || !Array.isArray(json.data)) {
      throw new Error(`BingX Klines code ${json.code}: ${json.msg ?? "unknown"}`);
    }

    return (json.data as Record<string, unknown>[]).map((k) => ({
      timestamp: Number(k.time ?? 0),
      open: Number(k.open ?? 0),
      high: Number(k.high ?? 0),
      low: Number(k.low ?? 0),
      close: Number(k.close ?? 0),
      volume: Number(k.volume ?? 0),
    }));
  }
}

/* ========================================================================== */
/* Главный диспетчер SentinelRunner                                           */
/* ========================================================================== */

export class SentinelRunner {
  private isRunning = false;
  private cycleCount = 0;
  private consecutiveFailures = 0;

  readonly telegram: TelegramNotifier;
  readonly bingx: BingxHttpClient;
  readonly oiTracker: OpenInterestTracker;
  private readonly fetchFn: typeof fetch;

  private readonly sentCardsCache = new Map<string, number>();

  constructor(
    readonly config: RunnerConfig,
    customFetch?: typeof fetch
  ) {
    const f = customFetch ?? fetch;
    this.fetchFn = f;
    this.telegram = new TelegramNotifier(config, f);
    this.bingx = new BingxHttpClient(config.bingxBaseUrl, f);
    this.oiTracker = new OpenInterestTracker({
      defaultWindowMs: config.oiWindowHours * 60 * 60 * 1000,
    });
  }

  /**
   * Сформировать динамический пул монет: Core-монеты + лидеры активности
   */
  buildCandidatePool(tickers: ScreenerItem[]): string[] {
    const pool = new Set<string>();

    // 1. Добавляем Core монеты
    for (const sym of this.config.coreSymbols) {
      pool.add(sym.toUpperCase());
    }

    // 2. Фильтруем тикеры BingX
    const candidates = tickers.filter((t) => {
      const sym = t.symbol.toUpperCase();
      if (!sym.endsWith("-USDT")) return false;
      const base = sym.replace("-USDT", "");
      if (this.config.blacklist.includes(base)) return false;
      return t.volume24h > 0 && t.lastPrice > 0;
    });

    // 3. Сортируем по 24h объему
    candidates.sort((a, b) => b.volume24h - a.volume24h);

    for (const c of candidates) {
      if (pool.size >= this.config.maxPoolSize) break;
      pool.add(c.symbol.toUpperCase());
    }

    return Array.from(pool);
  }

  /**
   * Запуск одного цикла сканирования
   */
  async runSingleCycle(now: number = Date.now()): Promise<CycleReport> {
    const startTime = Date.now();
    this.cycleCount++;

    // 1. Получаем тикеры для скрининга
    const tickers = await this.bingx.fetchScreener();
    const tickerPriceMap = new Map<string, number>();
    for (const t of tickers) {
      tickerPriceMap.set(t.symbol.toUpperCase(), t.lastPrice);
    }

    // 2. Формируем пул монет
    const poolSymbols = this.buildCandidatePool(tickers);

    // 3. Пакетно получаем фандинг для всего рынка
    let fundingMap = new Map<string, number>();
    try {
      fundingMap = await this.bingx.fetchAllFundingRates();
    } catch (e) {
      console.warn(`[SentinelRunner] Ошибка пакетного фандинга: ${(e as Error).message}. Продолжаем цикл.`);
    }

    // 4. Опрашиваем Open Interest для пула и рассчитываем ΔOI
    const oiWindowMs = this.config.oiWindowHours * 60 * 60 * 1000;
    const deltaOiMap: Record<string, number | undefined> = {};
    const fundingRatesRecord: Record<string, number> = {};

    for (const symbol of poolSymbols) {
      // Фандинг
      let funding = fundingMap.get(symbol);
      if (funding === undefined) {
        funding = await this.bingx.fetchFundingRate(symbol);
      }
      if (funding !== undefined) {
        fundingRatesRecord[symbol] = funding;
      }

      // Open Interest
      const oi = await this.bingx.fetchOpenInterest(symbol);
      if (oi !== undefined) {
        this.oiTracker.record(symbol, oi, now);
      }

      const deltaOi = this.oiTracker.calculateDelta(symbol, oiWindowMs, now);
      deltaOiMap[symbol] = deltaOi;
    }

    // 5. Оценка сетапов через Accumulation Radar
    const radarResults: AccumulationRadarResult[] = [];
    const cardsSent: string[] = [];
    let vetoCount = 0;

    for (const symbol of poolSymbols) {
      const currentPrice = tickerPriceMap.get(symbol);
      if (!currentPrice || currentPrice <= 0) continue;

      let candles1d: Candle[] = [];
      let candles1h: Candle[] = [];

      try {
        // Пробуем Binance Futures для чистых качественных свечей
        candles1d = await fetchBinanceCandles(symbol, "1d", {
          limit: 30,
          baseUrl: this.config.binanceBaseUrl,
          now,
          fetchFn: this.fetchFn,
        });
        candles1h = await fetchBinanceCandles(symbol, "1h", {
          limit: 48,
          baseUrl: this.config.binanceBaseUrl,
          now,
          fetchFn: this.fetchFn,
        });
      } catch (err) {
        if (err instanceof SymbolNotOnBinanceError) {
          // Если монеты нет на Binance Futures, используем BingX как фолбэк
          try {
            candles1d = await this.bingx.fetchBingxKlines(symbol, "1d", 30);
            candles1h = await this.bingx.fetchBingxKlines(symbol, "1h", 48);
          } catch {
            continue;
          }
        } else {
          continue;
        }
      }

      if (candles1d.length < 10 || candles1h.length < 21) {
        continue;
      }

      const evalResult = evaluateAccumulationRadar({
        symbol,
        currentPrice,
        candles1h,
        candles1d,
        deltaOiPercent: deltaOiMap[symbol],
        fundingRate: fundingRatesRecord[symbol],
        now,
      });

      radarResults.push(evalResult);

      if (evalResult.passed && evalResult.telegramCard) {
        const sent = await this.dispatchRadarCard(evalResult, now);
        if (sent) {
          cardsSent.push(symbol);
        }
      } else {
        vetoCount++;
        if (evalResult.vetoReason) {
          console.log(`[VETO] ${symbol}: ${evalResult.vetoReason} (${evalResult.vetoDetail ?? ""})`);
        }
      }
    }

    this.cleanupDedupeCache(now);

    return {
      cycle: this.cycleCount,
      poolSymbols,
      fundingRates: fundingRatesRecord,
      deltaOiMap,
      radarResults,
      cardsSent,
      vetoCount,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Отправка карточки сетапа с дедупликацией
   */
  async dispatchRadarCard(result: AccumulationRadarResult, now: number = Date.now()): Promise<boolean> {
    if (!result.telegramCard) return false;

    const dedupeKey = `${result.symbol}:ACCUMULATION:${result.rating ?? "A"}`;
    const lastSent = this.sentCardsCache.get(dedupeKey);
    const ttlMs = this.config.cardDedupeTtlHours * 60 * 60 * 1000;

    if (lastSent && now - lastSent < ttlMs) {
      console.log(`[Dedupe] Пропуск карточки ${result.symbol} (уже отправлялась менее ${this.config.cardDedupeTtlHours}ч назад)`);
      return false;
    }

    const ok = await this.telegram.sendMessage(result.telegramCard);
    if (ok) {
      this.sentCardsCache.set(dedupeKey, now);
      console.log(`[Telegram Sent] Карточка сетапа ${result.symbol} (рейтинг ${result.rating}) успешно отправлена`);
    }
    return ok;
  }

  private cleanupDedupeCache(now: number): void {
    const ttlMs = this.config.cardDedupeTtlHours * 60 * 60 * 1000;
    for (const [key, timestamp] of this.sentCardsCache.entries()) {
      if (now - timestamp > ttlMs) {
        this.sentCardsCache.delete(key);
      }
    }
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    console.log("==================================================");
    console.log("  SCOUT SENTINEL RUNNER ЗАПУЩЕН                   ");
    console.log("==================================================");
    console.log(`Ядро: ${this.config.coreSymbols.join(", ")}`);
    console.log(`Лимит пула: ${this.config.maxPoolSize}`);
    console.log(`Интервал цикла: ${this.config.scanIntervalSec}с`);
    console.log(`Окно ΔOI: ${this.config.oiWindowHours}ч`);
    console.log(`Telegram: ${this.config.telegramEnabled ? "ВКЛ" : "ВЫКЛ"}`);

    await this.telegram.sendMessage(
      `🚀 <b>SCOUT SENTINEL | Сканер запущен</b>\n\n` +
      `• Ядро: <code>${this.config.coreSymbols.join(", ")}</code>\n` +
      `• Лимит пула: ${this.config.maxPoolSize} монет\n` +
      `• Окно ΔOI: ${this.config.oiWindowHours}ч\n` +
      `• Режим: Accumulation & Upside Radar`
    );

    this.setupSignalHandlers();

    while (this.isRunning) {
      const cycleStart = Date.now();

      try {
        console.log(`\n--- Цикл #${this.cycleCount + 1} [${new Date().toISOString()}] ---`);
        const report = await this.runSingleCycle();
        this.consecutiveFailures = 0;

        console.log(
          `[CycleReport] Пул: ${report.poolSymbols.length} | Карточек: ${report.cardsSent.length} | ` +
          `Veto: ${report.vetoCount} | Длительность: ${report.durationMs}мс`
        );

        if (this.cycleCount % this.config.heartbeatEveryCycles === 0) {
          await this.telegram.sendMessage(
            `💓 <b>SCOUT SENTINEL | Heartbeat #${this.cycleCount}</b>\n\n` +
            `• Пул: ${report.poolSymbols.length} монет\n` +
            `• Сетапов отправлено: ${report.cardsSent.length}\n` +
            `• Статус: OK`
          );
        }
      } catch (err) {
        this.consecutiveFailures++;
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`[SentinelRunner] Ошибка цикла (сбоев подряд: ${this.consecutiveFailures}): ${errMsg}`);

        if (this.consecutiveFailures >= this.config.circuitBreakerThreshold) {
          await this.telegram.sendMessage(
            `⚠️ <b>SCOUT SENTINEL | Circuit Breaker</b>\n\n` +
            `${this.consecutiveFailures} сбоев подряд.\nОшибка: <code>${errMsg}</code>\nЗамедление скана.`
          );
          await this.sleep(60_000);
        }
      }

      if (!this.isRunning) break;

      const elapsed = Date.now() - cycleStart;
      const sleepTime = Math.max(this.config.scanIntervalSec * 1000 - elapsed, 5000);
      await this.sleep(sleepTime);
    }

    console.log("[SentinelRunner] Цикл остановлен.");
  }

  stop(): void {
    this.isRunning = false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (!this.isRunning) {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  private setupSignalHandlers(): void {
    const shutdown = async () => {
      if (!this.isRunning) return;
      console.log("\n[SentinelRunner] Остановка процесса...");
      this.stop();
      await this.telegram.sendMessage("🛑 <b>SCOUT SENTINEL | Сканер остановлен оператором</b>");
      process.exit(0);
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
}

/* ========================================================================== */
/* Точка входа                                                                */
/* ========================================================================== */

if (process.argv[1] && process.argv[1].includes("sentinel-runner")) {
  const config = loadConfigFromEnv();
  const runner = new SentinelRunner(config);
  runner.start().catch((err) => {
    console.error("[Fatal]", err);
    process.exit(1);
  });
}
