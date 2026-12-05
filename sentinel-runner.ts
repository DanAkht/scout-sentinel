/**
 * sentinel-runner.ts — команды Scout Sentinel (ТЗ 1.2, п. 9; ТЗ v2.1 — бриф):
 *  - runBriefCommand: скан → бриф 🟢/🟡 с ходом мысли → журнал (+ Telegram по флагу);
 *  - runReportCommand: ожидание в R по статусам и по непройденным фильтрам;
 *  - runScanCommand: один проход по спискам A/B → консоль + журнал (+ Telegram по флагу);
 *  - runCheckCommand: оценка карточек журнала через 24ч / 72ч;
 *  - SentinelLoop: бриф раз в сутки в BRIEF_HOUR_MSK, check каждые CHECK_INTERVAL_SEC (режим VPS).
 * Прежний отбор (ядро SUI/SEI/TIA + топ-15 по объёму, скопированный у бота) удалён.
 * Только чтение рынка: торговых ключей и эндпоинтов ордеров нет.
 */
import type { SentinelConfig } from "./config.js";
import { formatCard } from "./card.js";
import {
  addCards, briefReport, evaluateOutcome, formatBriefReport, formatSummary, loadJournal, saveJournal, summarize,
} from "./journal.js";
import { MarketData } from "./market-data.js";
import { runScan, summarizeRejections, type ScanReport } from "./scan.js";
import { closedCandles, D1_MS, H1_MS, H4_MS, trendOf } from "./indicators.js";
import { briefBlocks, recordBrief, selectBrief, splitMessages, toPlain, type BriefSelection, type BtcContext } from "./brief.js";

type TelegramSettings = Pick<
  SentinelConfig,
  "telegramEnabled" | "telegramChatId" | "telegramBotToken" | "lovableApiKey" | "telegramApiKey" | "gatewayUrl"
>;

export class TelegramNotifier {
  constructor(private readonly config: TelegramSettings, private readonly fetchFn: typeof fetch = fetch) {}

  get configured(): boolean {
    return (
      this.config.telegramEnabled &&
      !!this.config.telegramChatId &&
      (!!this.config.telegramBotToken || (!!this.config.lovableApiKey && !!this.config.telegramApiKey))
    );
  }

  async sendMessage(text: string, parseMode: "HTML" | "Markdown" = "HTML"): Promise<boolean> {
    if (!this.configured) {
      console.log(`[Telegram не настроен] ${text.slice(0, 80)}...`);
      return false;
    }
    try {
      let url: string;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.config.telegramBotToken) {
        url = `https://api.telegram.org/bot${this.config.telegramBotToken}/sendMessage`;
      } else {
        url = `${this.config.gatewayUrl}/sendMessage`;
        headers["Authorization"] = `Bearer ${this.config.lovableApiKey}`;
        headers["X-Connection-Api-Key"] = this.config.telegramApiKey!;
      }
      const res = await this.fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          chat_id: this.config.telegramChatId,
          text,
          parse_mode: parseMode,
          disable_web_page_preview: true,
        }),
      });
      if (!res.ok) {
        console.error(`[Telegram] HTTP ${res.status}: ${await res.text()}`);
        return false;
      }
      return true;
    } catch (e) {
      console.error(`[Telegram] Сбой сети: ${(e as Error).message}`);
      return false;
    }
  }
}

export interface ScanCommandResult {
  report: ScanReport;
  added: number;
  duplicates: number;
  sent: number;
}

/** Один скан: карточки в консоль и журнал; при telegram=true — новые карточки в Telegram. */
export async function runScanCommand(
  cfg: SentinelConfig,
  opts: { telegram: boolean; md?: MarketData; notifier?: TelegramNotifier; now?: number; log?: (s: string) => void } = { telegram: false }
): Promise<ScanCommandResult> {
  const log = opts.log ?? console.log;
  const md = opts.md ?? new MarketData(cfg);
  const now = opts.now ?? Date.now();
  const report = await runScan(cfg, md, now);

  const journal = loadJournal(cfg.journalPath);
  const cards = [...report.cardsA, ...report.cardsB];
  const { added, duplicates } = addCards(journal, cards, now, cfg.dedupeHours);

  log(`Скан ${new Date(now).toISOString()} · тикеров ${report.tickers} · кандидатов A ${report.universeA}, B ${report.universeB} · ${Math.round(report.durationMs / 1000)}с`);
  for (const list of ["A", "B"] as const) {
    const listCards = list === "A" ? report.cardsA : report.cardsB;
    const overflow = list === "A" ? report.overflowA : report.overflowB;
    log(`\n=== Список ${list === "A" ? "A · Ракеты до разгона" : "B · Ликвидные свинг-сетапы"}: ${listCards.length} карточ.${overflow ? ` (+${overflow} не влезли в лимит)` : ""} ===`);
    for (const c of listCards) {
      const dup = duplicates.includes(c);
      log(`\n${formatCard(c)}${dup ? "\n(такая карточка уже была за последние ${cfg.dedupeHours}ч — не добавлена)" : ""}`);
    }
  }
  log(`\nПричины отказов (топ):\n${summarizeRejections(report.rejections)}`);

  let sent = 0;
  if (opts.telegram) {
    const notifier = opts.notifier ?? new TelegramNotifier(cfg);
    for (const card of added) {
      if (await notifier.sendMessage(formatCard(card, true))) {
        sent++;
        const e = journal.entries.find((x) => x.card.id === card.id);
        if (e) e.sentToTelegram = true;
      }
    }
    if (added.length === 0) {
      await notifier.sendMessage(
        `<b>SCOUT SENTINEL · скан</b>\nНовых карточек нет (A: ${report.cardsA.length}, B: ${report.cardsB.length}, повторов ${duplicates.length}).`
      );
    }
  }
  saveJournal(cfg.journalPath, journal);
  log(`\nЖурнал: добавлено ${added.length}, повторов ${duplicates.length}${opts.telegram ? `, отправлено в Telegram ${sent}` : ""} → ${cfg.journalPath}`);
  return { report, added: added.length, duplicates: duplicates.length, sent };
}

/** Оценка журнала: для карточек, у которых прошло 24ч / 72ч и оценки ещё нет. */
export async function runCheckCommand(
  cfg: SentinelConfig,
  opts: { md?: MarketData; now?: number; log?: (s: string) => void } = {}
): Promise<{ evaluated: number; summary: string }> {
  const log = opts.log ?? console.log;
  const md = opts.md ?? new MarketData(cfg);
  const now = opts.now ?? Date.now();
  const journal = loadJournal(cfg.journalPath);
  let evaluated = 0;

  for (const e of journal.entries) {
    const need24 = !e.outcome24 && now >= e.card.createdAt + 24 * H1_MS;
    const need72 = !e.outcome72 && now >= e.card.createdAt + 72 * H1_MS;
    if (!need24 && !need72) continue;
    try {
      const limit = need72 ? 72 * 12 + 2 : 24 * 12 + 2;
      const { candles, source } = await md.candles5mSince(e.card.symbol, e.card.createdAt, limit);
      if (need24) e.outcome24 = evaluateOutcome(e.card, candles, 24, source);
      if (need72) e.outcome72 = evaluateOutcome(e.card, candles, 72, source);
      evaluated++;
    } catch (err) {
      log(`[check] ${e.card.symbol}: ошибка данных — ${(err as Error).message}`);
    }
  }
  saveJournal(cfg.journalPath, journal);
  const summary =
    `${formatSummary(summarize(journal, 24))}\n${formatSummary(summarize(journal, 72))}\n\n` +
    `${formatBriefReport(briefReport(journal, 24))}\n${formatBriefReport(briefReport(journal, 72))}`;
  log(`Оценено карточек: ${evaluated}\n${summary}`);
  return { evaluated, summary };
}

export interface BriefCommandResult {
  report: ScanReport;
  selection: BriefSelection;
  messages: string[];
  sent: number;
  added: number;
  updated: number;
}

async function btcContext(md: MarketData, now: number): Promise<BtcContext> {
  try {
    const d1 = closedCandles((await md.candles("BTC-USDT", "1d", 60, now)).candles, D1_MS, now);
    const h4 = closedCandles((await md.candles("BTC-USDT", "4h", 120, now)).candles, H4_MS, now);
    const last = h4[h4.length - 1];
    const prev = h4[h4.length - 7];
    return {
      trend1d: d1.length >= 25 ? trendOf(d1) : undefined,
      trend4h: h4.length >= 25 ? trendOf(h4) : undefined,
      price: last?.close,
      change24hPct: last && prev ? ((last.close - prev.close) / prev.close) * 100 : undefined,
    };
  } catch {
    return {};
  }
}

/** Утренний бриф (ТЗ v2.1): приходит всегда, даже если готовых сетапов нет. */
export async function runBriefCommand(
  cfg: SentinelConfig,
  opts: { telegram: boolean; md?: MarketData; notifier?: TelegramNotifier; now?: number; log?: (s: string) => void } = { telegram: false }
): Promise<BriefCommandResult> {
  const log = opts.log ?? console.log;
  const md = opts.md ?? new MarketData(cfg);
  const now = opts.now ?? Date.now();
  const report = await runScan(cfg, md, now);
  const selection = selectBrief(report.assessmentsA, report.assessmentsB, cfg);

  const journal = loadJournal(cfg.journalPath);
  const { added, updated } = recordBrief(journal, selection, now, cfg.brief);

  const btc = await btcContext(md, now);
  const blocks = briefBlocks(selection, {
    now,
    tickers: report.tickers,
    universeA: report.universeA,
    universeB: report.universeB,
    btc,
    topRejections: summarizeRejections(report.rejections, 3),
  });
  const messages = splitMessages(blocks, cfg.brief.maxMessageChars);
  log(toPlain(messages.join("\n\n")));

  let sent = 0;
  if (opts.telegram) {
    const notifier = opts.notifier ?? new TelegramNotifier(cfg);
    for (const m of messages) if (await notifier.sendMessage(m)) sent++;
    if (sent === messages.length) {
      for (const it of [...selection.A, ...selection.B]) {
        const e = journal.entries.find((x) => x.card.id === it.card.id);
        if (e) e.sentToTelegram = true;
      }
    }
  }
  saveJournal(cfg.journalPath, journal);
  log(`\nЖурнал: новых записей ${added}, повторов ${updated}${opts.telegram ? `, сообщений в Telegram ${sent}/${messages.length}` : ""} → ${cfg.journalPath}`);
  return { report, selection, messages, sent, added, updated };
}

/** Отчёт: ожидание в R по 🟢 / 🟡 и по непройденным фильтрам (24ч и 72ч). */
export function runReportCommand(cfg: SentinelConfig, opts: { log?: (s: string) => void } = {}): string {
  const log = opts.log ?? console.log;
  const journal = loadJournal(cfg.journalPath);
  const text = `${formatBriefReport(briefReport(journal, 24))}\n\n${formatBriefReport(briefReport(journal, 72))}`;
  log(text);
  return text;
}

/** Час и дата по Москве (UTC+3, без перехода на летнее время). */
export function mskParts(ts: number): { hour: number; day: string } {
  const d = new Date(ts + 3 * H1_MS);
  return { hour: d.getUTCHours(), day: d.toISOString().slice(0, 10) };
}

/**
 * Решение одного тика loop: пора ли бриф, прогрев OI или ничего.
 * Прогрев: тихий скан в часы перед брифом, чтобы трекер OI BingX набрал историю
 * для пар без Binance (окно OI_WINDOW_HOURS).
 */
export function loopAction(
  now: number,
  briefHourMsk: number,
  lastBriefAt: number | undefined,
  lastWarmHourKey: string | undefined,
  warmupHours: number
): { action: "brief" | "warmup" | "idle"; hourKey: string } {
  const { hour, day } = mskParts(now);
  const hourKey = `${day}T${hour}`;
  if (hour === briefHourMsk) {
    const done = lastBriefAt !== undefined && mskParts(lastBriefAt).day === day && mskParts(lastBriefAt).hour === briefHourMsk;
    return { action: done ? "idle" : "brief", hourKey };
  }
  const hoursBefore = (briefHourMsk - hour + 24) % 24;
  if (hoursBefore >= 1 && hoursBefore <= warmupHours && lastWarmHourKey !== hourKey) return { action: "warmup", hourKey };
  return { action: "idle", hourKey };
}

/** Режим VPS: бриф раз в сутки, check по расписанию, прогрев OI, Circuit Breaker, graceful shutdown. */
export class SentinelLoop {
  private running = false;
  private failures = 0;
  private lastCheck = 0;
  private lastWarmHourKey: string | undefined;
  private readonly md: MarketData;
  private readonly notifier: TelegramNotifier;
  private wake: (() => void) | undefined;

  constructor(private readonly cfg: SentinelConfig) {
    this.md = new MarketData(cfg); // общий трекер OI между циклами
    this.notifier = new TelegramNotifier(cfg);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    process.once("SIGINT", () => this.stop());
    process.once("SIGTERM", () => this.stop());
    const hh = String(this.cfg.brief.hourMsk).padStart(2, "0");
    await this.notifier.sendMessage(
      `🚀 <b>SCOUT SENTINEL · loop запущен</b>\nБриф каждый день в ${hh}:00 МСК, оценка журнала каждые ${Math.round(this.cfg.checkIntervalSec / 60)} мин.`
    );
    const warmupHours = this.cfg.oiWindowHours + 1;

    while (this.running) {
      try {
        const now = Date.now();
        const journal = loadJournal(this.cfg.journalPath);
        const step = loopAction(now, this.cfg.brief.hourMsk, journal.lastBriefAt, this.lastWarmHourKey, warmupHours);
        if (step.action === "brief") {
          await runBriefCommand(this.cfg, { telegram: true, md: this.md, notifier: this.notifier, now });
        } else if (step.action === "warmup") {
          await runScan(this.cfg, this.md, now); // тихо: только снимки OI BingX
          this.lastWarmHourKey = step.hourKey;
        }
        if (Date.now() - this.lastCheck >= this.cfg.checkIntervalSec * 1000) {
          await runCheckCommand(this.cfg, { md: this.md });
          this.lastCheck = Date.now();
        }
        this.failures = 0;
      } catch (err) {
        this.failures++;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[loop] ошибка цикла (${this.failures} подряд): ${msg}`);
        if (this.failures >= this.cfg.circuitBreakerThreshold) {
          await this.notifier.sendMessage(`⚠️ <b>SCOUT SENTINEL · Circuit Breaker</b>\n${this.failures} сбоев подряд: <code>${msg}</code>`);
          await this.sleep(10 * 60_000);
        }
      }
      await this.sleep(60_000);
    }
    await this.notifier.sendMessage("🛑 <b>SCOUT SENTINEL · loop остановлен</b>");
  }

  stop(): void {
    this.running = false;
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (!this.running) return resolve();
      const t = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }
}
