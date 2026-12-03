/**
 * card.ts — единый формат карточки (ТЗ 1.2, п. 10) для консоли и Telegram.
 */

export type ListId = "A" | "B";
export type Direction = "LONG" | "SHORT";
export type CardStatus = "WAITING" | "TRIGGERED";

export interface SentinelCard {
  id: string;
  list: ListId;
  symbol: string;
  direction: Direction;
  status: CardStatus;          // на момент создания
  createdAt: number;
  expiresAt: number;
  price: number;               // цена BingX при создании
  entry: number;               // цена для R:R: триггер (WAITING) или текущая (TRIGGERED)
  trigger: { level: number; rule: string };
  invalidation: { level: number; rule: string };
  stopPct: number;
  stopAtr: number;
  atrLabel: string;            // например «ATR 1D»
  tp1: { price: number; label: string };
  tp2?: { price: number; label: string } | undefined;
  rr1: number;
  metrics: string[];           // строка контекста
  flags: string[];
  sources: string;             // источник свечей / OI
  sortKey: number;             // A: RVOL, B: R:R
  sortKey2?: number | undefined; // A: ширина базы (меньше — лучше)
}

export function decimalsFor(price: number): number {
  if (price >= 1000) return 2;
  if (price >= 10) return 3;
  if (price >= 1) return 4;
  if (price >= 0.01) return 5;
  if (price >= 0.0001) return 7;
  return 9;
}

export function fmtPrice(p: number): string {
  return p.toFixed(decimalsFor(p));
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fmtMsk(ts: number): string {
  const d = new Date(ts + 3 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} МСК`;
}

export function riskReward(direction: Direction, entry: number, invalidation: number, target: number): number {
  const risk = direction === "LONG" ? entry - invalidation : invalidation - entry;
  const reward = direction === "LONG" ? target - entry : entry - target;
  if (risk <= 0) return 0;
  return reward / risk;
}

/** Текст карточки. html=true — для Telegram (parse_mode HTML). */
export function formatCard(card: SentinelCard, html = false): string {
  const b = (s: string) => (html ? `<b>${escapeHtml(s)}</b>` : s);
  const e = (s: string) => (html ? escapeHtml(s) : s);
  const title = card.list === "A" ? "A · Ракета" : "B · Свинг";
  const sign = card.direction === "LONG" ? "−" : "+";
  const lines = [
    b(`[${title}] ${card.symbol} · ${card.direction}`),
    e(`Триггер: ${card.trigger.rule}`),
    e(`Инвалидация: ${card.direction === "LONG" ? "<" : ">"} ${fmtPrice(card.invalidation.level)} (${sign}${card.stopPct.toFixed(2)}% / ${card.stopAtr.toFixed(2)} ${card.atrLabel})`),
    e(`TP1: ${fmtPrice(card.tp1.price)} (R:R ${card.rr1.toFixed(2)})` +
      (card.tp2 ? ` · TP2: ${fmtPrice(card.tp2.price)}` : " · TP2: —")),
    e(card.metrics.join(" · ")),
    e(`Флаги: ${card.flags.length ? card.flags.join(" / ") : "—"}`),
    e(`TTL до: ${fmtMsk(card.expiresAt)}`),
  ];
  return lines.join("\n");
}
