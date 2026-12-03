import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addCards, evaluateOutcome, summarize, type Journal } from "./journal.js";
import type { SentinelCard } from "./card.js";
import { H1_MS, MIN_MS, type Candle } from "./indicators.js";
import { NOW } from "./test-fixtures.js";

const T0 = Math.floor(NOW / H1_MS) * H1_MS; // карточка создана ровно в начале часа
const STEP = 5 * MIN_MS;

function card(over: Partial<SentinelCard> = {}): SentinelCard {
  return {
    id: "A:AAA-USDT:1", list: "A", symbol: "AAA-USDT", direction: "LONG", status: "WAITING",
    createdAt: T0, expiresAt: T0 + 72 * H1_MS, price: 1.18, entry: 1.2,
    trigger: { level: 1.2, rule: "" }, invalidation: { level: 1.1, rule: "" },
    stopPct: 8.3, stopAtr: 0.5, atrLabel: "ATR 1D",
    tp1: { price: 1.4, label: "" }, tp2: { price: 1.6, label: "" }, rr1: 2,
    metrics: [], flags: [], sources: "", sortKey: 1,
    ...over,
  };
}

/** 5m свечи: path(i) → [low, high, close] */
function bars(n: number, path: (i: number) => [number, number, number]): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const [low, high, close] = path(i);
    return { timestamp: T0 + i * STEP, open: close, high, low, close, volume: 1 };
  });
}

describe("Журнал: дубликаты", () => {
  it("та же монета/список/направление не добавляется чаще раза в 4ч", () => {
    const j: Journal = { version: 1, entries: [] };
    assert.equal(addCards(j, [card()], T0, 4).added.length, 1);
    const r = addCards(j, [card({ id: "A:AAA-USDT:2" })], T0 + 3 * H1_MS, 4);
    assert.equal(r.added.length, 0);
    assert.equal(r.duplicates.length, 1);
    // через 4ч — снова можно
    assert.equal(addCards(j, [card({ id: "A:AAA-USDT:3", createdAt: T0 + 4 * H1_MS })], T0 + 4 * H1_MS, 4).added.length, 1);
    // другой список — не дубликат
    assert.equal(addCards(j, [card({ id: "B:AAA-USDT:4", list: "B" })], T0 + 4 * H1_MS, 4).added.length, 1);
  });
});

describe("Журнал: оценка 24ч/72ч по 5m", () => {
  it("WAITING: триггер по закрытию 1H, затем TP1 первым", () => {
    // час 0: ниже триггера; час 1: закрытие 1.21 (триггер); затем рост до 1.45
    const c5 = bars(24 * 12, (i) => {
      const h = Math.floor(i / 12);
      if (h === 0) return [1.15, 1.19, 1.18];
      if (h === 1) return [1.19, 1.22, 1.21];
      const p = Math.min(1.21 + (i - 24) * 0.002, 1.45);
      return [p - 0.005, p + 0.005, p];
    });
    const o = evaluateOutcome(card(), c5, 24);
    assert.equal(o.triggered, true);
    assert.equal(o.triggeredAt, T0 + 2 * H1_MS);
    assert.equal(o.entry, 1.21);
    assert.equal(o.first, "TP1");
    assert.equal(o.hitInvalidation, false);
    assert.ok(o.mfeR > 2);
  });

  it("TRIGGERED: инвалидация первой → результат −1R", () => {
    const c5 = bars(30, (i) => (i < 10 ? [1.15, 1.2, 1.18] : [1.05, 1.12, 1.08]));
    const o = evaluateOutcome(card({ status: "TRIGGERED", entry: 1.2 }), c5, 24);
    assert.equal(o.first, "INVALIDATION");
    assert.equal(o.resultR, -1);
  });

  it("TP1 и инвалидация в одной 5m-свече → считаем инвалидацию", () => {
    const c5 = bars(5, () => [1.05, 1.45, 1.2]);
    const o = evaluateOutcome(card({ status: "TRIGGERED", entry: 1.2 }), c5, 24);
    assert.equal(o.first, "INVALIDATION");
  });

  it("триггера не было до TTL → expiredWithoutTrigger на 72ч", () => {
    const c5 = bars(72 * 12, () => [1.15, 1.19, 1.17]);
    const o = evaluateOutcome(card(), c5, 72);
    assert.equal(o.triggered, false);
    assert.equal(o.expiredWithoutTrigger, true);
  });

  it("summarize: считает по спискам", () => {
    const j: Journal = { version: 1, entries: [] };
    addCards(j, [card()], T0);
    const c5 = bars(30, (i) => (i < 10 ? [1.15, 1.2, 1.18] : [1.05, 1.12, 1.08]));
    j.entries[0]!.outcome24 = evaluateOutcome(card({ status: "TRIGGERED" }), c5, 24);
    const [a, b] = summarize(j, 24);
    assert.equal(a!.cards, 1);
    assert.equal(a!.invalidated, 1);
    assert.equal(a!.avgR, -1);
    assert.equal(b!.cards, 0);
  });
});
