import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildUniverse, isScreenerCandidate, selectTopByVolume, spreadPct } from "./universe.js";
import { testConfig, ticker } from "./test-fixtures.js";

describe("Universe: границы списков", () => {
  const cfg = testConfig({ TOP_N: "3" });
  const tickers = [
    ticker("BTC-USDT", 9e9, 50000),
    ticker("ETH-USDT", 5e9, 3000),
    ticker("NCCOGOLD2USD-USDT", 2e9, 2400),
    ticker("1000PEPE-USDT", 9e8, 0.01),
    ticker("SOL-USDT", 6e8, 100),
    ticker("HYPE-USDT", 3e8, 30),
    ticker("SUI-USDT", 9e6, 1),      // в топ-3, но < $10M → отказ B
    ticker("EVAA-USDT", 3e6, 1),     // A
    ticker("THIN-USDT", 1.5e6, 1),   // < $2M → не попадает
    ticker("WIDE-USDT", 5e6, 1, 0.3),// спред 0.3% > 0.15%
    ticker("USDC-USDT", 8e6, 1),     // стейблкоин
  ];

  it("топ-N считается правилами бота: без BTC/ETH, NC*-контрактов и 1000x", () => {
    assert.equal(isScreenerCandidate("NCCOGOLD2USD-USDT"), false);
    assert.equal(isScreenerCandidate("1000PEPE-USDT"), false);
    assert.deepEqual(selectTopByVolume(tickers, 3).map((t) => t.symbol), ["SOL-USDT", "HYPE-USDT", "SUI-USDT"]);
  });

  it("A и B не пересекаются; пороги объёма и спреда применяются", () => {
    const u = buildUniverse(tickers, cfg);
    const a = u.listA.map((t) => t.symbol);
    const b = u.listB.map((t) => t.symbol);
    assert.deepEqual(b, ["SOL-USDT", "HYPE-USDT"]);
    assert.deepEqual(a, ["SOL-USDT", "HYPE-USDT", "SUI-USDT", "EVAA-USDT"], "v4.1: A смотрит и топ (SUI < $10M для B, но ≥ $2M для A)");
    assert.ok(u.rejections.some((r) => r.symbol === "SUI-USDT" && r.list === "B"));
    assert.ok(u.rejections.some((r) => r.symbol === "WIDE-USDT" && /спред/.test(r.reason)));
    assert.ok(!a.includes("USDC-USDT"), "стейблкоины исключены");
  });

  it("A_INCLUDE_TOP=false — прежнее поведение: A только вне топа, списки не пересекаются", () => {
    const u = buildUniverse(tickers, testConfig({ TOP_N: "3", A_INCLUDE_TOP: "false" }));
    const a = u.listA.map((t) => t.symbol);
    assert.deepEqual(a, ["EVAA-USDT"]);
    assert.equal(a.filter((s) => u.listB.some((t) => t.symbol === s)).length, 0);
  });

  it("спред считается от середины bid/ask", () => {
    assert.ok(Math.abs(spreadPct({ bidPrice: 99.95, askPrice: 100.05 })! - 0.1) < 1e-9);
    assert.equal(spreadPct({ bidPrice: 0, askPrice: 1 }), undefined);
  });
});
