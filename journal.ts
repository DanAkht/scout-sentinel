/**
 * journal.ts — журнал карточек и оценка результата через 24ч / 72ч (ТЗ 1.2, п. 8).
 *
 * Правила оценки (по свечам 5m):
 *  - WAITING: триггер = закрытие 1H (5m агрегируются в часы) за уровнем триггера до истечения TTL;
 *    вход = закрытие этого часа. TRIGGERED при создании: вход = card.entry с момента создания.
 *  - После входа: что первым — инвалидация или TP1. Если в одной 5m-свече задеты обе — считаем инвалидацию.
 *  - После TP1 продолжаем до TP2 или инвалидации.
 *  - MFE/MAE в R, где R = |вход − инвалидация|.
 *  - Результат в R: инвалидация первой → −1; иначе TP2 → R(TP2); TP1 → R(TP1); иначе по закрытию окна.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ListId, SentinelCard } from "./card.js";
import type { BriefStatus, Check } from "./assess.js";
import { H1_MS, MIN_MS, type Candle } from "./indicators.js";

export interface Outcome {
  horizonH: 24 | 72;
  evaluatedAt: number;
  triggered: boolean;
  triggeredAt?: number | undefined;
  entry?: number | undefined;
  first: "TP1" | "INVALIDATION" | "NONE";
  hitTp1: boolean;
  hitTp2: boolean;
  hitInvalidation: boolean;
  mfeR: number;
  maeR: number;
  resultR: number;
  expiredWithoutTrigger: boolean;
  candles: number;
  source: string;
}

/** Появление монеты в брифе (ТЗ v2.1, повторы). */
export interface Appearance {
  at: number;
  status: BriefStatus;
  day: number;                              // «повтор, день N»; 1 — первое появление
  failed: string[];                         // имена непройденных фильтров
  checks: Array<{ name: string; ok: boolean }>;
}

export interface JournalEntry {
  card: SentinelCard;
  sentToTelegram: boolean;
  outcome24?: Outcome | undefined;
  outcome72?: Outcome | undefined;
  /** Только для записей из брифа (v2.1). У записей `scan` (v1.2) поля нет. */
  briefStatus?: BriefStatus | undefined;
  checks?: Check[] | undefined;             // проверка на момент создания записи
  failed?: string[] | undefined;
  appearances?: Appearance[] | undefined;
  supersededBy?: string | undefined;        // 🟡 стал 🟢 — новая запись с новыми уровнями
}

export interface Journal {
  version: 1;
  entries: JournalEntry[];
  /** Время последнего отправленного брифа: защита от повтора после перезапуска loop. */
  lastBriefAt?: number | undefined;
}

export function loadJournal(path: string): Journal {
  if (!existsSync(path)) return { version: 1, entries: [] };
  const data = JSON.parse(readFileSync(path, "utf8")) as Journal;
  if (!data || !Array.isArray(data.entries)) throw new Error(`Журнал ${path} повреждён`);
  return data;
}

export function saveJournal(path: string, journal: Journal): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(journal, null, 2));
  renameSync(tmp, path);
}

/**
 * Дедупликация (ТЗ п.9): та же монета + список + направление не добавляется,
 * если предыдущая такая карточка создана менее dedupeHours назад.
 */
export function addCards(
  journal: Journal,
  cards: readonly SentinelCard[],
  now: number,
  dedupeHours = 4
): { added: SentinelCard[]; duplicates: SentinelCard[] } {
  const added: SentinelCard[] = [];
  const duplicates: SentinelCard[] = [];
  const windowMs = dedupeHours * H1_MS;
  for (const card of cards) {
    const dup = journal.entries.some(
      (e) =>
        e.card.symbol === card.symbol &&
        e.card.list === card.list &&
        e.card.direction === card.direction &&
        now - e.card.createdAt < windowMs
    );
    if (dup) {
      duplicates.push(card);
      continue;
    }
    journal.entries.push({ card, sentToTelegram: false });
    added.push(card);
  }
  return { added, duplicates };
}

export function evaluateOutcome(card: SentinelCard, raw5m: readonly Candle[], horizonH: 24 | 72, source = ""): Outcome {
  const until = card.createdAt + horizonH * H1_MS;
  const step = 5 * MIN_MS;
  const c5 = [...raw5m]
    .filter((c) => c.timestamp >= card.createdAt && c.timestamp + step <= until)
    .sort((a, b) => a.timestamp - b.timestamp);
  const long = card.direction === "LONG";
  const inv = card.invalidation.level;

  let triggeredAt: number | undefined;
  let entry: number | undefined;
  if (card.status === "TRIGGERED") {
    triggeredAt = card.createdAt;
    entry = card.entry;
  } else {
    // агрегируем 5m в часы (по началу часа UTC)
    const hours = new Map<number, { end: number; close: number; count: number }>();
    for (const c of c5) {
      const h = Math.floor(c.timestamp / H1_MS) * H1_MS;
      const cur = hours.get(h);
      if (!cur || c.timestamp >= cur.end) hours.set(h, { end: c.timestamp, close: c.close, count: (cur?.count ?? 0) + 1 });
      else cur.count++;
    }
    for (const [h, v] of [...hours.entries()].sort((a, b) => a[0] - b[0])) {
      const hourEnd = h + H1_MS;
      if (v.count < 12 || hourEnd > card.expiresAt) continue; // только полные часы до TTL
      const beyond = long ? v.close > card.trigger.level : v.close < card.trigger.level;
      if (beyond) {
        triggeredAt = hourEnd;
        entry = v.close;
        break;
      }
    }
  }

  const base: Outcome = {
    horizonH, evaluatedAt: until, triggered: false, first: "NONE",
    hitTp1: false, hitTp2: false, hitInvalidation: false, mfeR: 0, maeR: 0, resultR: 0,
    expiredWithoutTrigger: false, candles: c5.length, source,
  };
  if (triggeredAt === undefined || entry === undefined) {
    return { ...base, expiredWithoutTrigger: until >= card.expiresAt };
  }

  const risk = Math.abs(entry - inv);
  const R = (p: number) => (risk > 0 ? (long ? p - entry! : entry! - p) / risk : 0);
  let first: Outcome["first"] = "NONE";
  let hitTp1 = false;
  let hitTp2 = false;
  let hitInv = false;
  let mfe = 0;
  let mae = 0;
  let lastClose = entry;

  for (const c of c5) {
    if (c.timestamp < triggeredAt) continue;
    const fav = long ? c.high : c.low;
    const adv = long ? c.low : c.high;
    const invHit = long ? adv <= inv : adv >= inv;
    const tp1Hit = long ? fav >= card.tp1.price : fav <= card.tp1.price;
    const tp2Hit = !!card.tp2 && (long ? fav >= card.tp2.price : fav <= card.tp2.price);

    if (invHit) {
      hitInv = true;
      if (first === "NONE") first = "INVALIDATION";
      mae = Math.min(mae, -1);
      if (!hitTp1) mfe = Math.max(mfe, R(fav)); // экстремум до стопа в той же свече не знаем точно
      lastClose = inv;
      break;
    }
    mfe = Math.max(mfe, R(fav));
    mae = Math.min(mae, R(adv));
    if (tp1Hit && !hitTp1) {
      hitTp1 = true;
      if (first === "NONE") first = "TP1";
    }
    if (tp2Hit) {
      hitTp2 = true;
      lastClose = card.tp2!.price;
      break;
    }
    lastClose = c.close;
  }

  let resultR: number;
  if (first === "INVALIDATION") resultR = -1;
  else if (hitTp2) resultR = R(card.tp2!.price);
  else if (hitTp1) resultR = R(card.tp1.price);
  else resultR = R(lastClose);

  const r2 = (x: number) => Number(x.toFixed(2));
  return {
    ...base,
    triggered: true,
    triggeredAt,
    entry,
    first,
    hitTp1,
    hitTp2,
    hitInvalidation: hitInv,
    mfeR: r2(mfe),
    maeR: r2(mae),
    resultR: r2(resultR),
  };
}

export interface ListSummary {
  list: ListId;
  horizonH: 24 | 72;
  cards: number;
  triggered: number;
  tp1: number;
  invalidated: number;
  expired: number;
  avgR: number; // по сработавшим
}

export function summarize(journal: Journal, horizonH: 24 | 72): ListSummary[] {
  return (["A", "B"] as const).map((list) => {
    const outs = journal.entries
      .filter((e) => e.card.list === list)
      .map((e) => (horizonH === 24 ? e.outcome24 : e.outcome72))
      .filter((o): o is Outcome => !!o);
    const trig = outs.filter((o) => o.triggered);
    return {
      list,
      horizonH,
      cards: outs.length,
      triggered: trig.length,
      tp1: trig.filter((o) => o.first === "TP1").length,
      invalidated: trig.filter((o) => o.first === "INVALIDATION").length,
      expired: outs.filter((o) => o.expiredWithoutTrigger).length,
      avgR: trig.length ? Number((trig.reduce((s, o) => s + o.resultR, 0) / trig.length).toFixed(2)) : 0,
    };
  });
}

export function formatSummary(rows: readonly ListSummary[]): string {
  const name = (l: ListId) => (l === "A" ? "A · Ракеты" : "B · Свинг");
  const pctOf = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
  return rows
    .map(
      (r) =>
        `${name(r.list)} @${r.horizonH}ч: карточек ${r.cards}, триггер ${r.triggered} (${pctOf(r.triggered, r.cards)}), ` +
        `TP1 первым ${r.tp1} (${pctOf(r.tp1, r.triggered)} от сработавших), инвалидация первой ${r.invalidated}, ` +
        `истекли без триггера ${r.expired}, средний результат ${r.triggered ? r.avgR.toFixed(2) + "R" : "—"}`
    )
    .join("\n");
}

/* ---------------- Отчёт по брифам (ТЗ v2.1, п. 6–7) ---------------- */

export type ReportGroup = "READY" | "WATCH" | "SCAN";

export interface GroupStats {
  group: string;
  entries: number;      // оценённых записей
  triggered: number;
  tp1: number;
  invalidated: number;
  expired: number;
  avgR: number;         // по активированным
  sumR: number;
}

function stats(group: string, outs: readonly Outcome[]): GroupStats {
  const trig = outs.filter((o) => o.triggered);
  const sumR = trig.reduce((s, o) => s + o.resultR, 0);
  return {
    group,
    entries: outs.length,
    triggered: trig.length,
    tp1: trig.filter((o) => o.first === "TP1").length,
    invalidated: trig.filter((o) => o.first === "INVALIDATION").length,
    expired: outs.filter((o) => o.expiredWithoutTrigger).length,
    avgR: trig.length ? Number((sumR / trig.length).toFixed(2)) : 0,
    sumR: Number(sumR.toFixed(2)),
  };
}

export function groupOf(e: JournalEntry): ReportGroup {
  return e.briefStatus ?? "SCAN";
}

export interface BriefReport {
  horizonH: 24 | 72;
  byStatus: GroupStats[];
  watchByFilter: GroupStats[];   // 🟡 по непройденному фильтру (запись с двумя фильтрами входит в обе строки)
  pending: number;               // записей без оценки на этом горизонте
}

export function briefReport(journal: Journal, horizonH: 24 | 72): BriefReport {
  const outOf = (e: JournalEntry) => (horizonH === 24 ? e.outcome24 : e.outcome72);
  const byStatus = (["READY", "WATCH", "SCAN"] as const).map((g) =>
    stats(g, journal.entries.filter((e) => groupOf(e) === g).map(outOf).filter((o): o is Outcome => !!o))
  ).filter((r) => r.group !== "SCAN" || r.entries > 0);
  const filters = new Map<string, Outcome[]>();
  for (const e of journal.entries.filter((x) => x.briefStatus === "WATCH")) {
    const o = outOf(e);
    if (!o) continue;
    for (const f of e.failed ?? []) filters.set(f, [...(filters.get(f) ?? []), o]);
  }
  const watchByFilter = [...filters.entries()]
    .map(([f, outs]) => stats(f, outs))
    .sort((a, b) => b.entries - a.entries);
  const pending = journal.entries.filter((e) => !outOf(e)).length;
  return { horizonH, byStatus, watchByFilter, pending };
}

export function formatBriefReport(r: BriefReport): string {
  const name: Record<string, string> = { READY: "🟢 Готов", WATCH: "🟡 Наблюдать", SCAN: "Карточки scan v1.2" };
  const pctOf = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
  const row = (s: GroupStats, label: string) =>
    `${label}: записей ${s.entries}, активировано ${s.triggered} (${pctOf(s.triggered, s.entries)}), ` +
    `TP1 первым ${s.tp1}, инвалидация первой ${s.invalidated}, не активировано ${s.expired}, ` +
    `ожидание ${s.triggered ? `${s.avgR.toFixed(2)}R` : "—"}, сумма ${s.triggered ? `${s.sumR.toFixed(2)}R` : "—"}`;
  const lines = [`Горизонт ${r.horizonH}ч (без оценки пока: ${r.pending})`];
  for (const s of r.byStatus) lines.push(row(s, name[s.group] ?? s.group));
  if (r.watchByFilter.length) {
    lines.push("🟡 по непройденному фильтру:");
    for (const s of r.watchByFilter) lines.push("  " + row(s, s.group));
  }
  return lines.join("\n");
}
