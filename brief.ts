/**
 * brief.ts — утренний бриф (ТЗ v2.1): отбор 🟢/🟡, повторы, текст, запись в журнал.
 * Только чтение рынка. Ничего не торгует.
 */
import type { BriefConfig, SentinelConfig } from "./config.js";
import { fmtPrice, type SentinelCard } from "./card.js";
import {
  briefStatus, failedChecks, formatCheck, vetoChecks, type Assessment, type BriefStatus, type Check,
} from "./assess.js";
import type { Appearance, Journal, JournalEntry } from "./journal.js";
import { H1_MS, type Trend } from "./indicators.js";

export interface BriefItem {
  assessment: Assessment;
  card: SentinelCard;
  status: BriefStatus;
  failed: Check[];
  /** Заполняется recordBrief: повтор и что изменилось с прошлого появления. */
  repeatDay?: number | undefined;
  changed?: string[] | undefined;
}

export interface BriefSelection {
  A: BriefItem[];
  B: BriefItem[];
  readyCount: number;
  watchCount: number;
  overflowReady: number;
  /** Для пустого брифа: ближайший кандидат (меньше всего непройденных фильтров, без veto). */
  nearest?: { assessment: Assessment; failed: Check[] } | undefined;
}

function toItem(a: Assessment, maxWatchFailed: number): BriefItem | null {
  const status = briefStatus(a, maxWatchFailed);
  if (!status || !a.card) return null;
  return { assessment: a, card: a.card, status, failed: failedChecks(a) };
}

function byList(items: BriefItem[], list: "A" | "B", cfg: SentinelConfig): { items: BriefItem[]; overflow: number } {
  const ready = items.filter((i) => i.status === "READY");
  const watch = items.filter((i) => i.status === "WATCH");
  const key = (i: BriefItem) => i.card.sortKey;
  ready.sort((a, b) => key(b) - key(a) || (a.card.sortKey2 ?? 0) - (b.card.sortKey2 ?? 0));
  watch.sort((a, b) => a.failed.length - b.failed.length || key(b) - key(a) || (a.card.sortKey2 ?? 0) - (b.card.sortKey2 ?? 0));
  const maxReady = list === "A" ? cfg.listA.maxCards : cfg.listB.maxCards;
  return {
    items: [...ready.slice(0, maxReady), ...watch.slice(0, cfg.brief.watchPerList)],
    overflow: Math.max(0, ready.length - maxReady),
  };
}

/** Лучший из двух вариантов одной монеты: 🟢 важнее 🟡, затем меньше провалов; при равенстве — B (ликвиднее). */
function better(x: BriefItem, y: BriefItem): BriefItem {
  if (x.status !== y.status) return x.status === "READY" ? x : y;
  if (x.failed.length !== y.failed.length) return x.failed.length < y.failed.length ? x : y;
  return x.card.list === "B" ? x : y;
}

/**
 * Отбор в бриф: все 🟢 (до лимита карточек списка) + до N 🟡 на список.
 * С v4.1 монета из топа может оцениваться и в A, и в B — в бриф идёт только лучший вариант.
 */
export function selectBrief(assessmentsA: readonly Assessment[], assessmentsB: readonly Assessment[], cfg: SentinelConfig): BriefSelection {
  const maxF = cfg.brief.maxWatchFailed;
  const itemsA = assessmentsA.map((x) => toItem(x, maxF)).filter((x): x is BriefItem => !!x);
  const itemsB = assessmentsB.map((x) => toItem(x, maxF)).filter((x): x is BriefItem => !!x);
  const best = new Map<string, BriefItem>();
  for (const it of [...itemsA, ...itemsB]) {
    const prev = best.get(it.card.symbol);
    best.set(it.card.symbol, prev ? better(prev, it) : it);
  }
  const keep = (it: BriefItem) => best.get(it.card.symbol) === it;
  const a = byList(itemsA.filter(keep), "A", cfg);
  const b = byList(itemsB.filter(keep), "B", cfg);
  const all = [...a.items, ...b.items];
  const sel: BriefSelection = {
    A: a.items,
    B: b.items,
    readyCount: all.filter((i) => i.status === "READY").length,
    watchCount: all.filter((i) => i.status === "WATCH").length,
    overflowReady: a.overflow + b.overflow,
  };
  if (all.length === 0) {
    const candidates = [...assessmentsA, ...assessmentsB]
      .filter((x) => x.card && !x.hardStop && vetoChecks(x).length === 0)
      .map((x) => ({ assessment: x, failed: failedChecks(x) }))
      .sort((p, q) => p.failed.length - q.failed.length || (q.assessment.card!.sortKey - p.assessment.card!.sortKey));
    sel.nearest = candidates[0];
  }
  return sel;
}

/* ---------------- Повторы и журнал ---------------- */

const sameSetup = (e: JournalEntry, c: SentinelCard) =>
  e.card.symbol === c.symbol && e.card.list === c.list && e.card.direction === c.direction;

const mskDay = (ts: number) => new Date(ts + 3 * H1_MS).toISOString().slice(0, 10);

function lastAppearance(e: JournalEntry): Appearance | undefined {
  const apps = e.appearances ?? [];
  return apps[apps.length - 1];
}

/**
 * Пишет бриф в журнал и проставляет повторы.
 *  - Повтор: тот же сетап (монета + список + направление) был в брифе не раньше repeatGapHours назад → день N+1.
 *  - Активная запись (TTL не истёк) и статус не вырос до 🟢 → новой записи нет, добавляется появление.
 *  - 🟡 стал 🟢 при активной записи → новая запись с новыми уровнями, старая помечается supersededBy.
 *  - Иначе — новая запись.
 */
export function recordBrief(journal: Journal, sel: BriefSelection, now: number, cfg: BriefConfig): { added: number; updated: number } {
  let added = 0;
  let updated = 0;
  for (const item of [...sel.A, ...sel.B]) {
    const c = item.card;
    const prevEntries = journal.entries.filter((e) => sameSetup(e, c) && e.appearances?.length);
    const prev = prevEntries.sort((x, y) => (lastAppearance(y)?.at ?? 0) - (lastAppearance(x)?.at ?? 0))[0];
    const prevApp = prev ? lastAppearance(prev) : undefined;
    const isRepeat = !!prevApp && now - prevApp.at <= cfg.repeatGapHours * H1_MS && now > prevApp.at;
    // День считается по календарю МСК: повторный прогон в тот же день номер не увеличивает.
    const sameDay = isRepeat && mskDay(prevApp!.at) === mskDay(now);
    const day = isRepeat ? (sameDay ? prevApp!.day : prevApp!.day + 1) : 1;
    item.repeatDay = day;
    if (isRepeat) {
      const before = new Map(prevApp!.checks.map((x) => [x.name, x.ok]));
      item.changed = item.assessment.checks
        .filter((x) => before.has(x.name) && before.get(x.name) !== x.ok)
        .map((x) => `${x.name} ${before.get(x.name) ? "✅" : "❌"}→${x.ok ? "✅" : "❌"}`);
      if (prevApp!.status !== item.status) {
        item.changed.unshift(`статус ${prevApp!.status === "READY" ? "🟢" : "🟡"}→${item.status === "READY" ? "🟢" : "🟡"}`);
      }
    }
    const app: Appearance = {
      at: now,
      status: item.status,
      day,
      failed: item.failed.map((f) => f.name),
      checks: item.assessment.checks.map((x) => ({ name: x.name, ok: x.ok })),
    };
    const active = prev && now < prev.card.expiresAt && !prev.supersededBy;
    const upgraded = active && prev!.briefStatus === "WATCH" && item.status === "READY";
    if (active && !upgraded) {
      prev!.appearances!.push(app);
      updated++;
      continue;
    }
    if (upgraded) prev!.supersededBy = c.id;
    journal.entries.push({
      card: c,
      sentToTelegram: false,
      briefStatus: item.status,
      checks: item.assessment.checks,
      failed: app.failed,
      appearances: [app],
    });
    added++;
  }
  journal.lastBriefAt = now;
  return { added, updated };
}

/* ---------------- Текст ---------------- */

export interface BtcContext {
  trend4h?: Trend | undefined;
  trend1d?: Trend | undefined;
  change24hPct?: number | undefined;
  price?: number | undefined;
}

export interface BriefMeta {
  now: number;
  tickers: number;
  universeA: number;
  universeB: number;
  btc: BtcContext;
  topRejections?: string | undefined;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function msk(ts: number, withDate = true): string {
  const d = new Date(ts + 3 * H1_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  const t = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  return withDate ? `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${t} МСК` : `${t} МСК`;
}

const trendRu = (t?: Trend) => (t === "UP" ? "вверх" : t === "DOWN" ? "вниз" : t === "NEUTRAL" ? "нейтр." : "—");

/** Что должно случиться, чтобы монета стала 🟢 (или что ждём у 🟢). */
export function conclusion(item: BriefItem): string {
  const c = item.card;
  const trig = `закрытие 1H ${c.direction === "LONG" ? ">" : "<"} ${fmtPrice(c.trigger.level)}`;
  if (item.status === "READY") {
    return c.status === "TRIGGERED" ? `триггер уже сработал (${trig}); стоп за ${fmtPrice(c.invalidation.level)}` : `ждём ${trig}`;
  }
  const needs = item.failed.map((f) => `${f.name}: ${f.need}`);
  if (c.status !== "TRIGGERED") needs.push(trig);
  return `станет 🟢, если: ${needs.join("; ")}`;
}

export function formatItem(item: BriefItem): string {
  const c = item.card;
  const icon = item.status === "READY" ? "🟢" : "🟡";
  const repeat = item.repeatDay && item.repeatDay > 1 ? ` · <i>повтор, день ${item.repeatDay}</i>` : "";
  const sign = c.direction === "LONG" ? "−" : "+";
  const lines = [
    `${icon} <b>${esc(c.symbol)} · ${c.list} · ${c.direction}</b>${repeat}`,
    esc(`Триггер: ${c.trigger.rule}${c.status === "TRIGGERED" ? " — уже сработал" : ""}`),
    esc(`Инвалидация: ${c.direction === "LONG" ? "<" : ">"} ${fmtPrice(c.invalidation.level)} (${sign}${c.stopPct.toFixed(2)}%)`),
    esc(`TP1 ${fmtPrice(c.tp1.price)} (${c.tp1.label}, R:R ${c.rr1.toFixed(2)})` + (c.tp2 ? ` · TP2 ${fmtPrice(c.tp2.price)}` : "")),
    esc(`TTL до ${msk(c.expiresAt)}`),
    "Ход мысли:",
    ...item.assessment.checks.map((x) => esc(formatCheck(x))),
    esc(`→ ${conclusion(item)}`),
  ];
  if (item.changed && item.changed.length) lines.push(esc(`Изменилось: ${item.changed.join(", ")}`));
  else if (item.repeatDay && item.repeatDay > 1) lines.push("Изменилось: ничего");
  const flags = c.flags.filter((f) => f !== "события проверить вручную");
  if (flags.length) lines.push(esc(`Флаги: ${flags.join(" / ")}`));
  return lines.join("\n");
}

export function formatHeader(sel: BriefSelection, meta: BriefMeta): string {
  const b = meta.btc;
  const ch = b.change24hPct === undefined ? "—" : `${b.change24hPct >= 0 ? "+" : ""}${b.change24hPct.toFixed(1)}%`;
  return [
    `☀️ <b>SENTINEL · бриф ${msk(meta.now)}</b>`,
    esc(`BTC ${b.price ? fmtPrice(b.price) : "—"}: 1D ${trendRu(b.trend1d)}, 4H ${trendRu(b.trend4h)}, 24ч ${ch}`),
    esc(`Пар ${meta.tickers} · кандидатов A ${meta.universeA} / B ${meta.universeB} · 🟢 ${sel.readyCount} · 🟡 ${sel.watchCount}` +
      (sel.overflowReady ? ` · ещё 🟢 вне лимита: ${sel.overflowReady}` : "")),
  ].join("\n");
}

/** Блоки брифа по порядку: шапка, секции списков, подвал. */
export function briefBlocks(sel: BriefSelection, meta: BriefMeta): string[] {
  const blocks: string[] = [formatHeader(sel, meta)];
  const empty = sel.A.length === 0 && sel.B.length === 0;
  if (empty) {
    const lines = ["Готовых и близких нет."];
    if (sel.nearest) {
      const a = sel.nearest.assessment;
      const c = a.card!;
      lines.push(
        esc(`Ближайший: ${c.symbol} · ${a.list} · ${c.direction} — не пройдено ${sel.nearest.failed.length}:`),
        ...sel.nearest.failed.map((f) => esc(formatCheck(f)))
      );
    } else {
      lines.push("Ни одна монета не дошла до расчёта уровней.");
      if (meta.topRejections) lines.push(esc(meta.topRejections));
    }
    blocks.push(lines.join("\n"));
  } else {
    for (const list of ["A", "B"] as const) {
      const items = sel[list];
      const title = list === "A" ? "A · Ракеты до разгона" : "B · Ликвидные свинг-сетапы";
      if (items.length === 0) {
        blocks.push(`<b>${title}</b>\nпусто`);
        continue;
      }
      blocks.push(`<b>${title}</b>`);
      for (const it of items) blocks.push(formatItem(it));
    }
  }
  blocks.push("<i>Только наблюдение: уровни для ручного решения, сделки не открываются. События и разлоки проверить вручную.</i>");
  return blocks;
}

/** Склейка блоков в сообщения Telegram не длиннее maxChars (блок не разрывается). */
export function splitMessages(blocks: readonly string[], maxChars: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const b of blocks) {
    const piece = b.length > maxChars ? b.slice(0, maxChars - 1) + "…" : b;
    const next = cur ? `${cur}\n\n${piece}` : piece;
    if (next.length > maxChars && cur) {
      out.push(cur);
      cur = piece;
    } else {
      cur = next;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Текст для консоли: без HTML-тегов и сущностей. */
export function toPlain(html: string): string {
  return html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
