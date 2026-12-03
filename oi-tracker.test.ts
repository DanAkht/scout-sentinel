import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenInterestTracker } from './oi-tracker.js';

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

