import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenInterestTracker } from './oi-tracker.js';
import {
  SentinelRunner,
  type RunnerConfig,
  type ScreenerItem,
} from './sentinel-runner.js';
import type { Candle } from './accumulation-radar.js';

/* ========================================================================== */
/* Хелперы для генерации свечей                                                */
/* ========================================================================== */

function generateRealisticCandles(now: number) {
  const HOUR = 3600000;
  const DAY = 86400000;
  const startTime = now - 25 * DAY;

  const daily: Candle[] = [];
  // Дни 0..9: старые свечи с хаем 17.5 (дает 30D Swing High цель для TP1)
  for (let i = 0; i < 10; i++) {
    const t = startTime + i * DAY;
    daily.push({
      timestamp: t,
      open: 16.0,
      high: i === 2 ? 17.5 : 16.5,
      low: 15.0,
      close: 15.5,
      volume: 100000,
      closeTime: t + DAY - 1,
    });
  }

  // Дни 10..24: база накопления 10.0 - 11.0 (14 дней консолидации)
  for (let i = 10; i < 25; i++) {
    const t = startTime + i * DAY;
    daily.push({
      timestamp: t,
      open: 10.2,
      high: 11.0,
      low: 10.0,
      close: 10.5,
      volume: 40000,
      closeTime: t + DAY - 1,
    });
  }

  // 1H свечи: 20 фоновых баров с объемом 1000 и 1 пробойный бар с объемом 3500 (RVOL 3.5x)
  const candles1h: Candle[] = [];
  const start1h = now - 22 * HOUR;
  for (let i = 0; i < 20; i++) {
    const t = start1h + i * HOUR;
    candles1h.push({
      timestamp: t,
      open: 10.5,
      high: 10.8,
      low: 10.3,
      close: 10.6,
      volume: 1000,
      closeTime: t + HOUR - 1,
    });
  }

  // Последняя пробойная свеча
  const tBreak = start1h + 20 * HOUR;
  candles1h.push({
    timestamp: tBreak,
    open: 10.8,
    high: 11.8,
    low: 10.7,
    close: 11.7, // Тень (11.8 - 11.7) / (11.8 - 10.7) = 9.1% < 35%
    volume: 3500, // RVOL 3.5x > 2.5x
    closeTime: tBreak + HOUR - 1,
  });

  return { daily, candles1h };
}

function createTestConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    bingxBaseUrl: 'https://test-bingx.com',
    binanceBaseUrl: 'https://test-binance.com',
    telegramChatId: '123456789',
    telegramEnabled: true,
    telegramBotToken: 'TEST_TOKEN',
    gatewayUrl: 'https://test-gateway.lovable.dev',
    scanIntervalSec: 300,
    coreSymbols: ['SUI-USDT'],
    maxPoolSize: 5,
    blacklist: ['USDC', 'BTC'],
    oiWindowHours: 4,
    concurrency: 2,
    delayBetweenBatchesMs: 0,
    circuitBreakerThreshold: 3,
    rateLimitCooldownSec: 10,
    heartbeatEveryCycles: 10,
    cardDedupeTtlHours: 4,
    ...overrides,
  };
}

/* ========================================================================== */
/* ТЕСТЫ                                                                      */
/* ========================================================================== */

describe('OpenInterestTracker Tests', () => {
  it('корректно рассчитывает процентный прирост ΔOI при росте интереса', () => {
    const tracker = new OpenInterestTracker({ defaultWindowMs: 4 * 3600 * 1000 });
    const now = 1700000000000;
    const fourHoursAgo = now - 4 * 3600 * 1000;

    tracker.record('SUI-USDT', 1_000_000, fourHoursAgo);
    tracker.record('SUI-USDT', 1_250_000, now);

    const delta = tracker.calculateDelta('SUI-USDT', 4 * 3600 * 1000, now);
    assert.strictEqual(delta, 25.0); // +25%
  });

  it('корректно рассчитывает отрицательную дельту ΔOI при падении интереса', () => {
    const tracker = new OpenInterestTracker({ defaultWindowMs: 4 * 3600 * 1000 });
    const now = 1700000000000;
    const fourHoursAgo = now - 4 * 3600 * 1000;

    tracker.record('TIA-USDT', 2_000_000, fourHoursAgo);
    tracker.record('TIA-USDT', 1_700_000, now);

    const delta = tracker.calculateDelta('TIA-USDT', 4 * 3600 * 1000, now);
    assert.strictEqual(delta, -15.0); // -15%
  });

  it('возвращает undefined при наличии только одного замера (нет истории)', () => {
    const tracker = new OpenInterestTracker();
    tracker.record('SEI-USDT', 500_000, 1700000000000);

    const delta = tracker.calculateDelta('SEI-USDT', 4 * 3600 * 1000, 1700000000000);
    assert.strictEqual(delta, undefined);
  });

  it('удаляет устаревшие замеры за пределами maxRetentionMs', () => {
    const tracker = new OpenInterestTracker({ maxRetentionMs: 10_000 });
    const t0 = 1000;
    const t1 = 5000;
    const t2 = 15000;

    tracker.record('BTC-USDT', 100, t0);
    tracker.record('BTC-USDT', 110, t1);
    tracker.record('BTC-USDT', 120, t2);

    const hist = tracker.getHistory('BTC-USDT');
    assert.strictEqual(hist.length, 2);
    assert.strictEqual(hist[0].timestamp, t1);
    assert.strictEqual(hist[1].timestamp, t2);
  });
});

describe('SentinelRunner Integration Tests (ΔOI, Funding & Veto)', () => {
  it('успешный цикл: получает funding, рассчитывает ΔOI > 0, валидирует сетап и отправляет карточку в Telegram', async () => {
    const now = 1700000000000;
    const config = createTestConfig();
    const telegramMessages: string[] = [];

    const mockTickers: ScreenerItem[] = [
      {
        symbol: 'SUI-USDT',
        lastPrice: 11.7,
        volume24h: 5_000_000,
        priceChangePercent: 8.5,
        highPrice: 11.8,
        lowPrice: 10.0,
      },
    ];

    const { daily, candles1h } = generateRealisticCandles(now);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);

      // BingX Screener
      if (url.includes('/openApi/swap/v2/quote/ticker')) {
        return new Response(JSON.stringify({ code: 0, data: mockTickers }));
      }

      // BingX Batch Funding
      if (url.includes('/openApi/swap/v2/quote/premiumIndex')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { symbol: 'SUI-USDT', lastFundingRate: '0.00008000' }, // +0.008% (норма)
            ],
          })
        );
      }

      // BingX Open Interest
      if (url.includes('/openApi/swap/v2/quote/openInterest')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { symbol: 'SUI-USDT', openInterest: '1250000' },
          })
        );
      }

      // Binance Klines 1d
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1d')) {
        const binanceFormat = daily.map((c) => [
          c.timestamp,
          c.open.toString(),
          c.high.toString(),
          c.low.toString(),
          c.close.toString(),
          c.volume.toString(),
          c.closeTime ?? c.timestamp + 86400000,
        ]);
        return new Response(JSON.stringify(binanceFormat));
      }

      // Binance Klines 1h
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1h')) {
        const binanceFormat = candles1h.map((c) => [
          c.timestamp,
          c.open.toString(),
          c.high.toString(),
          c.low.toString(),
          c.close.toString(),
          c.volume.toString(),
          c.closeTime ?? c.timestamp + 3600000,
        ]);
        return new Response(JSON.stringify(binanceFormat));
      }

      // Telegram sendMessage
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        telegramMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }

      throw new Error(`Unhandled mock fetch URL: ${url}`);
    };

    const runner = new SentinelRunner(config, mockFetch);

    // Предварительно записываем замер 4 часа назад для образования ΔOI = +25%
    runner.oiTracker.record('SUI-USDT', 1_000_000, now - 4 * 3600 * 1000);

    const report = await runner.runSingleCycle(now);

    assert.strictEqual(report.poolSymbols.length, 1);
    assert.strictEqual(report.poolSymbols[0], 'SUI-USDT');
    assert.strictEqual(report.fundingRates['SUI-USDT'], 0.00008);
    assert.strictEqual(report.deltaOiMap['SUI-USDT'], 25.0);

    // Проверяем результат Accumulation Radar
    assert.strictEqual(report.radarResults.length, 1);
    const res = report.radarResults[0];
    assert.strictEqual(res.passed, true);
    assert.strictEqual(res.symbol, 'SUI-USDT');
    assert.strictEqual(res.rating, 'A');

    // Проверяем отправку карточки
    assert.strictEqual(report.cardsSent.length, 1);
    assert.strictEqual(telegramMessages.length, 1);
    assert.match(telegramMessages[0], /SCOUT RADAR \| ACCUMULATION BREAKOUT/);
    assert.match(telegramMessages[0], /\+25\.0%/); // Дельта OI в тексте
    assert.match(telegramMessages[0], /0\.0080%/); // Funding в тексте
  });

  it('VETO: бракует сетап при падающем открытом интересе (ΔOI < 0) и не отправляет карточку', async () => {
    const now = 1700000000000;
    const config = createTestConfig();
    const telegramMessages: string[] = [];

    const mockTickers: ScreenerItem[] = [
      {
        symbol: 'SUI-USDT',
        lastPrice: 11.7,
        volume24h: 5_000_000,
        priceChangePercent: 8.5,
        highPrice: 11.8,
        lowPrice: 10.0,
      },
    ];

    const { daily, candles1h } = generateRealisticCandles(now);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/openApi/swap/v2/quote/ticker')) {
        return new Response(JSON.stringify({ code: 0, data: mockTickers }));
      }
      if (url.includes('/openApi/swap/v2/quote/premiumIndex')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [{ symbol: 'SUI-USDT', lastFundingRate: '0.00005000' }],
          })
        );
      }
      // Текущий OI упал до 800,000 (было 1,000,000 -> дельта -20%)
      if (url.includes('/openApi/swap/v2/quote/openInterest')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { symbol: 'SUI-USDT', openInterest: '800000' },
          })
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1d')) {
        return new Response(
          JSON.stringify(
            daily.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 86400000,
            ])
          )
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1h')) {
        return new Response(
          JSON.stringify(
            candles1h.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 3600000,
            ])
          )
        );
      }
      if (url.includes('api.telegram.org')) {
        telegramMessages.push(JSON.parse(String(init?.body ?? '{}')).text);
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }
      throw new Error(`Unhandled mock fetch URL: ${url}`);
    };

    const runner = new SentinelRunner(config, mockFetch);
    runner.oiTracker.record('SUI-USDT', 1_000_000, now - 4 * 3600 * 1000);

    const report = await runner.runSingleCycle(now);

    assert.strictEqual(report.deltaOiMap['SUI-USDT'], -20.0);
    assert.strictEqual(report.radarResults.length, 1);
    assert.strictEqual(report.radarResults[0].passed, false);
    assert.strictEqual(report.radarResults[0].vetoReason, 'OI_DROPPING');
    assert.strictEqual(report.cardsSent.length, 0);
    assert.strictEqual(telegramMessages.length, 0); // Никаких алертов в Telegram
  });

  it('VETO: бракует сетап при перегретом фандинге (> +0.035%)', async () => {
    const now = 1700000000000;
    const config = createTestConfig();
    const telegramMessages: string[] = [];

    const mockTickers: ScreenerItem[] = [
      {
        symbol: 'SUI-USDT',
        lastPrice: 11.7,
        volume24h: 5_000_000,
        priceChangePercent: 8.5,
        highPrice: 11.8,
        lowPrice: 10.0,
      },
    ];

    const { daily, candles1h } = generateRealisticCandles(now);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/openApi/swap/v2/quote/ticker')) {
        return new Response(JSON.stringify({ code: 0, data: mockTickers }));
      }
      // Фандинг перегрет: +0.045% (> +0.035%)
      if (url.includes('/openApi/swap/v2/quote/premiumIndex')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [{ symbol: 'SUI-USDT', lastFundingRate: '0.00045000' }],
          })
        );
      }
      if (url.includes('/openApi/swap/v2/quote/openInterest')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { symbol: 'SUI-USDT', openInterest: '1250000' },
          })
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1d')) {
        return new Response(
          JSON.stringify(
            daily.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 86400000,
            ])
          )
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1h')) {
        return new Response(
          JSON.stringify(
            candles1h.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 3600000,
            ])
          )
        );
      }
      if (url.includes('api.telegram.org')) {
        telegramMessages.push(JSON.parse(String(init?.body ?? '{}')).text);
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }
      throw new Error(`Unhandled mock fetch URL: ${url}`);
    };

    const runner = new SentinelRunner(config, mockFetch);
    runner.oiTracker.record('SUI-USDT', 1_000_000, now - 4 * 3600 * 1000);

    const report = await runner.runSingleCycle(now);

    assert.strictEqual(report.fundingRates['SUI-USDT'], 0.00045);
    assert.strictEqual(report.radarResults[0].passed, false);
    assert.strictEqual(report.radarResults[0].vetoReason, 'FUNDING_OVERHEATED');
    assert.strictEqual(report.cardsSent.length, 0);
  });

  it('дедупликация: не отправляет повторную карточку того же сетапа в пределах TTL', async () => {
    const now = 1700000000000;
    const config = createTestConfig({ cardDedupeTtlHours: 4 });
    const telegramMessages: string[] = [];

    const mockTickers: ScreenerItem[] = [
      {
        symbol: 'SUI-USDT',
        lastPrice: 11.7,
        volume24h: 5_000_000,
        priceChangePercent: 8.5,
        highPrice: 11.8,
        lowPrice: 10.0,
      },
    ];

    const { daily, candles1h } = generateRealisticCandles(now);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/openApi/swap/v2/quote/ticker')) {
        return new Response(JSON.stringify({ code: 0, data: mockTickers }));
      }
      if (url.includes('/openApi/swap/v2/quote/premiumIndex')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [{ symbol: 'SUI-USDT', lastFundingRate: '0.00008000' }],
          })
        );
      }
      if (url.includes('/openApi/swap/v2/quote/openInterest')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { symbol: 'SUI-USDT', openInterest: '1250000' },
          })
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1d')) {
        return new Response(
          JSON.stringify(
            daily.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 86400000,
            ])
          )
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1h')) {
        return new Response(
          JSON.stringify(
            candles1h.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 3600000,
            ])
          )
        );
      }
      if (url.includes('api.telegram.org')) {
        telegramMessages.push(JSON.parse(String(init?.body ?? '{}')).text);
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }
      throw new Error(`Unhandled mock fetch URL: ${url}`);
    };

    const runner = new SentinelRunner(config, mockFetch);
    runner.oiTracker.record('SUI-USDT', 1_000_000, now - 4 * 3600 * 1000);

    // Цикл 1: отправляет карточку
    const rep1 = await runner.runSingleCycle(now);
    assert.strictEqual(rep1.cardsSent.length, 1);
    assert.strictEqual(telegramMessages.length, 1);

    // Цикл 2 (через 5 минут): тот же сетап не отправляется повторно
    const rep2 = await runner.runSingleCycle(now + 5 * 60 * 1000);
    assert.strictEqual(rep2.cardsSent.length, 0);
    assert.strictEqual(telegramMessages.length, 1); // Количество сообщений в TG не увеличилось
  });

  it('Fail-Open при сбоях сети: раннер не падает, если эндпоинт фандинга или OI временно недоступен', async () => {
    const now = 1700000000000;
    const config = createTestConfig();

    const mockTickers: ScreenerItem[] = [
      {
        symbol: 'SUI-USDT',
        lastPrice: 11.7,
        volume24h: 5_000_000,
        priceChangePercent: 8.5,
        highPrice: 11.8,
        lowPrice: 10.0,
      },
    ];

    const { daily, candles1h } = generateRealisticCandles(now);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/openApi/swap/v2/quote/ticker')) {
        return new Response(JSON.stringify({ code: 0, data: mockTickers }));
      }
      // Фандинг возвращает 500 ошибку
      if (url.includes('/openApi/swap/v2/quote/premiumIndex')) {
        return new Response('Internal Server Error', { status: 500 });
      }
      // Open Interest возвращает ошибку
      if (url.includes('/openApi/swap/v2/quote/openInterest')) {
        return new Response('Gateway Timeout', { status: 504 });
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1d')) {
        return new Response(
          JSON.stringify(
            daily.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 86400000,
            ])
          )
        );
      }
      if (url.includes('/fapi/v1/klines') && url.includes('interval=1h')) {
        return new Response(
          JSON.stringify(
            candles1h.map((c) => [
              c.timestamp,
              c.open.toString(),
              c.high.toString(),
              c.low.toString(),
              c.close.toString(),
              c.volume.toString(),
              c.closeTime ?? c.timestamp + 3600000,
            ])
          )
        );
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }
      throw new Error(`Unhandled mock fetch URL: ${url}`);
    };

    const runner = new SentinelRunner(config, mockFetch);

    // Цикл должен успешно отработать без исключения
    const report = await runner.runSingleCycle(now);

    assert.strictEqual(report.poolSymbols.length, 1);
    assert.strictEqual(report.fundingRates['SUI-USDT'], undefined);
    assert.strictEqual(report.deltaOiMap['SUI-USDT'], undefined);
    // Сетап проходит по базовым свечам, не блокируясь при отсутствии метрик (Fail-Open)
    assert.strictEqual(report.radarResults[0].passed, true);
  });
});
