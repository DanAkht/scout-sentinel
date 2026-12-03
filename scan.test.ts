import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MarketData } from "./market-data.js";
import { runScanCommand, runCheckCommand, TelegramNotifier } from "./sentinel-runner.js";
import { loadJournal } from "./journal.js";
import { D1_MS, H1_MS, H4_MS, type Candle } from "./indicators.js";
import { NOW, rocketCandles, swingCandles, testConfig } from "./test-fixtures.js";

const INTERVAL_MS: Record<string, number> = { "1d": D1_MS, "4h": H4_MS, "1h": H1_MS, "5m": 300_000 };

function binanceRows(cs: Candle[], interval: string) {
  const ms = INTERVAL_MS[interval]!;
  return cs.map((k) => [k.timestamp, k.open, k.high, k.low, k.close, k.volume, k.timestamp + ms - 1]);
}
function bingxRows(cs: Candle[]) {
  return cs.map((k) => ({ time: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume }));
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Мок публичных эндпоинтов BingX/Binance. AAA — ракета, BBB — свинг, ZZZ — нет на Binance и нет истории OI. */
function mockMarket() {
  const calls: { url: string; method: string }[] = [];
  const rocket = rocketCandles();
  const swing = swingCandles();
  const data: Record<string, Record<string, Candle[]>> = {
    AAAUSDT: { "1d": rocket.d1, "1h": rocket.h1 },
    BBBUSDT: { "1d": swing.d1, "4h": swing.h4, "1h": swing.h1 },
    BTCUSDT: { "4h": swing.btc4h },
  };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), method: init?.method ?? "GET" });
    const p = url.pathname;
    const sym = url.searchParams.get("symbol") ?? "";
    if (p === "/openApi/swap/v2/quote/ticker") {
      return json({
        code: 0,
        data: [
          { symbol: "BTC-USDT", lastPrice: "50000", quoteVolume: "9000000000", priceChangePercent: "0", bidPrice: "49999", askPrice: "50001" },
          { symbol: "BBB-USDT", lastPrice: String(swing.price), quoteVolume: "80000000", priceChangePercent: "1", bidPrice: String(swing.price - 0.0001), askPrice: String(swing.price + 0.0001) },
          { symbol: "AAA-USDT", lastPrice: "1.18", quoteVolume: "3000000", priceChangePercent: "2", bidPrice: "1.1799", askPrice: "1.1801" },
          { symbol: "ZZZ-USDT", lastPrice: "1.18", quoteVolume: "2500000", priceChangePercent: "2", bidPrice: "1.1799", askPrice: "1.1801" },
        ],
      });
    }
    if (p === "/openApi/swap/v2/quote/premiumIndex") {
      return json({ code: 0, data: ["AAA-USDT", "BBB-USDT", "ZZZ-USDT"].map((s) => ({ symbol: s, lastFundingRate: "0.0001" })) });
    }
    if (p === "/fapi/v1/ticker/price") {
      return json([{ symbol: "AAAUSDT", price: "1.18" }, { symbol: "BBBUSDT", price: String(swing.price) }]);
    }
    if (p === "/fapi/v1/klines") {
      const interval = url.searchParams.get("interval")!;
      const cs = data[sym]?.[interval];
      if (!cs) return json({ code: -1121, msg: "Invalid symbol." }, 400);
      return json(binanceRows(cs, interval));
    }
    if (p === "/openApi/swap/v3/quote/klines") {
      const interval = url.searchParams.get("interval")!;
      const cs = interval === "1d" ? rocket.d1 : rocket.h1;
      return json({ code: 0, data: bingxRows(cs) });
    }
    if (p === "/futures/data/openInterestHist") {
      if (sym !== "AAAUSDT") return json({ code: -1121, msg: "Invalid symbol." }, 400);
      return json([0, 1, 2, 3, 4].map((i) => ({ sumOpenInterest: String(1000 + i * 12.5), timestamp: NOW - (4 - i) * H1_MS })));
    }
    if (p === "/openApi/swap/v2/quote/openInterest") {
      return json({ code: 0, data: { openInterest: "5000" } });
    }
    return json({ code: 404, msg: `нет мока для ${p}` }, 404);
  }) as typeof fetch;
  return { fetchFn, calls };
}

class FakeNotifier extends TelegramNotifier {
  sent: string[] = [];
  constructor() {
    super({ telegramEnabled: true, telegramChatId: "1", telegramBotToken: "x", lovableApiKey: undefined, telegramApiKey: undefined, gatewayUrl: "" });
  }
  override async sendMessage(text: string): Promise<boolean> {
    this.sent.push(text);
    return true;
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-"));
  const cfg = testConfig({ JOURNAL_PATH: join(dir, "journal.json"), TOP_N: "1", THROTTLE_DELAY_MS: "0" });
  const m = mockMarket();
  return { cfg, dir, ...m, md: new MarketData(cfg, m.fetchFn) };
}

describe("Интеграция: scan → журнал → Telegram", () => {
  it("один скан даёт карточку A и B, ZZZ отклонён «нет данных OI», журнал записан", async () => {
    const { cfg, md } = setup();
    const logs: string[] = [];
    const r = await runScanCommand(cfg, { telegram: false, md, now: NOW, log: (s) => logs.push(s) });
    assert.deepEqual(r.report.cardsA.map((c) => c.symbol), ["AAA-USDT"]);
    assert.deepEqual(r.report.cardsB.map((c) => c.symbol), ["BBB-USDT"]);
    assert.ok(r.report.rejections.some((x) => x.symbol === "ZZZ-USDT" && /нет данных OI/.test(x.reason)));
    assert.equal(r.added, 2);
    assert.equal(loadJournal(cfg.journalPath).entries.length, 2);
    assert.ok(logs.join("\n").includes("[A · Ракета] AAA-USDT"));
  });

  it("повторный скан в пределах 4ч не дублирует карточки", async () => {
    const { cfg, md } = setup();
    await runScanCommand(cfg, { telegram: false, md, now: NOW, log: () => {} });
    const r2 = await runScanCommand(cfg, { telegram: false, md, now: NOW + 3_600_000, log: () => {} });
    assert.equal(r2.added, 0);
    assert.equal(r2.duplicates, 2);
    assert.equal(loadJournal(cfg.journalPath).entries.length, 2);
  });

  it("--telegram отправляет только новые карточки и помечает их в журнале", async () => {
    const { cfg, md } = setup();
    const tg = new FakeNotifier();
    const r = await runScanCommand(cfg, { telegram: true, md, notifier: tg, now: NOW, log: () => {} });
    assert.equal(r.sent, 2);
    assert.equal(tg.sent.length, 2);
    assert.ok(tg.sent.every((t) => t.includes("<b>")));
    assert.ok(loadJournal(cfg.journalPath).entries.every((e) => e.sentToTelegram));
  });

  it("без флага --telegram в Telegram ничего не уходит", async () => {
    const { cfg, md } = setup();
    const tg = new FakeNotifier();
    await runScanCommand(cfg, { telegram: false, md, notifier: tg, now: NOW, log: () => {} });
    assert.equal(tg.sent.length, 0);
  });

  it("check до 24ч ничего не оценивает", async () => {
    const { cfg, md } = setup();
    await runScanCommand(cfg, { telegram: false, md, now: NOW, log: () => {} });
    const r = await runCheckCommand(cfg, { md, now: NOW + 3 * H1_MS, log: () => {} });
    assert.equal(r.evaluated, 0);
  });

  it("только чтение: все запросы GET к публичным эндпоинтам рынка", async () => {
    const { cfg, md, calls } = setup();
    await runScanCommand(cfg, { telegram: false, md, now: NOW, log: () => {} });
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.equal(c.method, "GET", c.url);
      assert.ok(!/\/trade\/|\/order|\/account|\/user\//i.test(c.url), c.url);
    }
  });
});

describe("Безопасность: в коде нет торговых вызовов", () => {
  it("исходники не содержат эндпоинтов ордеров и подписи запросов", () => {
    const root = join(process.cwd());
    const files = readdirSync(root).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    assert.ok(files.length > 5, "исходники найдены");
    for (const f of files) {
      const src = readFileSync(join(root, f), "utf8");
      assert.ok(!/\/openApi\/swap\/v2\/trade|X-BX-APIKEY|\/fapi\/v1\/order|signature=/i.test(src), f);
    }
  });
});
