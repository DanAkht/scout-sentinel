/**
 * market-data.ts — чтение публичных рыночных данных (ТЗ 1.2, п. 4). Только GET, без ключей.
 *  - BingX: тикеры (оборот, bid/ask), funding, текущий OI, резервные свечи.
 *  - Binance Futures: свечи и история OI, цены для сверки с BingX.
 */
import type { SentinelConfig } from "./config.js";
import { fetchBinanceCandles, SymbolNotOnBinanceError, toBinanceSymbol, type KlineInterval } from "./binance-adapter.js";
import { OpenInterestTracker } from "./oi-tracker.js";
import type { Candle } from "./indicators.js";
import type { MarketTicker } from "./universe.js";

export interface CandleResult {
  candles: Candle[];
  source: "Binance" | "BingX";
}

export interface OiResult {
  deltaPct?: number | undefined;
  source?: string | undefined;
}

export class MarketData {
  readonly oiTracker: OpenInterestTracker;

  constructor(
    private readonly cfg: SentinelConfig,
    private readonly fetchFn: typeof fetch = fetch,
    oiTracker?: OpenInterestTracker
  ) {
    this.oiTracker = oiTracker ?? new OpenInterestTracker({ defaultWindowMs: cfg.oiWindowHours * 3_600_000 });
  }

  private async getJson(url: string): Promise<unknown> {
    const res = await this.fetchFn(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split("?")[0]}`);
    return res.json();
  }

  async fetchTickers(): Promise<MarketTicker[]> {
    const json = (await this.getJson(`${this.cfg.bingxBaseUrl}/openApi/swap/v2/quote/ticker`)) as {
      code: number; msg?: string; data?: Record<string, unknown>[];
    };
    if (json.code !== 0 || !Array.isArray(json.data)) throw new Error(`BingX ticker code ${json.code}: ${json.msg ?? ""}`);
    return json.data.map((t) => ({
      symbol: String(t.symbol ?? "").toUpperCase(),
      lastPrice: Number(t.lastPrice),
      quoteVolume: Number(t.quoteVolume),
      priceChangePercent: Number(t.priceChangePercent),
      bidPrice: Number(t.bidPrice),
      askPrice: Number(t.askPrice),
    }));
  }

  /** Funding по всем парам одним запросом (доли: 0.0001 = 0.01%). */
  async fetchFundingMap(): Promise<Map<string, number>> {
    const json = (await this.getJson(`${this.cfg.bingxBaseUrl}/openApi/swap/v2/quote/premiumIndex`)) as {
      code: number; data?: unknown;
    };
    const map = new Map<string, number>();
    if (json.code !== 0) return map;
    const rows = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
    for (const r of rows as Record<string, unknown>[]) {
      const s = String(r.symbol ?? "").toUpperCase();
      const v = parseFloat(String(r.lastFundingRate ?? ""));
      if (s && Number.isFinite(v)) map.set(s, v);
    }
    return map;
  }

  /** Цены Binance Futures для сверки (одним запросом). */
  async fetchBinancePrices(): Promise<Map<string, number>> {
    const data = (await this.getJson(`${this.cfg.binanceBaseUrl}/fapi/v1/ticker/price`)) as Array<{ symbol: string; price: string }>;
    const map = new Map<string, number>();
    if (Array.isArray(data)) for (const r of data) map.set(r.symbol, Number(r.price));
    return map;
  }

  async fetchBingxKlines(symbol: string, interval: string, limit: number, startTime?: number): Promise<Candle[]> {
    const url = new URL(`${this.cfg.bingxBaseUrl}/openApi/swap/v3/quote/klines`);
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("limit", String(limit));
    if (startTime !== undefined) url.searchParams.set("startTime", String(startTime));
    const json = (await this.getJson(url.toString())) as { code: number; msg?: string; data?: Record<string, unknown>[] };
    if (json.code !== 0 || !Array.isArray(json.data)) throw new Error(`BingX klines code ${json.code}: ${json.msg ?? ""}`);
    return json.data
      .map((k) => ({
        timestamp: Number(k.time),
        open: Number(k.open),
        high: Number(k.high),
        low: Number(k.low),
        close: Number(k.close),
        volume: Number(k.volume),
      }))
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  /** Свечи: Binance Futures, если пара там есть, иначе BingX. */
  async candles(symbol: string, interval: KlineInterval, limit: number, now: number): Promise<CandleResult> {
    try {
      const candles = await fetchBinanceCandles(symbol, interval, {
        limit, now, baseUrl: this.cfg.binanceBaseUrl, fetchFn: this.fetchFn,
      });
      return { candles, source: "Binance" };
    } catch (err) {
      if (!(err instanceof SymbolNotOnBinanceError)) throw err;
      return { candles: await this.fetchBingxKlines(symbol, interval, limit), source: "BingX" };
    }
  }

  /** Свечи 5m начиная с startTime (для журнала). */
  async candles5mSince(symbol: string, startTime: number, limit: number): Promise<CandleResult> {
    const bin = toBinanceSymbol(symbol);
    if (bin) {
      const res = await this.fetchFn(
        `${this.cfg.binanceBaseUrl}/fapi/v1/klines?symbol=${bin}&interval=5m&startTime=${startTime}&limit=${limit}`
      );
      if (res.ok) {
        const data = (await res.json()) as unknown[][];
        return {
          source: "Binance",
          candles: data.map((k) => ({
            timestamp: Number(k[0]), open: Number(k[1]), high: Number(k[2]),
            low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]),
          })),
        };
      }
    }
    return { source: "BingX", candles: await this.fetchBingxKlines(symbol, "5m", Math.min(limit, 1440), startTime) };
  }

  /**
   * ΔOI за окно OI_WINDOW_HOURS: история Binance (1h). Если пары на Binance нет —
   * трекер снимков BingX OI; он даёт значение только когда история покрывает всё окно
   * (в режиме loop). Иначе undefined → «нет данных OI».
   */
  async deltaOi(symbol: string, now: number): Promise<OiResult> {
    const windowH = this.cfg.oiWindowHours;
    const bin = toBinanceSymbol(symbol);
    if (bin) {
      try {
        const res = await this.fetchFn(
          `${this.cfg.binanceBaseUrl}/futures/data/openInterestHist?symbol=${bin}&period=1h&limit=${windowH + 1}`
        );
        if (res.ok) {
          const rows = (await res.json()) as Array<{ sumOpenInterest: string; timestamp: number }>;
          if (Array.isArray(rows) && rows.length >= windowH + 1) {
            const first = Number(rows[0]!.sumOpenInterest);
            const last = Number(rows[rows.length - 1]!.sumOpenInterest);
            if (first > 0 && Number.isFinite(last)) {
              return { deltaPct: Number((((last - first) / first) * 100).toFixed(2)), source: "OI Binance" };
            }
          }
        }
      } catch {
        /* падаем на BingX */
      }
    }
    // BingX: текущий OI в трекер
    try {
      const json = (await this.getJson(
        `${this.cfg.bingxBaseUrl}/openApi/swap/v2/quote/openInterest?symbol=${encodeURIComponent(symbol)}`
      )) as { code: number; data?: { openInterest?: string | number } };
      const oi = Number(json.data?.openInterest);
      if (json.code === 0 && Number.isFinite(oi) && oi > 0) this.oiTracker.record(symbol, oi, now);
    } catch {
      /* нет данных */
    }
    const windowMs = windowH * 3_600_000;
    const hist = this.oiTracker.getHistory(symbol);
    if (hist.length >= 2 && hist[0]!.timestamp <= now - windowMs) {
      return { deltaPct: this.oiTracker.calculateDelta(symbol, windowMs, now), source: "OI BingX (трекер)" };
    }
    return { deltaPct: undefined, source: undefined };
  }
}

/** Пакетная обработка с ограничением параллельности и паузой между пачками. */
export async function mapThrottled<T, R>(
  items: readonly T[],
  concurrency: number,
  delayMs: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = [];
  const size = Math.max(1, concurrency);
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size);
    out.push(...(await Promise.all(batch.map(fn))));
    if (delayMs > 0 && i + size < items.length) await new Promise((r) => setTimeout(r, delayMs));
  }
  return out;
}
