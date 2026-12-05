import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { btcAgainst, evaluateSwing, type SwingInput } from "./swing.js";
import { H1_MS, H4_MS } from "./indicators.js";
import { NOW, H4_0, swingCandles, testConfig, ticker, c, type SwingFixtureOptions } from "./test-fixtures.js";

const cfg = testConfig().listB;

function input(fx: SwingFixtureOptions = {}, over: Partial<SwingInput> = {}): SwingInput {
  const s = swingCandles(fx);
  return {
    ticker: ticker("BBB-USDT", 8e7, s.price),
    candles1d: s.d1,
    candles4h: s.h4,
    candles1h: s.h1,
    btc4h: s.btc4h,
    fundingRate: 0.0001,
    candleSource: "Binance",
    divergenceThresholdPct: 0.5,
    now: NOW,
    ...over,
  };
}
const reason = (o: ReturnType<typeof evaluateSwing>) => (o.passed ? "PASSED" : `${o.kind}: ${o.reason}`);

describe("Список B — свинг: проходит", () => {
  it("снятие 4H-свинга с возвратом, тренд вверх, живой ATR → LONG-карточка", () => {
    const o = evaluateSwing(input(), cfg);
    assert.ok(o.passed, reason(o));
    const card = o.card;
    assert.equal(card.list, "B");
    assert.equal(card.direction, "LONG");
    assert.equal(card.trigger.level, 1.78);
    assert.equal(card.tp1.price, 2.3);
    assert.ok(card.invalidation.level < 1.77, "инвалидация за экстремумом снятия + буфер");
    assert.ok(card.rr1 >= 2.5);
    assert.equal(card.expiresAt - card.createdAt, 48 * H1_MS);
  });
});

describe("Список B — свинг: отказы и veto", () => {
  it("R:R до TP1 < 2.5 → VETO", () => {
    assert.match(reason(evaluateSwing(input({ targetHigh: 1.95 }), cfg)), /reject: R:R до TP1/);
  });

  it("BTC закрылся под последним 4H-свингом → VETO для LONG", () => {
    assert.match(reason(evaluateSwing(input({ btcBreakdown: true }), cfg)), /veto: BTC против LONG/);
  });

  it("1D против направления → отказ", () => {
    assert.match(reason(evaluateSwing(input({ dailyDown: true }), cfg)), /reject: тренд не в сторону LONG/);
  });

  it("ATR 4H ниже медианы → отказ", () => {
    assert.match(reason(evaluateSwing(input({ quietRecent: true }), cfg)), /reject: (ATR 4H ниже медианы|нет снятого)/);
  });

  it("funding вне −0.02…+0.03% → отказ", () => {
    assert.match(reason(evaluateSwing(input({}, { fundingRate: 0.0005 }), cfg)), /reject: funding/);
  });

  it("нет BTC 4H → отказ (veto нельзя проверить)", () => {
    assert.match(reason(evaluateSwing(input({}, { btc4h: [] }), cfg)), /reject: нет данных BTC/);
  });

  it("цена дальше 1 ATR(4H) от снятого уровня → отказ", () => {
    const s = swingCandles();
    const o = evaluateSwing(input({}, { ticker: ticker("BBB-USDT", 8e7, s.price + 0.3) }), cfg);
    assert.match(reason(o), /reject: нет снятого пула/);
  });

  it("мало истории 4H → отказ «нет данных»", () => {
    const s = swingCandles();
    assert.match(reason(evaluateSwing(input({}, { candles4h: s.h4.slice(-50) }), cfg)), /reject: нет данных: 4H/);
  });
});

describe("Список B — BTC и закрытые свечи", () => {
  it("btcAgainst: SHORT против, если закрытие выше последнего свинг-хая", () => {
    const btc = Array.from({ length: 30 }, (_, i) => {
      const ts = H4_0 - (30 - i) * H4_MS;
      const hi = i === 20 ? 105 : 101;
      const close = i === 29 ? 106 : 100;
      return c(ts, 100, Math.max(hi, close), 99, close);
    });
    assert.equal(btcAgainst(btc, "SHORT"), true);
  });

  it("формирующаяся 4H свеча-снятие игнорируется", () => {
    const s = swingCandles();
    const forming = c(H4_0, 1.87, 1.88, 1.70, 1.875); // ещё не закрыта
    const noSweep = s.h4.map((x, i) => (i === s.h4.length - 2 ? { ...x, low: x.close - 0.05 } : x));
    const h1 = s.h1.map((x) => ({ ...x, low: Math.max(x.low, x.close - 0.02) }));
    const o = evaluateSwing(input({}, { candles4h: [...noSweep, forming], candles1h: h1 }), cfg);
    assert.match(reason(o), /нет снятого пула/);
  });
});
