import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefStatus, formatCheck, type Assessment, type Check } from "./assess.js";
import { briefBlocks, conclusion, recordBrief, selectBrief, splitMessages, toPlain, type BriefMeta } from "./brief.js";
import { briefReport, loadJournal, type Journal, type Outcome } from "./journal.js";
import { assessRocket } from "./rockets.js";
import { loopAction, mskParts, runBriefCommand, TelegramNotifier } from "./sentinel-runner.js";
import { MarketData } from "./market-data.js";
import { H1_MS } from "./indicators.js";
import type { SentinelCard } from "./card.js";
import { NOW, rocketCandles, testConfig, ticker } from "./test-fixtures.js";

const cfg = testConfig();

function card(symbol: string, list: "A" | "B" = "A", sortKey = 1, over: Partial<SentinelCard> = {}): SentinelCard {
  return {
    id: `${list}:${symbol}:${NOW}`, list, symbol, direction: "LONG", status: "WAITING",
    createdAt: NOW, expiresAt: NOW + 72 * H1_MS, price: 1, entry: 1.2,
    trigger: { level: 1.2, rule: "закрытие 1H > 1.2000 (хай базы)" },
    invalidation: { level: 1.15, rule: "ниже середины базы" },
    stopPct: 4.17, stopAtr: 1, atrLabel: "ATR 1D",
    tp1: { price: 1.4, label: "1D свинг" }, rr1: 4, metrics: [], flags: [], sources: "", sortKey, ...over,
  };
}

const ok = (name: string): Check => ({ name, ok: true, fact: `${name} факт`, need: "порог" });
const bad = (name: string): Check => ({ name, ok: false, fact: `${name} факт`, need: "порог" });
const veto = (name: string): Check => ({ name, ok: false, veto: true, fact: `${name} факт`, need: "порог" });

function assessment(symbol: string, failedNames: string[], opts: { list?: "A" | "B"; sortKey?: number; veto?: boolean; hard?: boolean } = {}): Assessment {
  const list = opts.list ?? "A";
  const checks = ["База", "Объём", "Funding", "ΔOI", "R:R", "Стоп"].map((n) => (failedNames.includes(n) ? bad(n) : ok(n)));
  if (opts.veto) checks.push(veto("Вынос над базой"));
  if (opts.hard) return { symbol, list, checks, hardStop: { reason: "нет данных OI", kind: "reject" } };
  return { symbol, list, checks, card: card(symbol, list, opts.sortKey ?? 1) };
}

const meta: BriefMeta = { now: NOW, tickers: 100, universeA: 60, universeB: 20, btc: { trend1d: "UP", trend4h: "DOWN", change24hPct: -1.2, price: 50000 } };

describe("Бриф: статусы", () => {
  it("0 непройденных → 🟢, 1–2 → 🟡, 3 → нет, veto → нет, прерванная оценка → нет", () => {
    assert.equal(briefStatus(assessment("A0", [])), "READY");
    assert.equal(briefStatus(assessment("A1", ["Объём"])), "WATCH");
    assert.equal(briefStatus(assessment("A2", ["Объём", "R:R"])), "WATCH");
    assert.equal(briefStatus(assessment("A3", ["Объём", "R:R", "Стоп"])), null);
    assert.equal(briefStatus(assessment("AV", ["Объём"], { veto: true })), null);
    assert.equal(briefStatus(assessment("AV0", [], { veto: true })), null);
    assert.equal(briefStatus(assessment("AH", [], { hard: true })), null);
  });

  it("строка фильтра: факт против порога", () => {
    assert.equal(formatCheck({ name: "RVOL", ok: false, fact: "RVOL 1H 1.80x", need: "≥2.5x" }), "❌ RVOL 1H 1.80x (нужно ≥2.5x)");
    assert.equal(formatCheck({ name: "RVOL", ok: true, fact: "RVOL 1H 3.10x", need: "≥2.5x" }), "✅ RVOL 1H 3.10x (нужно ≥2.5x)");
    assert.match(formatCheck(veto("BTC")), /^⛔/);
  });

  it("стоп шире 8% (по умолчанию) — непройденный фильтр: ракета становится 🟡, не 🟢", () => {
    const strict = testConfig({ A_MAX_STOP_PCT: "8" }).listA;
    const { d1, h1 } = rocketCandles();
    const a = assessRocket(
      { ticker: ticker("AAA-USDT", 3e6, 1.18), candles1d: d1, candles1h: h1, deltaOiPct: 5, fundingRate: 0.0001,
        candleSource: "Binance", oiSource: "OI Binance", divergenceThresholdPct: 0.5, now: NOW },
      strict
    );
    assert.equal(briefStatus(a), "WATCH");
    const stop = a.checks.find((c) => c.name === "Стоп")!;
    assert.equal(stop.ok, false);
    assert.match(stop.fact, /стоп 8\.33%/);
  });
});

describe("Бриф: отбор", () => {
  it("все 🟢 + не больше 3 🟡 на список; 🟡 сортируются по числу провалов, затем по ключу", () => {
    const A = [
      assessment("R1", [], { sortKey: 2 }),
      assessment("W2a", ["Объём", "R:R"], { sortKey: 9 }),
      assessment("W1a", ["Объём"], { sortKey: 1 }),
      assessment("W1b", ["R:R"], { sortKey: 5 }),
      assessment("W2b", ["Объём", "Стоп"], { sortKey: 3 }),
      assessment("X3", ["Объём", "R:R", "Стоп"]),
    ];
    const sel = selectBrief(A, [], cfg);
    assert.deepEqual(sel.A.map((i) => i.card.symbol), ["R1", "W1b", "W1a", "W2a"]);
    assert.equal(sel.readyCount, 1);
    assert.equal(sel.watchCount, 3);
    assert.equal(sel.nearest, undefined);
  });

  it("монета не попадает в оба списка: при равенстве — B, 🟢 важнее 🟡, меньше провалов важнее", () => {
    const tie = selectBrief([assessment("DUP", [])], [assessment("DUP", [], { list: "B" })], cfg);
    assert.deepEqual([tie.A.length, tie.B.length], [0, 1]);
    const readyA = selectBrief([assessment("DUP", [])], [assessment("DUP", ["R:R"], { list: "B" })], cfg);
    assert.deepEqual([readyA.A.length, readyA.B.length], [1, 0]);
    const fewer = selectBrief([assessment("DUP", ["Объём", "R:R"])], [assessment("DUP", ["R:R"], { list: "B" })], cfg);
    assert.deepEqual([fewer.A.length, fewer.B.length], [0, 1]);
    assert.equal(fewer.watchCount, 1);
  });

  it("пустой бриф: шапка, «готовых и близких нет», ближайший кандидат с провалами", () => {
    const sel = selectBrief([assessment("FAR", ["Объём", "R:R", "Стоп"]), assessment("VET", [], { veto: true })], [], cfg);
    assert.equal(sel.A.length + sel.B.length, 0);
    assert.equal(sel.nearest?.assessment.symbol, "FAR");
    const text = toPlain(briefBlocks(sel, meta).join("\n\n"));
    assert.match(text, /SENTINEL · бриф 03\.12 15:30 МСК/);
    assert.match(text, /Готовых и близких нет/);
    assert.match(text, /Ближайший: FAR · A · LONG — не пройдено 3/);
  });

  it("пустой бриф без кандидатов с уровнями — пишет топ причин отказа", () => {
    const sel = selectBrief([assessment("H", [], { hard: true })], [], cfg);
    const text = toPlain(briefBlocks(sel, { ...meta, topRejections: "Список A: нет базы — 40" }).join("\n"));
    assert.match(text, /Ни одна монета не дошла до расчёта уровней/);
    assert.match(text, /нет базы — 40/);
  });

  it("блок монеты: уровни, ход мысли по каждому фильтру, вывод «станет 🟢, если»", () => {
    const sel = selectBrief([assessment("W1", ["Объём"])], [], cfg);
    const text = toPlain(briefBlocks(sel, meta).join("\n"));
    assert.match(text, /🟡 W1 · A · LONG/);
    assert.match(text, /Инвалидация: < 1\.1500/);
    assert.match(text, /❌ Объём факт \(нужно порог\)/);
    assert.match(text, /✅ R:R факт/);
    assert.match(conclusion(sel.A[0]!), /станет 🟢, если: Объём: порог; закрытие 1H > 1\.2000/);
  });
});

describe("Бриф: повторы и журнал", () => {
  const brief = (j: Journal, list: Assessment[], now: number) => {
    const sel = selectBrief(list, [], cfg);
    recordBrief(j, sel, now, cfg.brief);
    return sel;
  };

  it("день 1 → день 2 при повторе через 24ч: новой записи нет, видно, что изменилось", () => {
    const j: Journal = { version: 1, entries: [] };
    const s1 = brief(j, [assessment("REP", ["Объём", "R:R"])], NOW);
    assert.equal(s1.A[0]!.repeatDay, 1);
    assert.equal(j.entries.length, 1);
    const s2 = brief(j, [assessment("REP", ["R:R"])], NOW + 24 * H1_MS);
    assert.equal(s2.A[0]!.repeatDay, 2);
    assert.deepEqual(s2.A[0]!.changed, ["Объём ❌→✅"]);
    assert.equal(j.entries.length, 1, "повтор не создаёт новую запись");
    assert.equal(j.entries[0]!.appearances!.length, 2);
    const text = toPlain(briefBlocks(s2, meta).join("\n"));
    assert.match(text, /повтор, день 2/);
    assert.match(text, /Изменилось: Объём ❌→✅/);
  });

  it("🟡 стал 🟢 при активной записи → новая запись с новыми уровнями, старая помечена", () => {
    const j: Journal = { version: 1, entries: [] };
    brief(j, [assessment("UP", ["Объём"])], NOW);
    const later = NOW + 24 * H1_MS;
    const a = assessment("UP", []);
    a.card = card("UP", "A", 1, { id: `A:UP:${later}`, createdAt: later, expiresAt: later + 72 * H1_MS });
    const s = brief(j, [a], later);
    assert.equal(j.entries.length, 2);
    assert.equal(j.entries[0]!.supersededBy, `A:UP:${later}`);
    assert.equal(j.entries[1]!.briefStatus, "READY");
    assert.equal(s.A[0]!.repeatDay, 2);
    assert.equal(s.A[0]!.changed![0], "статус 🟡→🟢");
  });

  it("перерыв больше 36ч — снова день 1; истёкший TTL — новая запись", () => {
    const j: Journal = { version: 1, entries: [] };
    brief(j, [assessment("GAP", ["Объём"])], NOW);
    const later = NOW + 80 * H1_MS;
    const a = assessment("GAP", ["Объём"]);
    a.card = card("GAP", "A", 1, { id: `A:GAP:${later}`, createdAt: later, expiresAt: later + 72 * H1_MS });
    const s = brief(j, [a], later);
    assert.equal(s.A[0]!.repeatDay, 1);
    assert.equal(j.entries.length, 2);
  });
});

describe("Бриф: отчёт и разбиение", () => {
  const out = (resultR: number, triggered = true): Outcome => ({
    horizonH: 72, evaluatedAt: NOW, triggered, first: resultR < 0 ? "INVALIDATION" : "TP1",
    hitTp1: resultR > 0, hitTp2: false, hitInvalidation: resultR < 0, mfeR: 0, maeR: 0, resultR,
    expiredWithoutTrigger: !triggered, candles: 0, source: "",
  });

  it("ожидание в R отдельно по 🟢 и 🟡, 🟡 — по каждому непройденному фильтру", () => {
    const j: Journal = {
      version: 1,
      entries: [
        { card: card("R"), sentToTelegram: true, briefStatus: "READY", failed: [], outcome72: out(2) },
        { card: card("W1"), sentToTelegram: true, briefStatus: "WATCH", failed: ["Объём"], outcome72: out(3) },
        { card: card("W2"), sentToTelegram: true, briefStatus: "WATCH", failed: ["Объём", "R:R"], outcome72: out(-1) },
        { card: card("W3"), sentToTelegram: true, briefStatus: "WATCH", failed: ["R:R"], outcome72: out(0, false) },
      ],
    };
    const r = briefReport(j, 72);
    const ready = r.byStatus.find((x) => x.group === "READY")!;
    const watch = r.byStatus.find((x) => x.group === "WATCH")!;
    assert.equal(ready.avgR, 2);
    assert.equal(watch.entries, 3);
    assert.equal(watch.triggered, 2);
    assert.equal(watch.avgR, 1);
    const vol = r.watchByFilter.find((x) => x.group === "Объём")!;
    const rr = r.watchByFilter.find((x) => x.group === "R:R")!;
    assert.equal(vol.sumR, 2);
    assert.equal(rr.triggered, 1);
    assert.equal(rr.expired, 1);
  });

  it("сообщения не длиннее лимита, блоки не рвутся", () => {
    const blocks = ["a".repeat(30), "b".repeat(30), "c".repeat(30)];
    const msgs = splitMessages(blocks, 70);
    assert.equal(msgs.length, 2);
    assert.ok(msgs.every((m) => m.length <= 70));
    assert.ok(msgs[0]!.endsWith("b".repeat(30)));
  });
});

describe("Бриф: расписание loop", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 11, 5, h - 3, m); // время МСК → UTC

  it("07:00 МСК — бриф, один раз за день", () => {
    assert.equal(mskParts(at(7, 5)).hour, 7);
    assert.equal(loopAction(at(7, 1), 7, undefined, undefined, 5).action, "brief");
    assert.equal(loopAction(at(7, 30), 7, at(7, 1), undefined, 5).action, "idle");
    assert.equal(loopAction(at(7, 1), 7, at(7, 1) - 24 * H1_MS, undefined, 5).action, "brief");
  });

  it("за 1–5 часов до брифа — прогрев OI раз в час, в остальное время — ничего", () => {
    const w = loopAction(at(3, 2), 7, undefined, undefined, 5);
    assert.equal(w.action, "warmup");
    assert.equal(loopAction(at(3, 40), 7, undefined, w.hourKey, 5).action, "idle");
    assert.equal(loopAction(at(1, 0), 7, undefined, undefined, 5).action, "idle");
    assert.equal(loopAction(at(12, 0), 7, undefined, undefined, 5).action, "idle");
  });
});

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

describe("Бриф: интеграция", () => {
  it("рынок без кандидатов → бриф всё равно уходит в Telegram, журнал помнит время брифа", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-brief-"));
    const c = testConfig({ JOURNAL_PATH: join(dir, "journal.json"), THROTTLE_DELAY_MS: "0" });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fetchFn = (async (input: string | URL | Request) => {
      const p = new URL(String(input)).pathname;
      if (p === "/openApi/swap/v2/quote/ticker") {
        return json({ code: 0, data: [{ symbol: "BTC-USDT", lastPrice: "50000", quoteVolume: "9000000000", priceChangePercent: "0", bidPrice: "49999", askPrice: "50001" }] });
      }
      if (p === "/openApi/swap/v2/quote/premiumIndex") return json({ code: 0, data: [] });
      if (p === "/fapi/v1/ticker/price") return json([]);
      return json({ code: -1, msg: "нет мока" }, 400);
    }) as typeof fetch;
    const notifier = new FakeNotifier();
    const r = await runBriefCommand(c, { telegram: true, md: new MarketData(c, fetchFn), notifier, now: NOW, log: () => {} });
    assert.equal(notifier.sent.length, 1);
    assert.match(notifier.sent[0]!, /SENTINEL · бриф/);
    assert.match(notifier.sent[0]!, /Готовых и близких нет/);
    assert.equal(r.sent, 1);
    assert.equal(loadJournal(c.journalPath).lastBriefAt, NOW);
  });
});
