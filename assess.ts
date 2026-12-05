/**
 * assess.ts — полная проверка монеты по фильтрам списка (ТЗ v2.1, п. 4–5).
 *
 * В отличие от прежней логики «до первого отказа», оценка проходит все фильтры и
 * записывает каждый: факт против порога. Из этого получаются статусы брифа:
 *  - READY (🟢): все фильтры пройдены, veto нет;
 *  - WATCH (🟡): не пройдены 1–2 фильтра, veto нет, уровни посчитаны;
 *  - иначе в бриф не попадает.
 * «Жёсткие» условия (нет данных, нет базы / снятия, цена за инвалидацией) прерывают оценку:
 * без них уровни посчитать нельзя.
 */
import type { SentinelCard } from "./card.js";

export interface Check {
  /** Короткий стабильный ключ фильтра, по нему группируется отчёт: «RVOL», «R:R», «Funding»… */
  name: string;
  ok: boolean;
  /** Факт: «RVOL 1H 1.80x» */
  fact: string;
  /** Порог: «≥2.5x» */
  need: string;
  /** veto: не пройден → монета исключается целиком (в 🟡 не попадает). */
  veto?: boolean | undefined;
  /** Текст причины отказа для логов `scan` (прежний формат). */
  reason?: string | undefined;
}

export type BriefStatus = "READY" | "WATCH";

export interface Assessment {
  symbol: string;
  list: "A" | "B";
  checks: Check[];
  /** Причина, по которой оценка прервана (нет данных, нет базы и т.п.). Уровней нет. */
  hardStop?: { reason: string; kind: "reject" | "veto" } | undefined;
  /** Карточка с уровнями — есть, если оценка дошла до расчёта уровней. */
  card?: SentinelCard | undefined;
}

export function failedChecks(a: Assessment): Check[] {
  return a.checks.filter((c) => !c.ok && !c.veto);
}

export function vetoChecks(a: Assessment): Check[] {
  return a.checks.filter((c) => !c.ok && c.veto);
}

/** Статус для брифа или null, если монета в бриф не попадает. */
export function briefStatus(a: Assessment, maxWatchFailed = 2): BriefStatus | null {
  if (a.hardStop || !a.card) return null;
  if (vetoChecks(a).length > 0) return null;
  const n = failedChecks(a).length;
  if (n === 0) return "READY";
  if (n <= maxWatchFailed) return "WATCH";
  return null;
}

/** Строка фильтра для брифа: «✅ RVOL 1H 3.10x (нужно ≥2.5x)». */
export function formatCheck(c: Check): string {
  const mark = c.ok ? "✅" : c.veto ? "⛔" : "❌";
  return `${mark} ${c.fact} (нужно ${c.need})`;
}

export type EvalOutcome =
  | { symbol: string; passed: true; card: SentinelCard }
  | { symbol: string; passed: false; kind: "reject" | "veto"; reason: string };

const reasonOf = (c: Check) => c.reason ?? `${c.fact}, нужно ${c.need}`;

/**
 * Прежний результат «карточка или причина отказа» (для `scan`): карточка — только при
 * статусе READY. Причина: первое veto, иначе прерывание, иначе первый непройденный фильтр.
 */
export function toOutcome(a: Assessment): EvalOutcome {
  const veto = vetoChecks(a)[0];
  if (veto) return { symbol: a.symbol, passed: false, kind: "veto", reason: reasonOf(veto) };
  if (a.hardStop) return { symbol: a.symbol, passed: false, kind: a.hardStop.kind, reason: a.hardStop.reason };
  const failed = failedChecks(a)[0];
  if (failed) return { symbol: a.symbol, passed: false, kind: "reject", reason: reasonOf(failed) };
  if (!a.card) return { symbol: a.symbol, passed: false, kind: "reject", reason: "уровни не посчитаны" };
  return { symbol: a.symbol, passed: true, card: a.card };
}
