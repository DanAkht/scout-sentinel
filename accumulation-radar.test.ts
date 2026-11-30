import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateAccumulationRadar,
  detectAccumulationBase,
  calculateUpperWickPercent,
  calculateVolumeSMA,
  Candle,
} from './accumulation-radar.js';

describe('Accumulation Radar Unit Tests', () => {
  const baseTime = 1700000000000;
  const HOUR = 3600000;
  const DAY = 86400000;

  function generateBaseDaily(count: number = 15): Candle[] {
    const list: Candle[] = [];
    for (let i = 0; i < count; i++) {
      list.push({
        timestamp: baseTime + i * DAY,
        open: 10.2,
        high: 11.0,
        low: 10.0,
        close: 10.5,
        volume: 50000,
        closeTime: baseTime + (i + 1) * DAY - 1,
      });
    }
    return list;
  }

  function generate1hCandles(breakoutVolume: number, upperWickHigh?: number): Candle[] {
    const list: Candle[] = [];
    for (let i = 0; i < 20; i++) {
      list.push({
        timestamp: baseTime + 10 * DAY + i * HOUR,
        open: 10.5,
        high: 10.8,
        low: 10.3,
        close: 10.6,
        volume: 1000,
        closeTime: baseTime + 10 * DAY + (i + 1) * HOUR - 1,
      });
    }
    const high = upperWickHigh ?? 11.8;
    list.push({
      timestamp: baseTime + 10 * DAY + 20 * HOUR,
      open: 10.8,
      high: high,
      low: 10.7,
      close: 11.7,
      volume: breakoutVolume,
      closeTime: baseTime + 10 * DAY + 21 * HOUR - 1,
    });
    return list;
  }

  function generateRealisticSetup() {
    const daily: Candle[] = [];
    // Дни 0..9: старые свечи с хаем 17.5
    for (let i = 0; i < 10; i++) {
      daily.push({
        timestamp: baseTime + i * DAY,
        open: 16.0,
        high: i === 2 ? 17.5 : 16.5,
        low: 15.0,
        close: 15.5,
        volume: 100000,
        closeTime: baseTime + (i + 1) * DAY - 1,
      });
    }
    // Дни 10..24: база накопления 10.0 - 11.0 (14 дней)
    for (let i = 10; i < 25; i++) {
      daily.push({
        timestamp: baseTime + i * DAY,
        open: 10.2,
        high: 11.0,
        low: 10.0,
        close: 10.5,
        volume: 40000,
        closeTime: baseTime + (i + 1) * DAY - 1,
      });
    }

    const candles1h: Candle[] = [];
    for (let i = 0; i < 20; i++) {
      candles1h.push({
        timestamp: baseTime + 24 * DAY + i * HOUR,
        open: 10.5,
        high: 10.8,
        low: 10.3,
        close: 10.6,
        volume: 1000,
        closeTime: baseTime + 24 * DAY + (i + 1) * HOUR - 1,
      });
    }
    candles1h.push({
      timestamp: baseTime + 24 * DAY + 20 * HOUR,
      open: 10.8,
      high: 11.8,
      low: 10.7,
      close: 11.7,
      volume: 3500,
      closeTime: baseTime + 24 * DAY + 21 * HOUR - 1,
    });

    return { daily, candles1h };
  }

  it('detectAccumulationBase находит коридор накопления 10 дней', () => {
    const daily = generateBaseDaily(12);
    const base = detectAccumulationBase(daily);
    assert.ok(base !== null);
    if (!base) return;
    assert.strictEqual(base.durationDays, 12);
    assert.strictEqual(base.low, 10.0);
    assert.strictEqual(base.high, 11.0);
    assert.ok(base.rangePercent <= 10.5);
    assert.strictEqual(base.isCompressed, true);
  });

  it('calculateUpperWickPercent корректно считает тень', () => {
    const candle: Candle = {
      timestamp: 1,
      open: 10.5,
      high: 12.0,
      low: 10.0,
      close: 11.0,
      volume: 1000,
    };
    const wick = calculateUpperWickPercent(candle);
    assert.strictEqual(wick, 50.0);
  });

  it('calculateVolumeSMA правильно считает средний объем за 20 баров', () => {
    const candles = generate1hCandles(3000);
    const sma = calculateVolumeSMA(candles.slice(0, 20), 20);
    assert.strictEqual(sma, 1000);
  });

  it('успешный сетап проходит все фильтры и получает рейтинг A', () => {
    const { daily, candles1h } = generateRealisticSetup();

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 20.0,
      fundingRate: 0.0001,
      spotCvdStatus: 'positive',
    });

    assert.strictEqual(res.passed, true);
    assert.strictEqual(res.vetoReason, undefined);
    assert.strictEqual(res.rating, 'A');
    assert.ok(res.targets !== undefined);
    assert.ok(res.targets && res.targets.tp1.rewardRisk >= 3.0);
    assert.ok(res.telegramCard !== undefined);
    assert.match(res.telegramCard, /SCOUT RADAR \| ACCUMULATION BREAKOUT/);
  });

  it('VETO 1: отсекает сетап при длинной верхней тени >= 35%', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(3000, 13.0);
    candles1h[candles1h.length - 1].close = 11.2;

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.2,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 15.0,
      fundingRate: 0.0001,
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'UPPER_WICK_TOO_LONG');
    assert.match(res.vetoDetail ?? '', /Верхняя тень свечи/);
  });

  it('VETO 2: отсекает сетап при падающем открытом интересе (deltaOi < 0)', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(3000);

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: -5.0,
      fundingRate: 0.0001,
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'OI_DROPPING');
    assert.match(res.vetoDetail ?? '', /Отрицательная дельта OI/);
  });

  it('VETO 3: отсекает сетап при перегретом фандинге (> +0.035%)', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(3000);

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 15.0,
      fundingRate: 0.00045,
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'FUNDING_OVERHEATED');
  });

  it('VETO 4: отсекает сетап при отрицательном Spot CVD', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(3000);

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 15.0,
      fundingRate: 0.0001,
      spotCvdStatus: 'negative',
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'SPOT_CVD_NEGATIVE');
  });

  it('VETO: отсекает при слабом объеме (RVOL < 2.5)', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(1500);

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 15.0,
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'INSUFFICIENT_RVOL');
  });

  it('VETO: отсекает при недостаточном потенциале R:R (< 2.5R)', () => {
    const daily = generateBaseDaily(15);
    const candles1h = generate1hCandles(3000);

    const res = evaluateAccumulationRadar({
      symbol: 'TEST-USDT',
      currentPrice: 11.7,
      candles1h,
      candles1d: daily,
      deltaOiPercent: 15.0,
      fundingRate: 0.0001,
    });

    assert.strictEqual(res.passed, false);
    assert.strictEqual(res.vetoReason, 'INSUFFICIENT_RR');
  });
});
