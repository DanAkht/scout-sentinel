/**
 * sentinel-runner.ts — команды Scout Sentinel (ТЗ 1.2, п. 9):
 *  - runScanCommand: один проход по спискам A/B → консоль + журнал (+ Telegram по флагу);
 *  - runCheckCommand: оценка карточек журнала через 24ч / 72ч;
 *  - SentinelLoop: scan по SCAN_INTERVAL_SEC + check по CHECK_INTERVAL_SEC (режим VPS).
 * Прежний отбор (ядро SUI/SEI/TIA + топ-15 по объёму, скопированный у бота) удалён.
 * Только чтение рынка: торговых ключей и эндпоинтов ордеров нет.
 */
import type { SentinelConfig } from "./config.js";
import { formatCard } from "./card.js";
import { addCards, evaluateOutcome, formatSummary, loadJournal, saveJournal, summarize } from "./journal.js";
import { MarketData } from "./market-data.js";
import { runScan, summarizeRejections, type ScanReport } from "./scan.js";
import { H1_MS } from "./indicators.js";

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
  const summary = `${formatSummary(summarize(journal, 24))}\n${formatSummary(summarize(journal, 72))}`;
  log(`Оценено карточек: ${evaluated}\n${summary}`);
  return { evaluated, summary };
}

/** Режим VPS: цикл scan/check, Circuit Breaker на ошибки API, graceful shutdown. */
export class SentinelLoop {
  private running = false;
  private failures = 0;
  private cycles = 0;
  private lastCheck = 0;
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
    await this.notifier.sendMessage(
      `🚀 <b>SCOUT SENTINEL · loop запущен</b>\nСписки A/B, скан каждые ${Math.round(this.cfg.scanIntervalSec / 60)} мин, оценка журнала каждые ${Math.round(this.cfg.checkIntervalSec / 60)} мин.`
    );

    while (this.running) {
      const started = Date.now();
      try {
        this.cycles++;
        await runScanCommand(this.cfg, { telegram: true, md: this.md, notifier: this.notifier });
        if (Date.now() - this.lastCheck >= this.cfg.checkIntervalSec * 1000) {
          await runCheckCommand(this.cfg, { md: this.md });
          this.lastCheck = Date.now();
        }
        this.failures = 0;
        if (this.cycles % this.cfg.heartbeatEveryCycles === 0) {
          await this.notifier.sendMessage(`💓 <b>SCOUT SENTINEL · heartbeat #${this.cycles}</b>`);
        }
      } catch (err) {
        this.failures++;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[loop] ошибка цикла (${this.failures} подряд): ${msg}`);
        if (this.failures >= this.cfg.circuitBreakerThreshold) {
          await this.notifier.sendMessage(`⚠️ <b>SCOUT SENTINEL · Circuit Breaker</b>\n${this.failures} сбоев подряд: <code>${msg}</code>`);
          await this.sleep(60_000);
        }
      }
      const wait = Math.max(this.cfg.scanIntervalSec * 1000 - (Date.now() - started), 5_000);
      await this.sleep(wait);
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
