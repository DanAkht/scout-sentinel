export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime?: number;
}

export type KlineInterval = '1d' | '4h' | '1h' | '15m' | '5m';

export class SymbolNotOnBinanceError extends Error {
  constructor(public readonly bingxSymbol: string, public readonly binanceSymbol: string) {
    super(`Symbol ${bingxSymbol} (${binanceSymbol}) not found on Binance Futures`);
    this.name = 'SymbolNotOnBinanceError';
  }
}

export class BinanceApiError extends Error {
  constructor(message: string, public readonly status?: number, public readonly code?: number) {
    super(message);
    this.name = 'BinanceApiError';
  }
}

export function toBinanceSymbol(bingxSymbol: string): string | null {
  if (!bingxSymbol || typeof bingxSymbol !== 'string') return null;
  const trimmed = bingxSymbol.trim().toUpperCase();
  const match = trimmed.match(/^([A-Z0-9]+)-USDT$/);
  if (!match) return null;
  return `${match[1]}USDT`;
}

export function parseBinanceKline(raw: unknown[]): Candle | null {
  if (!Array.isArray(raw) || raw.length < 7) return null;

  const timestamp = Number(raw[0]);
  const open = Number(raw[1]);
  const high = Number(raw[2]);
  const low = Number(raw[3]);
  const close = Number(raw[4]);
  const volume = Number(raw[5]);
  const closeTime = Number(raw[6]);

  if (
    !Number.isFinite(timestamp) ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    !Number.isFinite(volume) ||
    !Number.isFinite(closeTime)
  ) {
    return null;
  }

  return {
    timestamp,
    open,
    high,
    low,
    close,
    volume,
    closeTime,
  };
}

export interface FetchCandlesOptions {
  limit?: number;
  now?: number;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

export async function fetchBinanceCandles(
  bingxSymbol: string,
  interval: KlineInterval,
  options: FetchCandlesOptions = {}
): Promise<Candle[]> {
  const binanceSymbol = toBinanceSymbol(bingxSymbol);
  if (!binanceSymbol) {
    throw new BinanceApiError(`Invalid BingX symbol format: ${bingxSymbol}`);
  }

  const limit = options.limit ?? 100;
  const baseUrl = options.baseUrl ?? 'https://fapi.binance.com';
  const customFetch = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now();

  const url = `${baseUrl}/fapi/v1/klines?symbol=${binanceSymbol}&interval=${interval}&limit=${limit}`;

  let res: Response;
  try {
    res = await customFetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; ScoutSentinel/1.0)',
      },
    });
  } catch (err) {
    throw new BinanceApiError(`Network error fetching Binance klines: ${(err as Error).message}`);
  }

  if (res.status === 400) {
    let errJson: any;
    try {
      errJson = await res.json();
    } catch {
      errJson = {};
    }
    if (errJson?.code === -1121) {
      throw new SymbolNotOnBinanceError(bingxSymbol, binanceSymbol);
    }
    throw new BinanceApiError(errJson?.msg || `Binance HTTP 400 Bad Request`, 400, errJson?.code);
  }

  if (res.status === 429) {
    throw new BinanceApiError(`Binance rate limit hit (HTTP 429)`, 429);
  }

  if (!res.ok) {
    throw new BinanceApiError(`Binance HTTP error: ${res.status} ${res.statusText}`, res.status);
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    throw new BinanceApiError(`Failed to parse Binance JSON response: ${(err as Error).message}`);
  }

  if (!Array.isArray(data)) {
    throw new BinanceApiError(`Unexpected response format from Binance klines API`);
  }

  const candles: Candle[] = [];
  for (const item of data) {
    const candle = parseBinanceKline(item);
    if (!candle) continue;

    if (candle.closeTime && candle.closeTime > now) {
      continue;
    }

    candles.push(candle);
  }

  candles.sort((a, b) => a.timestamp - b.timestamp);
  return candles;
}
