import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateRocket, rocketDailyPrecheck, type RocketInput } from "./rockets.js";
import { H1_MS } from "./indicators.js";
import { NOW, HOUR0, rocketCandles, testConfig, ticker, c, type RocketFixtureOptions } from "./test-fixtures.js";

const cfg = testConfig().listA;

function input(over: Partial<RocketInput> = {}, fx: RocketFixtureOptions = {}, price = 1.18, vol = 3e6): RocketInput {
  const { d1, h1 } = rocketCandles(fx);
  return {
    ticker: ticker("AAA-USDT", vol, price),
    candles1d: d1,
    candles1h: h1,
    deltaOiPct: 5,
    fundingRate: 0.0001,
    candleSource: "Binance",
    oiSource: "OI Binance",
    divergenceThresholdPct: 0.5,
    now: NOW,
    ...over,
  };
}

function reason(o: ReturnType<typeof evaluateRocket>): string {
  return o.passed ? "PASSED" : `${o.kind}: ${o.reason}`;
}

describe("Список A — ракеты: проходит", () => {
  it("монета в базе, объём проснулся, ΔOI>0, funding в норме → карточка WAITING", () => {
    const o = evaluateRocket(input(), cfg);
    assert.ok(o.passed, reason(o));
    const card = o.card;
    assert.equal(card.list, "A");
    assert.equal(card.direction, "LONG");
    assert.equal(card.status, "WAITING");
    assert.equal(card.trigger.level, 1.2);
    assert.ok(Math.abs(card.invalidation.level - 1.1) < 1e-9, "инвалидация = середина базы");
    assert.equal(card.tp1.price, 2.0);
    assert.ok(card.rr1 >= 2);
    assert.equal(card.expiresAt - card.createdAt, 72 * H1_MS);
    assert.ok(card.flags.includes("тонкий рынок"), "$3M < $5M → тонкий рынок");
    assert.ok(card.flags.includes("события проверить вручную"));
  });

  it("объём ≥ $5M → без флага «тонкий рынок»", () => {
    const o = evaluateRocket(input({}, {}, 1.18, 6e6), cfg);
    assert.ok(o.passed, reason(o));
    assert.ok(!o.card.flags.includes("тонкий рынок"));
  });

  it("RVOL низкий, но объём 24ч ≥ 2x от 7д → проходит по второму условию", () => {
    const o = evaluateRocket(input({}, { hourVolume: 2200, lastHourVolume: 2200 }), cfg);
    assert.ok(o.passed, reason(o));
  });

  it("у ATH (свингов выше нет) → TP1 = хай базы + высота базы (measured move)", () => {
    const o = evaluateRocket(input({}, { swingHighAbove: null }), cfg);
    assert.ok(o.passed, reason(o));
    assert.ok(Math.abs(o.card.tp1.price - 1.4) < 1e-9);
    assert.equal(o.card.tp1.label, "measured move");
    assert.ok(Math.abs(o.card.tp2!.price - 1.6) < 1e-9);
  });
});

describe("Список A — ракеты: отказы и veto", () => {
  it("торгуется < 30 дней → отказ", () => {
    const o = evaluateRocket(input({}, { days: 25 }), cfg);
    assert.match(reason(o), /reject: торгуется 25 дн/);
  });

  it("нет данных OI → отказ (решение п.14)", () => {
    assert.match(reason(evaluateRocket(input({ deltaOiPct: undefined }), cfg)), /reject: нет данных OI/);
  });

  it("ΔOI ≤ 0 при цене внутри базы → отказ", () => {
    const o = evaluateRocket(input({ deltaOiPct: -1 }, { lastHour: { close: 1.13 } }, 1.13), cfg);
    assert.match(reason(o), /reject: ΔOI 4ч -1.00%/);
  });

  it("ΔOI < 0 на росте цены → VETO", () => {
    assert.match(reason(evaluateRocket(input({ deltaOiPct: -2 }), cfg)), /veto: ΔOI 4ч -2.00% на росте/);
  });

  it("funding > +0.035% → VETO", () => {
    assert.match(reason(evaluateRocket(input({ fundingRate: 0.0004 }), cfg)), /veto: funding/);
  });

  it("funding < −0.01% → отказ", () => {
    assert.match(reason(evaluateRocket(input({ fundingRate: -0.0002 }), cfg)), /reject: funding/);
  });

  it("нет funding → отказ", () => {
    assert.match(reason(evaluateRocket(input({ fundingRate: undefined }), cfg)), /reject: нет данных funding/);
  });

  it("объём не проснулся → отказ", () => {
    const o = evaluateRocket(input({}, { lastHourVolume: 1000 }), cfg);
    assert.match(reason(o), /reject: объём не проснулся/);
  });

  it("верхняя тень свечи пробоя ≥ 35% → VETO", () => {
    const o = evaluateRocket(
      input({}, { prevHourClose: 1.15, lastHour: { open: 1.15, high: 1.30, low: 1.14, close: 1.22 } }, 1.22),
      cfg
    );
    assert.match(reason(o), /veto: верхняя тень свечи пробоя 50.0%/);
  });

  it("пробой без длинной тени → карточка TRIGGERED, вход по текущей цене", () => {
    const o = evaluateRocket(
      input({}, { prevHourClose: 1.15, lastHour: { open: 1.15, high: 1.225, low: 1.14, close: 1.22 } }, 1.22),
      cfg
    );
    assert.ok(o.passed, reason(o));
    assert.equal(o.card.status, "TRIGGERED");
    assert.equal(o.card.entry, 1.22);
  });

  it("цена > 15% выше хая базы → VETO «поздно»", () => {
    assert.match(reason(evaluateRocket(input({}, {}, 1.40), cfg)), /veto: цена на 16.7% выше хая базы/);
  });

  it("R:R до TP1 < 2.0 → VETO", () => {
    const o = evaluateRocket(input({}, { swingHighAbove: 1.25 }), cfg);
    assert.match(reason(o), /reject: R:R до TP1 0.50 < 2/);
  });

  it("цена ниже базы → отказ", () => {
    assert.match(reason(evaluateRocket(input({}, {}, 0.95), cfg)), /reject: цена ниже базы/);
  });

  it("предпроверка по 1D: без базы — отказ, с базой — null", () => {
    const { d1 } = rocketCandles();
    assert.equal(rocketDailyPrecheck(ticker("AAA-USDT", 3e6, 1.18), d1, cfg, NOW), null);
    const wide = d1.map((x, i) => ({ ...x, high: x.high * (1 + (i % 2) * 0.5) }));
    const pre = rocketDailyPrecheck(ticker("AAA-USDT", 3e6, 1.18), wide, cfg, NOW);
    assert.ok(pre && !pre.passed && /нет базы/.test(pre.reason));
  });
});

describe("Список A — только закрытые свечи", () => {
  it("формирующаяся 1H свеча с огромным объёмом не создаёт «пробуждение»", () => {
    const base = input({}, { lastHourVolume: 1000 });
    const forming = c(HOUR0, 1.15, 1.19, 1.14, 1.18, 1_000_000); // ещё не закрыта
    const o = evaluateRocket({ ...base, candles1h: [...base.candles1h, forming] }, cfg);
    assert.match(reason(o), /объём не проснулся/);
  });
});
